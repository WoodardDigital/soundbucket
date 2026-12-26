import { rmSync } from "node:fs";
import { PodcastDetail } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { immediate } from "../../src/db/client.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { listChurnHolds, releaseChurnHold } from "../../src/podcasts/churn-hold.js";
import { MAX_ELEMENTS, parseFeed, scanStructure } from "../../src/podcasts/feed.js";
import { ingestFeed } from "../../src/podcasts/poller.js";
import { feedXml, makePodcastEnv, type PodcastEnv, Publisher } from "../helpers/podcast-env.js";

const DAY = 86_400_000;
let pub: Publisher;
const envs: PodcastEnv[] = [];
beforeAll(async () => {
  pub = await new Publisher().start();
});
afterAll(async () => {
  await pub.close();
});
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});

type Ep = { guid: string; daysAgo: number };
const xml = (e: PodcastEnv, eps: Ep[], show: { title?: string; author?: string } = {}) =>
  feedXml({
    ...show,
    items: eps.map((x) => ({
      guid: x.guid,
      title: x.guid,
      pubDate: e.clock.t - x.daysAgo * DAY,
      url: `https://cdn.example.test/${x.guid}.mp3`,
    })),
  });
const range = (prefix: string, n: number): Ep[] =>
  Array.from({ length: n }, (_, i) => ({ guid: `${prefix}${i}`, daysAgo: i }));

async function setup(retention: { kind: string; value: number | null }, first: Ep[]) {
  const e = makePodcastEnv();
  envs.push(e);
  const w = await e.world();
  pub.feed("/churn.xml", () => xml(e, first));
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url("/churn.xml") },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const sqlite = e.opened.sqlite;
  sqlite
    .prepare(
      "UPDATE podcasts SET storage_mode = 'preserve', retention_kind = ?, retention_value = ? WHERE item_id = ?",
    )
    .run(retention.kind, retention.value, d.id);
  const warnings: unknown[] = [];
  const log = createSilentLogger();
  const penv = {
    now: () => e.clock.t,
    metrics: e.metrics,
    logger: { ...log, warn: (...a: unknown[]) => warnings.push(a) },
  } as never;
  const ingest = (eps: Ep[], show: { title?: string; author?: string } = {}) =>
    immediate(e.opened.db, (tx) =>
      ingestFeed(penv, tx, {
        itemId: d.id,
        libraryId: w.lib.id,
        feed: parseFeed(xml(e, eps, show), {
          maxBytes: 1 << 24,
          maxEpisodes: 5000,
          now: e.clock.t,
        }),
        storageMode: "preserve",
        queueNew: true,
      }),
    );
  const queued = () =>
    (
      sqlite
        .prepare(
          "SELECT guid FROM episodes WHERE podcast_item_id = ? AND preserve_state = 'queued'",
        )
        .all(d.id) as { guid: string }[]
    )
      .map((r) => r.guid)
      .sort();
  const count = () =>
    (
      sqlite.prepare("SELECT count(*) n FROM episodes WHERE podcast_item_id = ?").get(d.id) as {
        n: number;
      }
    ).n;
  const churn = async () => {
    const m = (await e.metrics.registry.getMetricsAsJSON()).find(
      (x) => x.name === "sb_podcast_guid_churn_total",
    );
    return m?.values[0]?.value ?? 0;
  };
  return { e, d, sqlite, ingest, queued, count, churn, warnings };
}

describe("ingestFeed queueing for preserve feeds", () => {
  it("queues only the new episodes that last_n retention would keep", async () => {
    const s = await setup({ kind: "last_n", value: 3 }, range("a", 20));
    s.sqlite.exec("UPDATE episodes SET preserve_state = 'none'");
    // two new episodes, newer than everything; a third is older than the kept window
    s.ingest([
      { guid: "n1", daysAgo: -2 },
      { guid: "n2", daysAgo: -1 },
      { guid: "old", daysAgo: 400 },
      ...range("a", 20),
    ]);
    expect(s.queued()).toEqual(["n1", "n2"]);
    expect(s.count()).toBe(23);
  });

  it("days retention skips new episodes older than the window", async () => {
    const s = await setup({ kind: "days", value: 10 }, range("a", 20));
    s.sqlite.exec("UPDATE episodes SET preserve_state = 'none'");
    s.ingest([{ guid: "fresh", daysAgo: 1 }, { guid: "stale", daysAgo: 30 }, ...range("a", 20)]);
    expect(s.queued()).toEqual(["fresh"]);
  });

  it("holds downloads when most of the feed's episodes are new at once, and counts it", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 30));
    s.sqlite.exec("UPDATE episodes SET preserve_state = 'none'");
    s.ingest(range("renamed-", 30));
    expect(s.queued()).toEqual([]);
    expect(s.count()).toBe(60);
    expect(await s.churn()).toBe(1);
    expect(s.warnings.length).toBe(1);
  });

  it("never deletes episodes or listening progress when a feed comes back empty or small", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 5));
    const ep = s.sqlite.prepare("SELECT id FROM episodes LIMIT 1").get() as { id: string };
    const before = s.count();
    s.ingest([]);
    s.ingest(range("zz", 1));
    expect(s.count()).toBe(before + 1);
    expect(s.sqlite.prepare("SELECT id FROM episodes WHERE id = ?").get(ep.id)).toBeTruthy();
  });

  it("a garbage feed fails the poll and an empty feed is accepted, neither touches episodes", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 5));
    const before = s.count();
    pub.feed("/churn.xml", () => "<html>garbage</html>");
    expect(await s.e.pods.poller.poll(s.d.id)).toBe("error");
    // a valid feed with no episodes at all is accepted and removes nothing
    pub.feed("/churn.xml", () => xml(s.e, []));
    await s.e.pods.poller.poll(s.d.id);
    expect(s.count()).toBe(before);
  });
});

describe("held episodes", () => {
  it("lists a churn hold and queues the newest held episodes when an admin releases it", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 30));
    s.sqlite.exec("UPDATE episodes SET preserve_state = 'none'");
    s.e.clock.t += DAY; // the refresh happens later than the first import
    s.ingest(range("renamed-", 30));
    const holds = listChurnHolds(s.e.opened.db, s.d.id);
    expect(holds).toMatchObject([{ podcastItemId: s.d.id, count: 30 }]);
    // Only the newest 5 first; the rest stays held.
    expect(releaseChurnHold(s.e.opened.db, s.d.id, s.e.clock.t, 5)).toBe(5);
    expect(s.queued()).toEqual(["renamed-0", "renamed-1", "renamed-2", "renamed-3", "renamed-4"]);
    expect(listChurnHolds(s.e.opened.db, s.d.id)[0]?.count).toBe(25);
    expect(releaseChurnHold(s.e.opened.db, s.d.id, s.e.clock.t)).toBe(25);
    expect(s.queued()).toHaveLength(30);
    expect(listChurnHolds(s.e.opened.db)).toEqual([]);
    expect(releaseChurnHold(s.e.opened.db, s.d.id, s.e.clock.t)).toBe(0);
  });
});

describe("show search row", () => {
  it("is rewritten only when the title or author changed", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 3));
    const row = () =>
      s.sqlite
        .prepare(
          "SELECT rowid AS r, author FROM podcast_search WHERE entity_type = 'podcast' AND entity_id = ?",
        )
        .all(s.d.id) as { r: number; author: string }[];
    const first = row();
    expect(first).toHaveLength(1);
    s.ingest(range("a", 3));
    expect(row()).toEqual(first); // untouched: no delete, no insert
    s.ingest(range("a", 3), { author: "New Host" });
    const changed = row();
    expect(changed).toHaveLength(1);
    expect(changed[0]?.author).toBe("New Host");
  });

  it("repairs a missing row, at most once a day", async () => {
    const s = await setup({ kind: "all", value: null }, range("a", 3));
    const count = () =>
      (
        s.sqlite
          .prepare(
            "SELECT count(*) AS n FROM podcast_search WHERE entity_type = 'podcast' AND entity_id = ?",
          )
          .get(s.d.id) as { n: number }
      ).n;
    const drop = () =>
      s.sqlite
        .prepare("DELETE FROM podcast_search WHERE entity_type = 'podcast' AND entity_id = ?")
        .run(s.d.id);
    expect(count()).toBe(1);
    drop();
    s.ingest(range("a", 3));
    expect(count()).toBe(0); // checked a moment ago: no table scan on every poll
    s.e.clock.t += 25 * 3_600_000;
    s.ingest(range("a", 3));
    expect(count()).toBe(1); // a day later the missing row is written again
    drop();
    s.ingest(range("a", 3));
    expect(count()).toBe(0);
  });
});

describe("feed element cap", () => {
  it("reports the element count and parse time, and fails above the cap", () => {
    const text = xml(makePodcastEnv(), range("e", 10));
    const feed = parseFeed(text, { maxBytes: 1 << 24, maxEpisodes: 5000, now: Date.now() });
    expect(feed.elementCount).toBeGreaterThan(30);
    expect(feed.parseMs).toBeGreaterThanOrEqual(0);
    expect(() =>
      parseFeed(text, { maxBytes: 1 << 24, maxEpisodes: 5000, maxElements: 20, now: Date.now() }),
    ).toThrow(/too many elements/);
    expect(MAX_ELEMENTS).toBe(400_000);
    expect(scanStructure("<a><b/><c></c></a>")).toBe(3);
  });
});
