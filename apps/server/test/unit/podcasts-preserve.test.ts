import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpisodeDetail, EpisodesResponse, PodcastDetail } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AudioCache, probeLocal } from "../../src/podcasts/extract.js";
import { createSafeFetch } from "../../src/podcasts/safe-fetch.js";
import { parseAllowList } from "../../src/podcasts/ssrf.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
let pub: Publisher;
let fx: PodcastFixtures;
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b);
  pub
    .file("/v.mp4", fx.mp4Aac, { type: "video/mp4" })
    .file("/v3.mp4", fx.mp4Ac3, { type: "video/mp4" });
  pub.on(
    "/page.mp3",
    (_q, r) =>
      void r
        .writeHead(200, { "content-type": "audio/mpeg" })
        .end("<html>Sorry, not found</html>".repeat(40)),
  );
  pub.on("/big.mp3", (_q, r) => {
    const body = Buffer.alloc(17 * 1024 * 1024);
    r.writeHead(200, { "content-type": "audio/mpeg", "content-length": String(body.length) });
    r.end(body);
  });
  pub.on("/cut.mp3", (_q, r) => {
    r.writeHead(200, { "content-type": "audio/mpeg", "content-length": "9000" });
    r.write(fx.mp3.subarray(0, 100));
    setTimeout(() => r.destroy(), 20);
  });
  pub.on("/boom.mp3", (_q, r) => void r.writeHead(500).end("no"));
});
afterAll(async () => {
  await pub.close();
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});
const mk = (o: Parameters<typeof makePodcastEnv>[0] = {}) => {
  const e = makePodcastEnv(o);
  envs.push(e);
  return e;
};
type World = Awaited<ReturnType<PodcastEnv["world"]>>;
type Item = Parameters<typeof feedXml>[0]["items"][number];

const item = (e: PodcastEnv, n: number, url: string, o: Partial<Item> = {}): Item => ({
  guid: `g${n}`,
  title: `Ep ${n}`,
  pubDate: e.clock.t - n * DAY,
  url,
  duration: "0:03",
  ...o,
});
async function show(
  e: PodcastEnv,
  w: World,
  items: () => Item[],
  extra: object = {},
  title = "Test Show",
) {
  const path = `/feed-${++seq}.xml`;
  pub.feed(path, () => feedXml({ title, items: items() }));
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url(path), ...extra },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const eps = async () =>
    EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.libAdmin })).json(),
    ).episodes;
  const list = await eps();
  return {
    d,
    path,
    eps,
    byTitle: (t: string) => list.find((x) => x.title === t) as (typeof list)[number],
  };
}
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];
const tmpLeft = (e: PodcastEnv) => {
  try {
    return readdirSync(join(e.dataDir, "tmp", "podcasts"));
  } catch {
    return [];
  }
};
const state = (e: PodcastEnv, id: string) =>
  sql1<{
    preserve_state: string;
    preserve_attempts: number;
    preserve_error: string | null;
    preserve_next_at: number | null;
    file_id: string | null;
  }>(
    e,
    "SELECT preserve_state, preserve_attempts, preserve_error, preserve_next_at, file_id FROM episodes WHERE id = ?",
    id,
  );

describe("preserve", () => {
  it("stores new episodes under the prefix with the right key, a files row, ETag, duration and mime", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(
      e,
      w,
      () => [
        item(e, 1, pub.url("/a.mp3"), { title: 'Ep 1: "live"?' }),
        item(e, 2, pub.url("/b.mp3")),
      ],
      { storageMode: "preserve", backfill: 2 },
      "Pre/Serve Show",
    );
    await e.pods.preserve.runWorker();
    const rows = sqlAll<{
      key: string;
      etag: string;
      size: number;
      mime: string;
      duration_ms: number;
      codec: string;
      probe_status: string;
      library_id: string;
    }>(e, "SELECT f.* FROM files f ORDER BY f.key");
    expect(rows).toHaveLength(2);
    const podId8 = s.d.id.replace(/-/g, "").slice(0, 8);
    const a = rows.find((r) => r.key.includes(" Ep 1 "));
    const b = rows.find((r) => r.key.includes(" Ep 2 "));
    expect(a?.key).toMatch(
      /^podcasts\/PreServe Show \[[0-9a-f]{8}\]\/\d{4}-\d{2}-\d{2} Ep 1 live \[[0-9a-f]{8}\]\.mp3$/,
    );
    expect(a?.key).toContain(`[${podId8}]/`);
    expect(
      rows.every(
        (r) =>
          r.key.startsWith("podcasts/") &&
          r.mime === "audio/mpeg" &&
          r.codec === "mp3" &&
          r.probe_status === "ok",
      ),
    ).toBe(true);
    expect(rows.every((r) => r.library_id === w.lib.id && r.etag && r.size > 0)).toBe(true);
    expect(a?.duration_ms).toBeGreaterThan(2500);
    expect(b?.duration_ms).toBeGreaterThan(1500);
    expect(e.store.objects.size).toBe(2);
    // ETag and size come from the HEAD after the upload
    const stored = e.store.objects.get(a?.key as string);
    expect(a?.etag).toBe(stored?.etag);
    expect(stored?.contentType).toBe("audio/mpeg");
    const list = await s.eps();
    expect(list.every((x) => x.preserved)).toBe(true);
    expect(list.find((x) => x.title.startsWith("Ep 2"))?.durationMs).toBe(b?.duration_ms); // the probe corrects the feed's claim
    expect(e.opened.sqlite.prepare("SELECT preserve_state FROM episodes").all()).toEqual([
      { preserve_state: "done" },
      { preserve_state: "done" },
    ]);
    expect(tmpLeft(e)).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_preserve_total\{outcome="ok"\} 2/,
    );
    expect(await e.metrics.registry.metrics()).toMatch(/sb_podcast_preserve_pending 0/);
    // never leaks to clients
    const detail = await e.api.get(`/api/episodes/${list[0]?.id}`, { cookie: w.cookies.listener });
    expect(detail.body).not.toMatch(/"(bucket|key|etag|prefix)"\s*:/);
    expect(EpisodeDetail.parse(detail.json())).toMatchObject({
      preserved: true,
      preserveState: "done",
    });
    expect(
      PodcastDetail.parse(
        (await e.api.get(`/api/podcasts/${s.d.id}`, { cookie: w.cookies.listener })).json(),
      ).preservedCount,
    ).toBe(2);
  });

  it("queues only episodes that appear after the add (backfill is explicit and capped)", async () => {
    const e = mk();
    const w = await e.world();
    let items = [
      item(e, 1, pub.url("/a.mp3")),
      item(e, 2, pub.url("/b.mp3")),
      item(e, 3, pub.url("/a.mp3")),
    ];
    const s = await show(e, w, () => items, { storageMode: "preserve" });
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM episodes WHERE preserve_state != 'none'").n,
    ).toBe(0);
    items = [item(e, 0, pub.url("/b.mp3")), ...items];
    e.clock.t += 2 * HOUR;
    await e.pods.runPass();
    await e.pods.idle();
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(1);
    expect(
      sql1<{ title: string }>(e, "SELECT e.title FROM episodes e WHERE e.file_id IS NOT NULL")
        .title,
    ).toBe("Ep 0");
    // backfill through PATCH queues the newest N existing ones the retention would keep
    const patch = await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { retention: { kind: "last_n", value: 3 }, backfill: 2 },
      { cookie: w.cookies.libAdmin },
    );
    expect(patch.statusCode, patch.body).toBe(200);
    await e.pods.idle();
    const have = sqlAll<{ title: string }>(
      e,
      "SELECT title FROM episodes WHERE file_id IS NOT NULL ORDER BY title",
    );
    expect(have.map((x) => x.title)).toEqual(["Ep 0", "Ep 1", "Ep 2"]); // retention keeps 3 newest; backfill 2 + the new one
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${s.d.id}`,
          { backfill: 999 },
          { cookie: w.cookies.libAdmin },
        )
      ).statusCode,
    ).toBe(400);
  });

  it("serves the preserved copy as presigned, and downloads it through serveDownload", async () => {
    const e = mk();
    const w = await e.world();
    const publisherBefore = pub.requests.filter((r) => r.url.startsWith("/a.mp3")).length;
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    await e.pods.preserve.runWorker();
    const id = s.byTitle("Ep 1").id;
    const c = w.cookies.listener;
    const full = await e.api.get(`/api/episodes/${id}/fetch?dl=1`, { cookie: c });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(fx.mp3)).toBe(true);
    expect(String(full.headers["content-disposition"])).toMatch(/^attachment;/);
    const etag = String(full.headers.etag);
    const part = await e.api.get(`/api/episodes/${id}/fetch?dl=1`, {
      cookie: c,
      headers: { range: "bytes=4-11", "if-range": etag },
    });
    expect([part.statusCode, part.headers["content-range"]]).toEqual([
      206,
      `bytes 4-11/${fx.mp3.length}`,
    ]);
    expect(part.rawPayload.equals(fx.mp3.subarray(4, 12))).toBe(true);
    const mismatch = await e.api.get(`/api/episodes/${id}/fetch?dl=1`, {
      cookie: c,
      headers: { range: "bytes=4-11", "if-range": '"other"' },
    });
    expect(mismatch.statusCode).toBe(200); // If-Range mismatch: the whole file
    expect(
      (
        await e.api.get(`/api/episodes/${id}/fetch?dl=1`, {
          cookie: c,
          headers: { range: `bytes=${fx.mp3.length + 1}-` },
        })
      ).statusCode,
    ).toBe(416);
    // playback through the proxy needs no can_download and is inline
    const play = await e.api.get(`/api/episodes/${id}/fetch`, { cookie: w.cookies.noDl });
    expect(play.statusCode).toBe(200);
    expect(String(play.headers["content-disposition"])).toMatch(/^inline;/);
    expect(
      (await e.api.get(`/api/episodes/${id}/fetch?dl=1`, { cookie: w.cookies.noDl })).statusCode,
    ).toBe(403);
    // the object changed since it was recorded: 409 stale_item, never a mixed body
    const key = sql1<{ key: string }>(e, "SELECT key FROM files").key;
    const o = e.store.objects.get(key);
    if (o) o.etag = "changed-etag";
    const stale = await e.api.get(`/api/episodes/${id}/fetch?dl=1`, { cookie: c });
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, "stale_item"]);
    // and nothing came from the publisher for any of this
    expect(pub.requests.filter((r) => r.url.startsWith("/a.mp3")).length - publisherBefore).toBe(1); // only the preserve download
  });

  it("retries with backoff and fails after five attempts; a refresh retries failed episodes", async () => {
    const e = mk();
    const w = await e.world();
    let url = pub.url("/boom.mp3");
    const s = await show(e, w, () => [item(e, 1, url)], { storageMode: "preserve", backfill: 1 });
    const id = s.byTitle("Ep 1").id;
    const seen: [number, string, number][] = [];
    for (let i = 0; i < 5; i++) {
      await e.pods.preserve.runWorker();
      const st = state(e, id);
      seen.push([
        st.preserve_attempts,
        st.preserve_state,
        st.preserve_next_at === null ? -1 : (st.preserve_next_at - e.clock.t) / 60_000,
      ]);
      if (st.preserve_next_at) e.clock.t = st.preserve_next_at + 1;
    }
    expect(seen.map((x) => x[0])).toEqual([1, 2, 3, 4, 5]);
    expect(seen.map((x) => x[1])).toEqual(["queued", "queued", "queued", "queued", "failed"]);
    expect(seen.slice(0, 4).map((x) => x[2])).toEqual([2, 4, 8, 16]); // 2^attempts minutes
    expect(state(e, id).preserve_error).toBe("failed");
    expect(e.store.calls).not.toContain("PutObjectCommand");
    expect(tmpLeft(e)).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_preserve_total\{outcome="failed"\} 5/,
    );
    // fixed upstream + a manual refresh retries it
    url = pub.url("/a.mp3");
    pub.on(
      "/boom.mp3",
      (_q, r) => void r.writeHead(200, { "content-type": "audio/mpeg" }).end(fx.mp3),
    );
    e.clock.t += 2 * HOUR;
    expect(
      (await e.api.post(`/api/podcasts/${s.d.id}/refresh`, {}, { cookie: w.cookies.libAdmin }))
        .statusCode,
    ).toBe(202);
    await e.pods.idle();
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
  });

  it("fails not_audio for an HTML page saved as .mp3, too_large past the cap, and retries a premature close", async () => {
    const e = mk({ settings: { SB_PODCAST_MAX_EPISODE_MB: "16" } });
    const w = await e.world();
    const s = await show(
      e,
      w,
      () => [
        item(e, 1, pub.url("/page.mp3"), { title: "page" }),
        item(e, 2, pub.url("/big.mp3"), { title: "big" }),
        item(e, 3, pub.url("/cut.mp3"), { title: "cut" }),
      ],
      { storageMode: "preserve", backfill: 3 },
    );
    await e.pods.preserve.runWorker();
    expect(state(e, s.byTitle("page").id)).toMatchObject({
      preserve_state: "failed",
      preserve_error: "not_audio",
      preserve_attempts: 1,
    });
    expect(state(e, s.byTitle("big").id)).toMatchObject({
      preserve_state: "failed",
      preserve_error: "too_large",
    });
    const cut = state(e, s.byTitle("cut").id);
    expect(cut.preserve_state).toBe("queued"); // a failed attempt, retried later
    expect(cut.preserve_attempts).toBe(1);
    expect(cut.file_id).toBeNull();
    expect(e.store.objects.size).toBe(0);
    expect(tmpLeft(e)).toEqual([]);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_podcast_preserve_total\{outcome="not_audio"\} 1/);
    expect(m).toMatch(/sb_podcast_preserve_total\{outcome="too_large"\} 1/);
    expect(m).toMatch(/sb_podcast_preserve_total\{outcome="failed"\} 1/);
  });

  it("an interrupted run is re-queued at startup, and a key collision never overwrites a foreign object", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], { storageMode: "preserve" });
    const id = s.byTitle("Ep 1").id;
    e.opened.sqlite.prepare("UPDATE episodes SET preserve_state = 'running' WHERE id = ?").run(id);
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("running"); // the worker only takes queued work
    expect(e.pods.recoverInterrupted()).toBe(1);
    // a foreign object already sits at the key this episode would get
    const podId8 = s.d.id.replace(/-/g, "").slice(0, 8);
    const epId8 = id.replace(/-/g, "").slice(0, 8);
    const day = new Date(e.clock.t - DAY).toISOString().slice(0, 10);
    const foreign = `podcasts/Test Show [${podId8}]/${day} Ep 1 [${epId8}].mp3`;
    e.store.objects.set(foreign, { body: Buffer.from("someone else's file"), etag: "foreign" });
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
    expect(e.store.objects.get(foreign)?.body.toString()).toBe("someone else's file");
    expect(sql1<{ key: string }>(e, "SELECT key FROM files").key).toBe(
      foreign.replace(".mp3", "-2.mp3"),
    );
  });

  it("retries a failing upload and keeps no half-registered file", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    e.store.failUploads = 1;
    await e.pods.preserve.runWorker();
    const id = s.byTitle("Ep 1").id;
    expect(state(e, id)).toMatchObject({ preserve_state: "queued", preserve_attempts: 1 });
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(0);
    expect(tmpLeft(e)).toEqual([]);
    e.clock.t += HOUR;
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
  });

  it("a poll of a preserve feed queues and preserves its new episodes", async () => {
    const e = mk();
    const w = await e.world();
    let items = [item(e, 1, pub.url("/a.mp3"))];
    await show(e, w, () => items, { storageMode: "preserve" });
    items = [item(e, 0, pub.url("/b.mp3")), ...items];
    e.clock.t += 2 * HOUR;
    await e.pods.runPass();
    await e.pods.idle();
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(1);
  });
});

describe("pinning in a stream feed", () => {
  it("copies a pinned episode, and unpinning expires it for deletion after the grace", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [
      item(e, 1, pub.url("/a.mp3")),
      item(e, 2, pub.url("/b.mp3")),
    ]);
    const id = s.byTitle("Ep 1").id;
    const pin = await e.api.put(
      `/api/episodes/${id}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    expect(pin.statusCode, pin.body).toBe(200);
    expect(EpisodeDetail.parse(pin.json()).pinned).toBe(true);
    await e.pods.idle();
    expect(state(e, id).preserve_state).toBe("done");
    expect(e.store.objects.size).toBe(1);
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM episodes WHERE preserve_state != 'none'").n,
    ).toBe(1); // only the pinned one
    const un = await e.api.put(
      `/api/episodes/${id}/pin`,
      { pinned: false },
      { cookie: w.cookies.libAdmin },
    );
    expect(EpisodeDetail.parse(un.json()).pinned).toBe(false);
    expect(
      sql1<{ retention_expired_at: number }>(
        e,
        "SELECT retention_expired_at FROM episodes WHERE id = ?",
        id,
      ).retention_expired_at,
    ).toBe(e.clock.t);
    await e.pods.preserve.sweep();
    expect(e.store.objects.size).toBe(1); // grace has not passed
    e.clock.t += 25 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    expect(e.store.objects.size).toBe(0);
    expect(state(e, id)).toMatchObject({ preserve_state: "none", file_id: null });
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(0);
    expect(await e.metrics.registry.metrics()).toMatch(/sb_podcast_retention_deleted_total 1/);
    // re-pinning inside the grace keeps the copy
    await e.api.put(`/api/episodes/${id}/pin`, { pinned: true }, { cookie: w.cookies.libAdmin });
    await e.pods.idle();
    await e.api.put(`/api/episodes/${id}/pin`, { pinned: false }, { cookie: w.cookies.libAdmin });
    await e.api.put(`/api/episodes/${id}/pin`, { pinned: true }, { cookie: w.cookies.libAdmin });
    e.clock.t += 48 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(e.store.objects.size).toBe(1);
  });

  it("the explicit clear expires every unpinned copy (grace applies), pinned ones only on request", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(
      e,
      w,
      () => [item(e, 1, pub.url("/a.mp3")), item(e, 2, pub.url("/b.mp3"))],
      { storageMode: "preserve", backfill: 2 },
    );
    await e.pods.preserve.runWorker();
    await e.api.put(
      `/api/episodes/${s.byTitle("Ep 1").id}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    // the user switched back to stream and cleans up
    await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { storageMode: "stream" },
      { cookie: w.cookies.libAdmin },
    );
    expect(e.store.objects.size).toBe(2); // switching to stream deletes nothing
    const r = await e.api.post(
      `/api/podcasts/${s.d.id}/preserved/clear`,
      {},
      { cookie: w.cookies.libAdmin },
    );
    expect(r.json()).toEqual({ expired: 1 });
    e.clock.t += 25 * HOUR;
    await e.pods.preserve.sweep();
    expect([...e.store.objects.keys()].length).toBe(1);
    expect(state(e, s.byTitle("Ep 1").id).preserve_state).toBe("done"); // pinned survived
    const all = await e.api.post(
      `/api/podcasts/${s.d.id}/preserved/clear`,
      { includePinned: true },
      { cookie: w.cookies.libAdmin },
    );
    expect(all.json()).toEqual({ expired: 1 });
    e.clock.t += 25 * HOUR;
    await e.pods.preserve.sweep();
    expect(e.store.objects.size).toBe(0);
  });
});

describe("retention", () => {
  async function preserved(e: PodcastEnv, w: World, retention: object, ages: number[]) {
    const s = await show(
      e,
      w,
      () =>
        ages.map((a) =>
          item(e, a, pub.url(a % 2 ? "/a.mp3" : "/b.mp3"), { title: `Age ${a}`, guid: `age${a}` }),
        ),
      { storageMode: "preserve", retention, backfill: ages.length },
    );
    // retention would not keep older ones for backfill, so queue the rest by hand for the setup
    e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ? WHERE file_id IS NULL AND podcast_item_id = ?",
      )
      .run(e.clock.t, s.d.id);
    await e.pods.preserve.runWorker();
    return s;
  }
  const copies = (e: PodcastEnv) =>
    sqlAll<{ title: string }>(
      e,
      "SELECT e.title FROM episodes e WHERE e.file_id IS NOT NULL ORDER BY e.pub_date DESC",
    ).map((r) => r.title);

  it("last_n marks older copies expired, the grace holds, then only recorded keys are deleted", async () => {
    const e = mk();
    const w = await e.world();
    const s = await preserved(e, w, { kind: "last_n", value: 2 }, [1, 2, 3, 4]);
    expect(copies(e)).toHaveLength(4);
    const keys = sqlAll<{ key: string }>(e, "SELECT key FROM files").map((r) => r.key);
    const neighbour = `${keys[0]?.replace(/\/[^/]*$/, "")}/notes.txt`; // a foreign object next to ours
    e.store.objects.set(neighbour, { body: Buffer.from("keep me"), etag: "n" });
    e.store.objects.set("podcasts/hand-put-file.mp3", { body: Buffer.from("manual"), etag: "m" });
    await e.api.put(
      `/api/episodes/${s.byTitle("Age 4").id}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    e.opened.sqlite
      .prepare(
        "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (?, 'episode', ?, 1000, 3000, 0, ?, ?)",
      )
      .run(w.listener.id, s.byTitle("Age 3").id, e.clock.t, e.clock.t);
    expect(e.pods.preserve.evaluateFeed(s.d.id)).toEqual([]);
    const marked = sqlAll<{ title: string }>(
      e,
      "SELECT title FROM episodes WHERE retention_expired_at IS NOT NULL ORDER BY title",
    ).map((r) => r.title);
    expect(marked).toEqual(["Age 3"]); // Age 4 is pinned; 1 and 2 are the two newest
    expect((await e.pods.preserve.sweep()).deleted).toBe(0); // grace: 24 h
    e.clock.t += 23 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    e.clock.t += 2 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    expect(copies(e)).toEqual(["Age 1", "Age 2", "Age 4"]);
    expect(e.store.objects.has(neighbour)).toBe(true);
    expect(e.store.objects.has("podcasts/hand-put-file.mp3")).toBe(true);
    expect(e.store.objects.size).toBe(3 + 2);
    // deletes only used the recorded key
    expect(e.store.calls.filter((c) => c === "DeleteObjectCommand")).toHaveLength(1);
    // the episode, its progress and the metadata survive and it plays from the publisher again
    const ep3 = EpisodeDetail.parse(
      (
        await e.api.get(`/api/episodes/${s.byTitle("Age 3").id}`, { cookie: w.cookies.listener })
      ).json(),
    );
    expect(ep3).toMatchObject({
      preserved: false,
      preserveState: "none",
      progress: { positionMs: 1000 },
    });
    const src = (
      await e.api.get(`/api/episodes/${s.byTitle("Age 3").id}/stream`, {
        cookie: w.cookies.listener,
      })
    ).json();
    expect(src.source).toBe("proxy"); // the fake publisher is http:
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM progress").n).toBe(1);
  });

  it("days expires copies older than N days; loosening the policy clears the mark within the grace", async () => {
    const e = mk();
    const w = await e.world();
    const s = await preserved(e, w, { kind: "days", value: 10 }, [1, 5, 20]);
    expect(e.pods.preserve.evaluateFeed(s.d.id)).toEqual([]);
    expect(
      sqlAll<{ title: string }>(
        e,
        "SELECT title FROM episodes WHERE retention_expired_at IS NOT NULL",
      ).map((r) => r.title),
    ).toEqual(["Age 20"]);
    // a mistaken policy change is reversible inside the grace
    e.clock.t += 12 * HOUR;
    const loosened = await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { retention: { kind: "days", value: 60 } },
      { cookie: w.cookies.libAdmin },
    );
    expect(PodcastDetail.parse(loosened.json()).retention).toEqual({ kind: "days", value: 60 });
    expect(
      sql1<{ n: number }>(
        e,
        "SELECT count(*) n FROM episodes WHERE retention_expired_at IS NOT NULL",
      ).n,
    ).toBe(0);
    e.clock.t += 48 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(copies(e)).toHaveLength(3);
    // tightening again marks it afresh, and the grace restarts
    await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { retention: { kind: "all" } },
      { cookie: w.cookies.libAdmin },
    );
    await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { retention: { kind: "days", value: 10 } },
      { cookie: w.cookies.libAdmin },
    );
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    e.clock.t += 25 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
  });

  it("with grace 0 an expired copy goes at once; the sweep is skipped (counted) on a read-only bucket", async () => {
    const e = mk({ settings: { SB_PODCAST_RETENTION_GRACE_HOURS: "0" } });
    const w = await e.world();
    const s = await preserved(e, w, { kind: "last_n", value: 1 }, [1, 2]);
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    expect(copies(e)).toEqual(["Age 1"]);
    expect(s.d.id).toBeTruthy();
    const ro = mk({ settings: { SB_PODCAST_RETENTION_GRACE_HOURS: "0" } });
    const w2 = await ro.world();
    await preserved(ro, w2, { kind: "last_n", value: 1 }, [1, 2]);
    ro.store.readOnly = true;
    (ro.pods.env.store as { readOnly: boolean }).readOnly = true;
    expect((await ro.pods.preserve.sweep()).deleted).toBe(0);
    expect(copies(ro)).toHaveLength(2);
    expect(ro.store.calls.filter((c) => c === "DeleteObjectCommand")).toHaveLength(0);
    expect(await ro.metrics.registry.metrics()).toMatch(
      /sb_podcast_preserve_total\{outcome="read_only"\} [1-9]/,
    );
  });

  it("refuses to delete a recorded key that lies outside the library prefix", async () => {
    const e = mk({ settings: { SB_PODCAST_RETENTION_GRACE_HOURS: "0" } });
    const w = await e.world();
    const s = await preserved(e, w, { kind: "last_n", value: 1 }, [1, 2]);
    // a corrupted row (or a hostile edit) pointing elsewhere in the bucket
    e.store.objects.set("books/precious.mp3", { body: Buffer.from("precious"), etag: "p" });
    e.opened.sqlite
      .prepare(
        "UPDATE files SET key = 'books/precious.mp3' WHERE id = (SELECT file_id FROM episodes WHERE title = 'Age 2')",
      )
      .run();
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(e.store.objects.has("books/precious.mp3")).toBe(true);
    expect(s.d.id).toBeTruthy();
  });

  it("a preserved object that vanished falls back to the enclosure and is re-queued in a preserve feed", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    await e.pods.preserve.runWorker();
    const id = s.byTitle("Ep 1").id;
    const key = sql1<{ key: string }>(e, "SELECT key FROM files").key;
    e.store.objects.delete(key); // gone from the bucket
    const r = await e.api.get(`/api/episodes/${id}/fetch?dl=1`, { cookie: w.cookies.listener });
    expect(r.statusCode).toBe(200); // served from the publisher instead
    expect(r.rawPayload.equals(fx.mp3)).toBe(true);
    expect(
      sql1<{ missing_since: number }>(e, "SELECT missing_since FROM files").missing_since,
    ).toBe(e.clock.t);
    expect(
      EpisodeDetail.parse(
        (await e.api.get(`/api/episodes/${id}`, { cookie: w.cookies.listener })).json(),
      ).preserved,
    ).toBe(false);
    expect(
      (await e.api.get(`/api/episodes/${id}/stream`, { cookie: w.cookies.listener })).json().source,
    ).toBe("proxy");
    await e.pods.idle();
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
    expect(state(e, id).preserve_attempts).toBeGreaterThan(1); // attempts are counted, so a flaky bucket cannot loop forever
    expect(e.store.objects.size).toBe(1);
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(1); // the old row was replaced
  });

  it("removing a show keeps its preserved objects by default and deletes only recorded keys on request", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(
      e,
      w,
      () => [item(e, 1, pub.url("/a.mp3")), item(e, 2, pub.url("/b.mp3"))],
      { storageMode: "preserve", backfill: 2 },
    );
    await e.pods.preserve.runWorker();
    e.store.objects.set("podcasts/foreign.txt", { body: Buffer.from("x"), etag: "f" });
    const keep = await e.api.delete(`/api/podcasts/${s.d.id}`, { cookie: w.cookies.libAdmin });
    expect([keep.statusCode, keep.headers["x-sb-preserved-kept"]]).toEqual([204, "2"]);
    expect(e.store.objects.size).toBe(3); // nothing deleted
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(0); // the rows are gone

    const s2 = await show(
      e,
      w,
      () => [item(e, 1, pub.url("/a.mp3"))],
      { storageMode: "preserve", backfill: 1 },
      "Second",
    );
    await e.pods.preserve.runWorker();
    expect(e.store.objects.size).toBe(4);
    const del = await e.api.delete(`/api/podcasts/${s2.d.id}?deletePreserved=1`, {
      cookie: w.cookies.libAdmin,
    });
    expect(del.statusCode).toBe(204);
    expect(e.store.objects.size).toBe(3);
    expect(e.store.objects.has("podcasts/foreign.txt")).toBe(true);
    const audit = JSON.stringify(
      sqlAll(e, "SELECT details_json FROM audit_events WHERE action = 'podcast.remove'"),
    );
    expect(audit).toContain("keptPreserved");
  });
});

describe("video", () => {
  it("is mediaKind video; preserve without keep_video stores audio only (.m4a, correct duration); keep_video stores the original", async () => {
    const e = mk();
    const w = await e.world();
    const vid = (n: number, o: Partial<Item> = {}) =>
      item(e, n, pub.url("/v.mp4"), { type: "video/mp4", ...o });
    const s = await show(e, w, () => [vid(1)], { storageMode: "preserve", backfill: 1 });
    expect(s.byTitle("Ep 1").mediaKind).toBe("video");
    await e.pods.preserve.runWorker();
    const row = sql1<{ key: string; mime: string; duration_ms: number; codec: string }>(
      e,
      "SELECT key, mime, duration_ms, codec FROM files",
    );
    expect(row).toMatchObject({ mime: "audio/mp4", codec: "aac" });
    expect(row.key.endsWith(".m4a")).toBe(true);
    expect(row.duration_ms).toBeGreaterThan(2500);
    const dir = mkdtempSync(join(tmpdir(), "sb-vp-"));
    const file = join(dir, "x.m4a");
    writeFileSync(file, e.store.objects.get(row.key)?.body ?? Buffer.alloc(0));
    const p = await probeLocal(file, {
      ffprobePath: "ffprobe",
      ffmpegPath: "ffmpeg",
      timeoutMs: 30_000,
    });
    expect(p).toMatchObject({ hasAudio: true, hasVideo: false, audioCodec: "aac" });
    expect(e.store.objects.get(row.key)?.body.length).toBeLessThan(fx.mp4Aac.length);
    rmSync(dir, { recursive: true, force: true });
    expect(tmpLeft(e)).toEqual([]);
    // the watch URL of an audio-only copy is the enclosure, not the copy
    const stream = (
      await e.api.get(`/api/episodes/${s.byTitle("Ep 1").id}/stream`, {
        cookie: w.cookies.listener,
      })
    ).json();
    expect(stream.source).toBe("presigned");
    expect(stream.watch.source).toBe("proxy");

    const k = mk();
    const wk = await k.world();
    const sk = await show(k, wk, () => [vid(1)], {
      storageMode: "preserve",
      keepVideo: true,
      backfill: 1,
    });
    await k.pods.preserve.runWorker();
    const kept = sql1<{ key: string; mime: string }>(k, "SELECT key, mime FROM files");
    expect(kept).toMatchObject({ mime: "video/mp4" });
    expect(kept.key.endsWith(".mp4")).toBe(true);
    expect(k.store.objects.get(kept.key)?.body.equals(fx.mp4Aac)).toBe(true);
    const ks = (
      await k.api.get(`/api/episodes/${sk.byTitle("Ep 1").id}/stream`, {
        cookie: wk.cookies.listener,
      })
    ).json();
    expect(ks.watch.source).toBe("presigned"); // the kept video itself
    expect(
      PodcastDetail.parse(
        (await k.api.get(`/api/podcasts/${sk.d.id}`, { cookie: wk.cookies.listener })).json(),
      ).keepVideo,
    ).toBe(true);
  });

  it("AC-3 audio in a video is not transcoded: unsupported_audio_codec, stream-only, but keep_video can still store it", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/v3.mp4"), { type: "video/mp4" })], {
      storageMode: "preserve",
      backfill: 1,
    });
    await e.pods.preserve.runWorker();
    const id = s.byTitle("Ep 1").id;
    expect(state(e, id)).toMatchObject({
      preserve_state: "failed",
      preserve_error: "unsupported_audio_codec",
    });
    expect(e.store.objects.size).toBe(0);
    expect(tmpLeft(e)).toEqual([]);
    expect(
      (await e.api.get(`/api/episodes/${id}/stream`, { cookie: w.cookies.listener })).json().source,
    ).toBe("proxy");
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_preserve_total\{outcome="unsupported_audio_codec"\} 1/,
    );
    // the audio cache says so too
    const prep = await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: w.cookies.listener });
    expect(prep.statusCode).toBe(202);
    await e.pods.idle();
    const again = await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: w.cookies.listener });
    expect([again.statusCode, again.json().error.code, again.json().error.reason]).toEqual([
      422,
      "audio_extract_failed",
      "unsupported_audio_codec",
    ]);
    expect(
      (await e.api.get(`/api/episodes/${id}/audio`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(422);
    // keep_video stores the original, AC-3 and all
    await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { keepVideo: true },
      { cookie: w.cookies.libAdmin },
    );
    await e.api.post(`/api/podcasts/${s.d.id}/refresh`, {}, { cookie: w.cookies.libAdmin });
    await e.pods.idle();
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
  });

  it("builds an audio cache for stream-mode video: states, ranges, a stable ETag, no bucket request", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/v.mp4"), { type: "video/mp4" })]);
    const id = s.byTitle("Ep 1").id;
    const c = w.cookies.listener;
    expect((await e.api.get(`/api/episodes/${id}/audio`, { cookie: c })).json()).toEqual({
      state: "none",
    });
    expect(
      (await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: w.cookies.noDl })).statusCode,
    ).toBe(403);
    const first = await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: c });
    expect([first.statusCode, first.json().state]).toEqual([202, "preparing"]);
    const dup = await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: c }); // idempotent
    expect(dup.statusCode).toBe(202);
    await e.pods.idle();
    const ready = (await e.api.get(`/api/episodes/${id}/audio`, { cookie: c })).json();
    expect(ready.state).toBe("ready");
    expect((await e.api.post(`/api/episodes/${id}/audio`, {}, { cookie: c })).json()).toEqual({
      state: "ready",
      size: ready.size,
    });
    const url = `/api/episodes/${id}/fetch?dl=1&audio=1`;
    const full = await e.api.get(url, { cookie: c });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.length).toBe(ready.size);
    expect(full.headers["content-type"]).toBe("audio/mp4");
    const etag = String(full.headers.etag);
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const part = await e.api.get(url, {
      cookie: c,
      headers: { range: "bytes=2-9", "if-range": etag },
    });
    expect([part.statusCode, part.headers["content-range"]]).toEqual([
      206,
      `bytes 2-9/${ready.size}`,
    ]);
    expect(part.rawPayload.equals(full.rawPayload.subarray(2, 10))).toBe(true);
    expect(
      (await e.api.get(url, { cookie: c, headers: { range: `bytes=${ready.size + 1}-` } }))
        .statusCode,
    ).toBe(416);
    expect(
      (await e.api.get(url, { cookie: c, headers: { range: "bytes=2-9", "if-range": '"stale"' } }))
        .statusCode,
    ).toBe(200);
    expect((await e.api.get(url, { cookie: w.cookies.noDl })).statusCode).toBe(403);
    const file = readdirSync(join(e.dataDir, "podcast-cache"));
    expect(file).toHaveLength(1);
    expect(file[0]).toMatch(new RegExp(`^${id}-[0-9a-f]{8}\\.m4a$`));
    expect(e.store.calls).toEqual([]);
    expect(tmpLeft(e)).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(/sb_podcast_audio_cache_bytes \d+/);
    // removing the show clears its cache files
    await e.api.delete(`/api/podcasts/${s.d.id}`, { cookie: w.cookies.libAdmin });
    await e.pods.idle();
    expect(readdirSync(join(e.dataDir, "podcast-cache"))).toEqual([]);
  });

  it("evicts the audio cache by size (least recently used) and by 7-day idle age", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-cache-"));
    const tmp = mkdtempSync(join(tmpdir(), "sb-cachetmp-"));
    let t = Date.now();
    const f = createSafeFetch({ userAgent: "t", allow: parseAllowList("127.0.0.1:*").list });
    const mkCache = (maxBytes: number) =>
      new AudioCache({
        dir,
        tmpDir: tmp,
        maxBytes,
        maxEpisodeBytes: 50_000_000,
        headroomBytes: 0,
        tools: { ffprobePath: "ffprobe", ffmpegPath: "ffmpeg", timeoutMs: 60_000 },
        fetch: f,
        now: () => t,
      });
    const cache = mkCache(Math.floor(fx.mp4Aac.length * 0.6)); // room for one extract at most
    const a = { id: "ep-a", enclosureUrl: pub.url("/v.mp4") };
    const b = { id: "ep-b", enclosureUrl: pub.url("/v.mp4?other") };
    pub.on(
      "/v.mp4",
      (_q, r) => void r.writeHead(200, { "content-type": "video/mp4" }).end(fx.mp4Aac),
    );
    cache.prepare(a);
    await cache.idle();
    expect((await cache.state(a)).state).toBe("ready");
    await new Promise((r) => setTimeout(r, 20));
    cache.prepare(b);
    await cache.idle();
    // the older file went; the newest is never evicted
    expect((await cache.state(a)).state).toBe("none");
    expect((await cache.state(b)).state).toBe("ready");
    // age expiry
    const big = mkCache(10_000_000);
    const old = new Date(t - 8 * DAY);
    const entry = readdirSync(dir)[0] as string;
    utimesSync(join(dir, entry), old, old);
    expect(await big.housekeeping()).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
    t += 1;
  });

  it("skips HLS items with a count and never hands ffmpeg a URL", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [
      item(e, 1, pub.url("/live.m3u8"), { type: "application/x-mpegURL", title: "live" }),
      item(e, 2, pub.url("/a.mp3"), { title: "real" }),
    ]);
    expect(s.d.episodeCount).toBe(1);
    expect(s.byTitle("real")).toBeDefined();
    expect(s.byTitle("live")).toBeUndefined();
  });
});
