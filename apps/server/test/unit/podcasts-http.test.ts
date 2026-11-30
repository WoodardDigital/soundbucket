import { rmSync } from "node:fs";
import {
  EpisodeDetail,
  EpisodesResponse,
  HomeResponse,
  PodcastDetail,
  PodcastsResponse,
  ProgressListResponse,
  SyncResponse,
} from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ADD_BUDGET_MS } from "../../src/podcasts/service.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
const MIN = 60_000;
let pub: Publisher;
let fx: PodcastFixtures;
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b).file("/c.jpg", fx.jpg, { type: "image/jpeg" });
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
const FORBIDDEN_KEYS = /"(bucket|key|etag|prefix)"\s*:/;

/** A feed route with a mutable item list. */
function feedRoute(
  e: PodcastEnv,
  items: () => Parameters<typeof feedXml>[0]["items"],
  title = "Test Show",
) {
  const path = `/feed-${++seq}.xml`;
  pub.feed(path, () => feedXml({ title, author: "Ann", cover: pub.url("/c.jpg"), items: items() }));
  return { path, url: pub.url(path), e };
}
const ep = (e: PodcastEnv, n: number, o: Record<string, unknown> = {}) => ({
  guid: `g${n}`,
  title: `Episode ${n}`,
  pubDate: e.clock.t - n * DAY,
  url: pub.url(n % 2 ? "/a.mp3" : "/b.mp3"),
  duration: "0:03",
  ...o,
});

async function addShow(
  e: PodcastEnv,
  w: Awaited<ReturnType<PodcastEnv["world"]>>,
  url: string,
  extra: object = {},
  cookie = w.cookies.libAdmin,
) {
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: url, ...extra },
    { cookie },
  );
  return res;
}

describe("adding a feed", () => {
  it("creates the show, its episodes, a follow and the cover; leaks no bucket detail", async () => {
    const e = mk();
    const w = await e.world();
    const items = [ep(e, 1), ep(e, 2, { type: "video/mp4", url: pub.url("/v.mp4") })];
    const f = feedRoute(e, () => items);
    const res = await addShow(e, w, f.url);
    expect(res.statusCode, res.body).toBe(201);
    const d = PodcastDetail.parse(res.json());
    expect(d).toMatchObject({
      title: "Test Show",
      author: "Ann",
      storageMode: "stream",
      episodeCount: 2,
      followed: true,
      canManage: true,
      feedStatus: "ok",
      retention: { kind: "all", value: null },
      keepVideo: false,
    });
    expect(d.feedUrl).toBe(f.url); // managers see it
    await e.pods.idle();
    const again = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(again.coverHash).toMatch(/^[0-9a-f]{64}$/);
    const cover = await e.api.get(`/api/items/${d.id}/cover?size=thumb&v=${again.coverHash}`, {
      cookie: w.cookies.libAdmin,
    });
    expect(cover.statusCode).toBe(200);
    expect(cover.headers["content-type"]).toBe("image/jpeg");
    expect(cover.headers["cache-control"]).toContain("immutable");
    const row = e.opened.sqlite.prepare("SELECT source FROM art").get() as { source: string };
    expect(row.source).toBe("feed");

    const list = EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(list.total).toBe(2);
    expect(list.episodes.map((x) => x.title)).toEqual(["Episode 1", "Episode 2"]); // newest first
    expect(list.episodes[1]?.mediaKind).toBe("video");
    const oldest = EpisodesResponse.parse(
      (
        await e.api.get(`/api/podcasts/${d.id}/episodes?sort=oldest`, {
          cookie: w.cookies.libAdmin,
        })
      ).json(),
    );
    expect(oldest.episodes.map((x) => x.title)).toEqual(["Episode 2", "Episode 1"]);
    for (const body of [res.body, list.episodes.length ? JSON.stringify(list) : ""]) {
      expect(body).not.toMatch(FORBIDDEN_KEYS);
    }
    const detail = await e.api.get(`/api/episodes/${list.episodes[0]?.id}`, {
      cookie: w.cookies.libAdmin,
    });
    expect(EpisodeDetail.parse(detail.json()).canPin).toBe(true);
    expect(detail.body).not.toMatch(FORBIDDEN_KEYS);
    // nothing else was fetched but the feed and the cover
    expect(
      pub.requests.filter((r) => r.url.startsWith("/a.mp3") || r.url.startsWith("/b.mp3")),
    ).toHaveLength(0);
  });

  it("answers a duplicate add with 409 and the existing id", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const first = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    const dup = await addShow(e, w, `${f.url}#other-fragment`);
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toMatchObject({ code: "already_subscribed", podcastId: first.id });
    // the same feed may live in another library
    const other = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib2.id, feedUrl: f.url },
      { cookie: w.cookies.otherAdmin },
    );
    expect(other.statusCode).toBe(201);
  });

  it("maps every failure to its code and leaves no rows behind", async () => {
    const e = mk({ settings: { SB_PODCAST_MAX_FEED_MB: "1" } });
    const w = await e.world();
    pub.on(
      "/html",
      (_q, r) =>
        void r.writeHead(200, { "content-type": "text/html" }).end("<html><body>hi</body></html>"),
    );
    pub.on(
      "/doctype",
      (_q, r) =>
        void r.end(
          `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><rss version="2.0"><channel><title>x</title></channel></rss>`,
        ),
    );
    pub.on(
      "/hls",
      (_q, r) =>
        void r.end(
          feedXml({
            items: [{ guid: "h", url: pub.url("/live.m3u8"), type: "application/x-mpegURL" }],
          }),
        ),
    );
    pub.on(
      "/big",
      (_q, r) =>
        void r.end(
          feedXml({ items: [], extra: `<description>${"x".repeat(1_300_000)}</description>` }),
        ),
    );
    pub.on("/boom", (_q, r) => void r.writeHead(503).end("upstream internal error text"));
    const cases: [string, number, string][] = [
      ["ftp://example.com/feed", 422, "feed_url_invalid"],
      ["https://user:pw@example.com/feed", 422, "feed_url_invalid"],
      ["http://127.0.0.1:1/never", 422, "feed_unreachable"],
      [pub.url("/boom"), 422, "feed_unreachable"],
      [pub.url("/missing"), 422, "feed_unreachable"],
      [pub.url("/big"), 422, "feed_too_large"],
      [pub.url("/html"), 422, "not_a_feed"],
      [pub.url("/doctype"), 422, "not_a_feed"],
      [pub.url("/hls"), 422, "no_playable_episodes"],
    ];
    for (const [url, status, code] of cases) {
      const res = await addShow(e, w, url);
      expect([res.statusCode, res.json().error.code], url).toEqual([status, code]);
      expect(res.body).not.toContain("upstream internal error text");
      expect(res.body).not.toContain("127.0.0.1");
    }
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM items WHERE kind = 'podcast'").get(),
    ).toEqual({ n: 0 });
    expect(e.opened.sqlite.prepare("SELECT count(*) n FROM episodes").get()).toEqual({ n: 0 });
    expect((await addShow(e, w, "http://example.com/x", {}, w.cookies.admin)).statusCode).not.toBe(
      201,
    );

    const f = feedRoute(e, () => [ep(e, 1)]);
    const wrongKind = await e.api.post(
      "/api/podcasts",
      { libraryId: w.books.id, feedUrl: f.url },
      { cookie: w.cookies.admin },
    );
    expect([wrongKind.statusCode, wrongKind.json().error.code]).toEqual([
      400,
      "wrong_library_kind",
    ]);
    for (const body of [
      { retention: { kind: "last_n" } },
      { retention: { kind: "days", value: 0 } },
      { retention: { kind: "days", value: 99999 } },
      { backfill: 201 },
      { storageMode: "bogus" },
    ]) {
      const bad = await addShow(e, w, f.url, body);
      expect([bad.statusCode, bad.json().error.code], JSON.stringify(body)).toEqual([
        400,
        "invalid_request",
      ]);
    }
    expect(
      (await e.api.post("/api/podcasts", { libraryId: w.lib.id }, { cookie: w.cookies.admin }))
        .statusCode,
    ).toBe(400);
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM items WHERE kind = 'podcast'").get(),
    ).toEqual({ n: 0 });
  });

  it("refuses private feeds without the allow-list and makes no connection (proof by socket spy)", async () => {
    const e = mk({ allow: "" });
    const w = await e.world();
    const before = pub.connections;
    const f = feedRoute(e, () => [ep(e, 1)]);
    const res = await addShow(e, w, f.url);
    expect([res.statusCode, res.json().error.code]).toEqual([422, "feed_url_blocked"]);
    expect(pub.connections).toBe(before);
    expect(res.body).not.toContain("127.0.0.1");
    expect(res.body).not.toContain(f.path);
    const metrics = await e.metrics.registry.metrics();
    // the fake publisher listens on a random port: refused by the port rule before any DNS
    expect(metrics).toMatch(/sb_podcast_ssrf_blocked_total\{stage="port"\} 1/);
    // the same feed works when its host is allow-listed (separate env above proves the other half)
    const e2 = mk();
    const w2 = await e2.world();
    expect((await addShow(e2, w2, f.url)).statusCode).toBe(201);
  });

  it("enforces the 15 s budget of the in-request fetch", async () => {
    expect(ADD_BUDGET_MS).toBe(15_000);
    const e = mk({ service: { addBudgetMs: 300 } });
    const w = await e.world();
    pub.on("/stall", () => undefined); // never answers
    const t0 = Date.now();
    const res = await addShow(e, w, pub.url("/stall"));
    expect([res.statusCode, res.json().error.code]).toEqual([422, "feed_unreachable"]);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM items WHERE kind = 'podcast'").get(),
    ).toEqual({ n: 0 });
  });

  it("refuses preserve on a read-only bucket with 409 and creates nothing", async () => {
    const e = mk({ readOnly: true });
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const res = await addShow(e, w, f.url, { storageMode: "preserve" });
    expect([res.statusCode, res.json().error.code]).toEqual([409, "bucket_read_only"]);
    expect(res.json().error.message).toContain("read-only");
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM items WHERE kind = 'podcast'").get(),
    ).toEqual({ n: 0 });
    expect(e.store.calls).toEqual([]);
    expect((await addShow(e, w, f.url)).statusCode).toBe(201); // stream still works
  });

  it("answers 503 podcasts_disabled on management routes when disabled", async () => {
    const e = mk({ settings: { SB_PODCASTS_ENABLED: "false" } });
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const res = await addShow(e, w, f.url);
    expect([res.statusCode, res.json().error.code]).toEqual([503, "podcasts_disabled"]);
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.admin })).json(),
    );
    expect(caps.capabilities).toEqual({
      enabled: false,
      preserve: false,
      preserveReason: null,
      storage: null,
      discovery: false,
    });
  });
});

describe("zero outbound by default", () => {
  it("makes no request with no feeds and no search, at startup or in a full pass", async () => {
    const e = mk();
    await e.world();
    const before = { c: pub.connections, r: pub.requests.length };
    let sockets = 0;
    const net = await import("node:net");
    const orig = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (this: import("node:net").Socket, ...a: unknown[]) {
      sockets++;
      return (orig as (...x: unknown[]) => unknown).apply(this, a) as never;
    } as never;
    try {
      expect(e.pods.recoverInterrupted()).toBe(0);
      await e.pods.runPass();
      await e.pods.housekeeping();
      await e.pods.preserve.runWorker();
    } finally {
      net.Socket.prototype.connect = orig;
    }
    expect(sockets).toBe(0);
    expect(pub.connections).toBe(before.c);
    expect(pub.requests.length).toBe(before.r);
  });

  it("with podcasts disabled a due feed is not polled", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    expect((await addShow(e, w, f.url)).statusCode).toBe(201);
    const off = mk({ settings: { SB_PODCASTS_ENABLED: "false" } });
    const n = pub.requests.length;
    off.opened.sqlite.prepare("SELECT 1").get();
    await off.pods.runPass();
    expect(pub.requests.length).toBe(n);
  });
});

describe("roles and scoping", () => {
  it("lets listeners read, follow and play but never manage; library admins manage their own library only", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1), ep(e, 2)]);
    const d = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    const eps = EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.admin })).json(),
    );
    const epId = eps.episodes[0]?.id as string;
    const c = w.cookies;

    // listener: read
    const asListener = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: c.listener })).json(),
    );
    expect(asListener).toMatchObject({
      canManage: false,
      followed: false,
      feedUrl: null,
      lastError: null,
      consecutiveFailures: null,
      nextPollAt: null,
      pollIntervalMinutes: null,
    });
    const asListenerRaw = (await e.api.get(`/api/podcasts/${d.id}`, { cookie: c.listener })).body;
    expect(asListenerRaw).not.toContain(f.path);
    expect(asListenerRaw).not.toMatch(FORBIDDEN_KEYS);
    expect(
      (await e.api.get(`/api/episodes/${epId}/stream`, { cookie: c.listener })).statusCode,
    ).toBe(200);
    // listener: follow is per user
    expect(
      (await e.api.put(`/api/podcasts/${d.id}/follow`, {}, { cookie: c.listener })).statusCode,
    ).toBe(204);
    expect(
      (await e.api.put(`/api/podcasts/${d.id}/follow`, {}, { cookie: c.listener })).statusCode,
    ).toBe(204); // idempotent
    const followed = (u: string) => PodcastDetail.parse(JSON.parse(u)).followed;
    expect(followed((await e.api.get(`/api/podcasts/${d.id}`, { cookie: c.listener })).body)).toBe(
      true,
    );
    expect(followed((await e.api.get(`/api/podcasts/${d.id}`, { cookie: c.noDl })).body)).toBe(
      false,
    );
    const mine = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts?followed=1", { cookie: c.listener })).json(),
    );
    expect(mine.podcasts.map((p) => p.id)).toEqual([d.id]);
    expect(
      PodcastsResponse.parse(
        (await e.api.get("/api/podcasts?followed=1", { cookie: c.noDl })).json(),
      ).total,
    ).toBe(0);
    expect(
      (await e.api.delete(`/api/podcasts/${d.id}/follow`, { cookie: c.listener })).statusCode,
    ).toBe(204);
    expect(
      PodcastsResponse.parse(
        (await e.api.get("/api/podcasts?followed=1", { cookie: c.listener })).json(),
      ).total,
    ).toBe(0);

    // listener: 403 on management routes for a feed they did not add (adding one is allowed)
    const mgmt = [
      () => e.api.patch(`/api/podcasts/${d.id}`, { keepVideo: true }, { cookie: c.listener }),
      () => e.api.delete(`/api/podcasts/${d.id}`, { cookie: c.listener }),
      () => e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: c.listener }),
      () => e.api.post(`/api/podcasts/${d.id}/preserved/clear`, {}, { cookie: c.listener }),
      () => e.api.put(`/api/episodes/${epId}/pin`, { pinned: true }, { cookie: c.listener }),
    ];
    for (const call of mgmt) expect((await call()).statusCode).toBe(403);

    // a library admin of ANOTHER library: 404 (the show is invisible), discover is allowed (manages one)
    const other = [
      () => e.api.get(`/api/podcasts/${d.id}`, { cookie: c.otherAdmin }),
      () => e.api.patch(`/api/podcasts/${d.id}`, { keepVideo: true }, { cookie: c.otherAdmin }),
      () => e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: c.otherAdmin }),
      () => e.api.put(`/api/episodes/${epId}/pin`, { pinned: true }, { cookie: c.otherAdmin }),
      () => e.api.get(`/api/episodes/${epId}`, { cookie: c.otherAdmin }),
      () => e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: c.otherAdmin }),
    ];
    for (const call of other) expect((await call()).statusCode).toBe(404);
    expect(
      (
        await e.api.post(
          "/api/podcasts",
          { libraryId: w.lib.id, feedUrl: f.url },
          { cookie: c.otherAdmin },
        )
      ).statusCode,
    ).toBe(404);

    // no grant at all: 404 on everything, and empty lists
    for (const call of [
      () => e.api.get(`/api/podcasts/${d.id}`, { cookie: c.outsider }),
      () => e.api.get(`/api/episodes/${epId}`, { cookie: c.outsider }),
      () => e.api.get(`/api/episodes/${epId}/stream`, { cookie: c.outsider }),
      () => e.api.get(`/api/episodes/${epId}/fetch`, { cookie: c.outsider }),
      () => e.api.put(`/api/podcasts/${d.id}/follow`, {}, { cookie: c.outsider }),
      () =>
        e.api.put(
          `/api/progress/episodes/${epId}`,
          {
            positionMs: 1,
            durationMs: 10,
            isFinished: false,
            clientUpdatedAt: e.clock.t,
            deviceId: "x",
          },
          { cookie: c.outsider },
        ),
      () => e.api.get("/api/podcasts/discover?q=x", { cookie: c.outsider }),
    ]) {
      expect((await call()).statusCode).toBe(404);
    }
    expect(
      PodcastsResponse.parse((await e.api.get("/api/podcasts", { cookie: c.outsider })).json())
        .total,
    ).toBe(0);
    expect(
      (await e.api.get(`/api/podcasts?library=${w.lib.id}`, { cookie: c.outsider })).statusCode,
    ).toBe(404);

    // library admin of this library can do it all
    expect(
      (await e.api.patch(`/api/podcasts/${d.id}`, { keepVideo: true }, { cookie: c.libAdmin }))
        .statusCode,
    ).toBe(200);
    expect(
      (await e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: c.libAdmin })).statusCode,
    ).toBe(202);
    const ownDetail = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: c.libAdmin })).json(),
    );
    expect(ownDetail.keepVideo).toBe(true);
    expect(ownDetail.feedUrl).toBe(f.url);
    // unauthenticated
    expect((await e.api.get("/api/podcasts")).statusCode).toBe(401);

    // audit trail: hosts only, never a URL
    const audit = JSON.stringify(
      e.opened.sqlite
        .prepare(
          "SELECT action, details_json FROM audit_events WHERE action LIKE 'podcast.%' OR action = 'episode.pin'",
        )
        .all(),
    );
    expect(audit).toContain("podcast.add");
    expect(audit).toContain("podcast.update");
    expect(audit).toContain("127.0.0.1");
    expect(audit).not.toContain(f.path);
    expect(audit).not.toContain("http://");
  });

  it("limits management writes per session (20 a minute)", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const d = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      const r = await e.api.patch(
        `/api/podcasts/${d.id}`,
        { keepVideo: i % 2 === 0 },
        { cookie: w.cookies.libAdmin },
      );
      if (r.statusCode === 429) {
        limited++;
        expect(r.json().error.code).toBe("rate_limited");
      }
    }
    expect(limited).toBeGreaterThan(0);
  });
});

describe("polling", () => {
  async function setup(
    items: () => ReturnType<typeof feedRoute> extends infer _
      ? Parameters<typeof feedXml>[0]["items"]
      : never,
    o: Parameters<typeof makePodcastEnv>[0] = {},
  ) {
    const e = mk(o);
    const w = await e.world();
    const f = feedRoute(e, items);
    const d = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    await e.pods.idle();
    const row = () =>
      e.opened.sqlite.prepare("SELECT * FROM podcasts WHERE item_id = ?").get(d.id) as Record<
        string,
        unknown
      >;
    const ids = () =>
      Object.fromEntries(
        (
          e.opened.sqlite
            .prepare("SELECT guid, id FROM episodes WHERE podcast_item_id = ?")
            .all(d.id) as { guid: string; id: string }[]
        ).map((r) => [r.guid, r.id]),
      );
    return { e, w, f, d, row, ids };
  }

  it("polls what is due and uses conditional GET (304 parses nothing)", async () => {
    const items = [ep({ clock: { t: 1_800_000_000_000 } } as never, 1)];
    const s = await setup(() => items);
    expect(s.row().etag).toBeTruthy();
    const hits0 = pub.hitsOf(s.f.path);
    await s.e.pods.runPass(); // not due yet
    expect(pub.hitsOf(s.f.path)).toBe(hits0);
    s.e.clock.t += 61 * MIN * 1.2;
    await s.e.pods.runPass();
    expect(pub.hitsOf(s.f.path)).toBe(hits0 + 1);
    const last = pub.requests.filter((r) => r.url.startsWith(s.f.path)).at(-1);
    expect(last?.headers["if-none-match"]).toBeTruthy();
    expect(s.row().next_poll_at as number).toBeGreaterThan(s.e.clock.t);
    expect(await s.e.metrics.registry.metrics()).toMatch(
      /sb_podcast_polls_total\{outcome="not_modified"\} 1/,
    );
    expect(await s.e.metrics.registry.metrics()).toMatch(
      /sb_podcast_poll_duration_seconds_count \d+/,
    );
    expect(await s.e.metrics.registry.metrics()).toMatch(/sb_podcast_feeds\{status="ok"\} 1/);
  });

  it("keeps episode ids across title changes and new episodes, and truncated feeds keep old episodes", async () => {
    const e = mk();
    const w = await e.world();
    let items = [ep(e, 1), ep(e, 2), ep(e, 3)];
    let title = "Test Show";
    const path = `/feed-${++seq}.xml`;
    pub.feed(path, () => feedXml({ title, items }));
    const d = PodcastDetail.parse((await addShow(e, w, pub.url(path))).json());
    const ids = () =>
      Object.fromEntries(
        (
          e.opened.sqlite
            .prepare("SELECT guid, id FROM episodes WHERE podcast_item_id = ?")
            .all(d.id) as { guid: string; id: string }[]
        ).map((r) => [r.guid, r.id]),
      );
    const before = ids();
    expect(Object.keys(before)).toHaveLength(3);

    title = "Renamed Show";
    items = [ep(e, 0, { title: "Brand new" }), { ...ep(e, 1), title: "Episode 1 (edited)" }];
    e.clock.t += 2 * 3_600_000;
    await e.pods.runPass();
    const after = ids();
    expect(after.g1).toBe(before.g1);
    expect(after.g2).toBe(before.g2); // absent from the later feed, kept
    expect(after.g3).toBe(before.g3);
    expect(Object.keys(after)).toHaveLength(4);
    const detail = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(detail.title).toBe("Renamed Show");
    expect(detail.episodeCount).toBe(4);
    const list = EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(list.episodes.map((x) => x.title)).toContain("Episode 1 (edited)");
    expect(list.episodes.find((x) => x.id === before.g1)?.title).toBe("Episode 1 (edited)");
    expect(await e.metrics.registry.metrics()).toMatch(/sb_podcast_new_episodes_total 4/);
    // search follows the rewrite
    const hits = (
      await e.api.get("/api/podcasts/search?q=brand", { cookie: w.cookies.libAdmin })
    ).json();
    expect(hits.episodes.map((x: { title: string }) => x.title)).toEqual(["Brand new"]);
    expect(
      (await e.api.get("/api/podcasts/search?q=renamed", { cookie: w.cookies.libAdmin })).json()
        .podcasts,
    ).toHaveLength(1);
    expect(
      (await e.api.get("/api/podcasts/search?q=test", { cookie: w.cookies.libAdmin })).json()
        .podcasts,
    ).toHaveLength(0);
  });

  it("backs off on failures, turns to error from the third, recovers, and 410 means gone", async () => {
    const e = mk();
    const w = await e.world();
    const path = `/feed-${++seq}.xml`;
    let mode: "ok" | "500" | "410" = "ok";
    pub.on(path, (_q, r) => {
      if (mode === "500") return void r.writeHead(500).end("boom secret");
      if (mode === "410") return void r.writeHead(410).end();
      r.end(feedXml({ items: [ep(e, 1)] }));
    });
    const d = PodcastDetail.parse((await addShow(e, w, pub.url(path))).json());
    const row = () =>
      e.opened.sqlite.prepare("SELECT * FROM podcasts WHERE item_id = ?").get(d.id) as Record<
        string,
        number | string | null
      >;
    mode = "500";
    const seen: [number, string, number][] = [];
    for (let i = 0; i < 4; i++) {
      e.clock.t = (row().next_poll_at as number) + 1;
      await e.pods.runPass();
      seen.push([
        row().consecutive_failures as number,
        row().feed_status as string,
        (row().next_poll_at as number) - e.clock.t,
      ]);
    }
    expect(seen.map((s) => s[0])).toEqual([1, 2, 3, 4]);
    expect(seen.map((s) => s[1])).toEqual(["ok", "ok", "error", "error"]);
    // interval 60 min, backoff 60*2^failuresBefore: 1h, 2h, 4h, 8h
    expect(seen.map((s) => s[2] / MIN)).toEqual([60, 120, 240, 480]);
    expect(String(row().last_error)).toMatch(/^feed_unreachable: bad_status 500/);
    expect(String(row().last_error).length).toBeLessThanOrEqual(200);
    expect(String(row().last_error)).not.toContain("boom secret");
    const asManager = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(asManager).toMatchObject({ feedStatus: "error", consecutiveFailures: 4 });
    expect(asManager.lastError).toContain("bad_status");

    mode = "ok";
    e.clock.t = (row().next_poll_at as number) + 1;
    await e.pods.runPass();
    expect(row()).toMatchObject({ consecutive_failures: 0, feed_status: "ok", last_error: null });

    mode = "410";
    e.clock.t = (row().next_poll_at as number) + 1;
    await e.pods.runPass();
    expect(row()).toMatchObject({ feed_status: "gone", next_poll_at: null });
    expect(
      e.opened.sqlite
        .prepare("SELECT count(*) n FROM episodes WHERE podcast_item_id = ?")
        .get(d.id),
    ).toEqual({ n: 1 });
    const hits = pub.hitsOf(path);
    e.clock.t += 30 * DAY;
    await e.pods.runPass();
    expect(pub.hitsOf(path)).toBe(hits); // gone feeds are not polled again
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_podcast_polls_total\{outcome="error"\} 4/);
    expect(m).toMatch(/sb_podcast_polls_total\{outcome="gone"\} 1/);
  });

  it("follows a permanent redirect on the first hop and keeps the show's identity", async () => {
    const e = mk();
    const w = await e.world();
    const oldPath = `/old-${++seq}.xml`;
    const newPath = `/new-${++seq}.xml`;
    pub.feed(oldPath, () => feedXml({ items: [ep(e, 1)] }));
    pub.feed(newPath, () => feedXml({ items: [ep(e, 1), ep(e, 2)] }));
    const d = PodcastDetail.parse((await addShow(e, w, pub.url(oldPath))).json());
    const key = (
      e.opened.sqlite.prepare("SELECT source_key FROM items WHERE id = ?").get(d.id) as {
        source_key: string;
      }
    ).source_key;
    const ids = e.opened.sqlite.prepare("SELECT id FROM episodes").all();
    // the publisher moves the feed with a 301; a 302 elsewhere must not change anything
    pub.redirect(oldPath, pub.url(newPath), 301);
    e.clock.t += 2 * 3_600_000;
    await e.pods.runPass();
    const row = e.opened.sqlite
      .prepare("SELECT feed_url FROM podcasts WHERE item_id = ?")
      .get(d.id) as { feed_url: string };
    expect(row.feed_url).toBe(pub.url(newPath));
    expect(
      (
        e.opened.sqlite.prepare("SELECT source_key FROM items WHERE id = ?").get(d.id) as {
          source_key: string;
        }
      ).source_key,
    ).toBe(key);
    expect((e.opened.sqlite.prepare("SELECT id FROM episodes").all() as unknown[]).length).toBe(2);
    expect(e.opened.sqlite.prepare("SELECT id FROM episodes").all()).toEqual(
      expect.arrayContaining(ids),
    );
    // adding the old URL again is a different feed identity (the stored URL moved, the key did not)
    pub.redirect(oldPath, pub.url(newPath), 302);
    e.clock.t += 5 * 3_600_000;
    await e.pods.runPass();
    expect(
      (
        e.opened.sqlite.prepare("SELECT feed_url FROM podcasts WHERE item_id = ?").get(d.id) as {
          feed_url: string;
        }
      ).feed_url,
    ).toBe(pub.url(newPath));
  });

  it("picks up only due feeds after a restart (state lives in the database)", async () => {
    const e = mk();
    const w = await e.world();
    const a = feedRoute(e, () => [ep(e, 1)]);
    const b = feedRoute(e, () => [ep(e, 1)]);
    const da = PodcastDetail.parse((await addShow(e, w, a.url)).json());
    PodcastDetail.parse((await addShow(e, w, b.url)).json());
    e.clock.t += 3 * 3_600_000;
    e.opened.sqlite
      .prepare("UPDATE podcasts SET next_poll_at = ? WHERE item_id = ?")
      .run(e.clock.t + DAY, da.id);
    const ha = pub.hitsOf(a.path);
    const hb = pub.hitsOf(b.path);
    expect(e.pods.recoverInterrupted()).toBe(0);
    await e.pods.runPass();
    expect(pub.hitsOf(a.path)).toBe(ha);
    expect(pub.hitsOf(b.path)).toBe(hb + 1);
  });

  it("polls one feed per host at a time and honours the batch size", async () => {
    const e = mk({ settings: { SB_PODCAST_POLL_BATCH: "2", SB_PODCAST_POLL_CONCURRENCY: "4" } });
    const w = await e.world();
    const feeds = [
      feedRoute(e, () => [ep(e, 1)]),
      feedRoute(e, () => [ep(e, 1)]),
      feedRoute(e, () => [ep(e, 1)]),
    ];
    for (const f of feeds) await addShow(e, w, f.url);
    e.clock.t += 3 * 3_600_000;
    const before = feeds.map((f) => pub.hitsOf(f.path));
    await e.pods.runPass();
    const polled = feeds.filter((f, i) => pub.hitsOf(f.path) > (before[i] as number)).length;
    expect(polled).toBe(2);
  });

  it("manual refresh is queued, coalesced and limited to one per feed per minute", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const d = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    const h0 = pub.hitsOf(f.path);
    const first = await e.api.post(
      `/api/podcasts/${d.id}/refresh`,
      {},
      { cookie: w.cookies.libAdmin },
    );
    expect([first.statusCode, first.json()]).toEqual([202, { queued: true }]);
    await e.pods.idle();
    expect(pub.hitsOf(f.path)).toBe(h0 + 1);
    const second = await e.api.post(
      `/api/podcasts/${d.id}/refresh`,
      {},
      { cookie: w.cookies.libAdmin },
    );
    expect(second.statusCode).toBe(429);
    expect(Number(second.headers["retry-after"])).toBeGreaterThan(0);
    e.clock.t += 61_000;
    expect(
      (await e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: w.cookies.libAdmin }))
        .statusCode,
    ).toBe(202);
  });
});

describe("browse, progress, home and sync", () => {
  async function shows(e: PodcastEnv, w: Awaited<ReturnType<PodcastEnv["world"]>>) {
    const f1 = feedRoute(e, () => [ep(e, 1), ep(e, 2), ep(e, 3), ep(e, 45)], "Alpha Show");
    const f2 = feedRoute(e, () => [ep(e, 1, { guid: "z1", title: "Zed one" })], "Zulu Show");
    const a = PodcastDetail.parse((await addShow(e, w, f1.url)).json());
    const z = PodcastDetail.parse((await addShow(e, w, f2.url, {}, w.cookies.admin)).json());
    const list = async (id: string, cookie = w.cookies.listener) =>
      EpisodesResponse.parse((await e.api.get(`/api/podcasts/${id}/episodes`, { cookie })).json())
        .episodes;
    return { a, z, list };
  }
  const put = (e: PodcastEnv, id: string, body: object, cookie: string) =>
    e.api.put(`/api/progress/episodes/${id}`, body, { cookie });
  const pbody = (e: PodcastEnv, o: Partial<Record<string, unknown>> = {}) => ({
    positionMs: 10_000,
    durationMs: 100_000,
    isFinished: false,
    clientUpdatedAt: e.clock.t,
    deviceId: "dev",
    ...o,
  });

  it("lists, filters, sorts shows by title with followed first, and counts unplayed per caller in the 30-day window", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const c = w.cookies;
    const all = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: c.listener })).json(),
    );
    expect(all.podcasts.map((p) => p.title)).toEqual(["Alpha Show", "Zulu Show"]);
    // a listener starts with no storage allowance: streaming only
    expect(all.capabilities).toEqual({
      enabled: true,
      preserve: false,
      preserveReason: "no_allowance",
      storage: { usedBytes: 0, maxBytes: 0 },
      discovery: true,
    });
    // the 45-day-old episode is outside the window
    expect(all.podcasts[0]?.episodeCount).toBe(4);
    expect(all.podcasts[0]?.unplayedCount).toBe(3);
    await e.api.put(`/api/podcasts/${s.z.id}/follow`, {}, { cookie: c.listener });
    const order = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: c.listener })).json(),
    );
    expect(order.podcasts.map((p) => p.title)).toEqual(["Zulu Show", "Alpha Show"]); // followed first
    expect((await e.api.get("/api/podcasts?q=zulu", { cookie: c.listener })).json().total).toBe(1);
    expect((await e.api.get("/api/podcasts?q=%22%22", { cookie: c.listener })).statusCode).toBe(
      400,
    );
    expect(
      (await e.api.get(`/api/podcasts?library=${w.lib2.id}`, { cookie: c.listener })).statusCode,
    ).toBe(404);
    // mark two played for the listener only
    const eps = await s.list(s.a.id);
    await put(
      e,
      eps[0]?.id as string,
      pbody(e, { positionMs: 100_000, isFinished: true }),
      c.listener,
    );
    await put(e, eps[1]?.id as string, pbody(e), c.listener); // in progress counts as unplayed
    const mine = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: c.listener })).json(),
    );
    expect(mine.podcasts.find((p) => p.id === s.a.id)?.unplayedCount).toBe(2);
    const theirs = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: c.noDl })).json(),
    );
    expect(theirs.podcasts.find((p) => p.id === s.a.id)?.unplayedCount).toBe(3);
    const unplayed = EpisodesResponse.parse(
      (
        await e.api.get(`/api/podcasts/${s.a.id}/episodes?filter=unplayed`, { cookie: c.listener })
      ).json(),
    );
    expect(unplayed.episodes.map((x) => x.id)).not.toContain(eps[0]?.id);
    expect(unplayed.total).toBe(3);
    // libraries list shows the podcast count
    const libs = (await e.api.get("/api/libraries", { cookie: c.listener })).json().libraries;
    expect(libs.find((l: { id: string }) => l.id === w.lib.id).itemCount).toBe(2);
    // latest episodes
    const latest = EpisodesResponse.parse(
      (
        await e.api.get("/api/episodes?followed=1&unplayed=1&sort=newest&limit=10", {
          cookie: c.listener,
        })
      ).json(),
    );
    expect(latest.episodes.every((x) => x.podcastTitle === "Zulu Show")).toBe(true);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_items\{library="[0-9a-f-]+",kind="podcast"\} 2/,
    );
  });

  it("episode progress: last write wins, stale returns the winner, clamps, history rows, mark played/unplayed", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const id = (await s.list(s.a.id))[0]?.id as string;
    const c = w.cookies.listener;
    const r1 = await put(
      e,
      id,
      pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t, listenedMs: 4000 }),
      c,
    );
    expect([r1.statusCode, r1.json().applied, r1.json().progress.targetType]).toEqual([
      200,
      true,
      "episode",
    ]);
    const stale = await put(
      e,
      id,
      pbody(e, { positionMs: 1000, clientUpdatedAt: e.clock.t - 1000 }),
      c,
    );
    expect(stale.json()).toMatchObject({ applied: false, progress: { positionMs: 5000 } });
    const newer = await put(
      e,
      id,
      pbody(e, { positionMs: 9000, clientUpdatedAt: e.clock.t + 5 }),
      c,
    );
    expect(newer.json().applied).toBe(true);
    const future = await put(
      e,
      id,
      pbody(e, { positionMs: 9500, clientUpdatedAt: e.clock.t + 10 * DAY }),
      c,
    );
    expect(future.json().progress.clientUpdatedAt).toBeLessThanOrEqual(e.clock.t + 60_000);
    const old = await put(e, id, pbody(e, { clientUpdatedAt: e.clock.t - 400 * DAY }), c);
    expect([old.statusCode, old.json().error.code]).toEqual([400, "timestamp_too_old"]);
    const noDur = await put(e, id, pbody(e, { durationMs: 0 }), c);
    expect([noDur.statusCode, noDur.json().error.code]).toEqual([400, "invalid_duration"]);
    expect((await put(e, "no-such-episode", pbody(e), c)).statusCode).toBe(404);
    const hist = e.opened.sqlite.prepare("SELECT target_type, listened_ms FROM play_history").all();
    expect(hist).toEqual([{ target_type: "episode", listened_ms: 4000 }]);
    // mark played, then unplayed
    e.clock.t += 1000;
    await put(e, id, pbody(e, { positionMs: 100_000, isFinished: true }), c);
    let d = EpisodeDetail.parse((await e.api.get(`/api/episodes/${id}`, { cookie: c })).json());
    expect(d.progress?.isFinished).toBe(true);
    e.clock.t += 1000;
    await put(e, id, pbody(e, { positionMs: 0, isFinished: false }), c);
    d = EpisodeDetail.parse((await e.api.get(`/api/episodes/${id}`, { cookie: c })).json());
    expect(d.progress).toMatchObject({ isFinished: false, positionMs: 0 });
    // a book progress row is untouched by all of this
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM progress WHERE target_type = 'book'").get(),
    ).toEqual({ n: 0 });
  });

  it("GET /api/progress lists episode rows for visible episodes only; sync mixes books and episodes with partial failure", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const id = (await s.list(s.a.id))[0]?.id as string;
    const book = e.seed({
      libraryId: w.books.id,
      sourceKey: "books/B/",
      title: "B",
      files: [{ key: "books/B/1.mp3", size: 10 }],
    });
    e.svc.libraries.setGrant({ libraryId: w.books.id, userId: w.listener.id, role: "listener" });
    const c = w.cookies.listener;
    const t = e.clock.t;
    const sync = await e.api.post(
      "/api/sync",
      {
        progress: [
          {
            itemId: id,
            targetType: "episode",
            ...pbody(e, { positionMs: 7000, clientUpdatedAt: t }),
          },
          { itemId: book.itemId, ...pbody(e, { positionMs: 3000, clientUpdatedAt: t }) },
          { itemId: "ghost", targetType: "episode", ...pbody(e) },
          {
            itemId: id,
            targetType: "episode",
            ...pbody(e, { durationMs: 0, clientUpdatedAt: t + 1 }),
          },
          { itemId: id, targetType: "episode", ...pbody(e, { clientUpdatedAt: t - 400 * DAY }) },
          { itemId: id, ...pbody(e) }, // an episode id sent as a book: not found
        ],
      },
      { cookie: c },
    );
    expect(sync.statusCode, sync.body).toBe(200);
    const r = SyncResponse.parse(sync.json()).progress;
    expect(r.map((x) => [x.targetType, x.applied, x.error?.code ?? null])).toEqual([
      ["episode", true, null],
      ["book", true, null],
      ["episode", false, "not_found"],
      ["episode", false, "invalid_duration"],
      ["episode", false, "timestamp_too_old"],
      ["book", false, "not_found"],
    ]);
    const rows = ProgressListResponse.parse(
      (await e.api.get("/api/progress", { cookie: c })).json(),
    ).progress;
    expect(rows.map((x) => x.targetType).sort()).toEqual(["book", "episode"]);
    expect(rows.find((x) => x.targetType === "episode")?.targetId).toBe(id);
    // a user without access sees none of it, even with a row of their own for that episode id
    e.opened.sqlite
      .prepare(
        "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (?, 'episode', ?, 1, 2, 0, ?, ?)",
      )
      .run(w.outsider.id, id, t, t);
    expect(
      ProgressListResponse.parse(
        (await e.api.get("/api/progress", { cookie: w.cookies.outsider })).json(),
      ).progress,
    ).toEqual([]);
  });

  it("Home: continueListening merges books and episodes by recency (never albums); newEpisodes honours follows, window and progress", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const book = e.seed({
      libraryId: w.books.id,
      sourceKey: "books/B/",
      title: "A Book",
      files: [{ key: "books/B/1.mp3", size: 10 }],
    });
    e.svc.libraries.setGrant({ libraryId: w.books.id, userId: w.listener.id, role: "listener" });
    const c = w.cookies.listener;
    const empty = HomeResponse.parse((await e.api.get("/api/home", { cookie: c })).json());
    expect(empty.newEpisodes).toEqual([]); // nothing followed yet
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: c });
    const eps = await s.list(s.a.id);
    const fresh = HomeResponse.parse((await e.api.get("/api/home", { cookie: c })).json());
    expect(fresh.newEpisodes.map((x) => x.title)).toEqual(["Episode 1", "Episode 2", "Episode 3"]); // 45 days old: out
    // progress: book first, then an episode
    await e.api.put(
      `/api/progress/books/${book.itemId}`,
      pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t }),
      { cookie: c },
    );
    await put(
      e,
      eps[0]?.id as string,
      pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t + 10 }),
      c,
    );
    await put(
      e,
      eps[1]?.id as string,
      pbody(e, { positionMs: 100_000, isFinished: true, clientUpdatedAt: e.clock.t }),
      c,
    );
    const home = HomeResponse.parse((await e.api.get("/api/home", { cookie: c })).json());
    expect(home.continueListening.map((x) => x.kind)).toEqual(["episode", "book"]);
    expect(home.continueListening.every((x) => x.kind !== ("album" as never))).toBe(true);
    // in progress and finished episodes leave "new episodes"
    expect(home.newEpisodes.map((x) => x.title)).toEqual(["Episode 3"]);
    expect(home.recentlyAdded).toEqual([expect.objectContaining({ title: "A Book" })]);
    // another user's progress does not leak
    const other = HomeResponse.parse(
      (await e.api.get("/api/home", { cookie: w.cookies.noDl })).json(),
    );
    expect(other.continueListening).toEqual([]);
    expect(other.newEpisodes).toEqual([]);
  });

  it("Home rows: podcast pins, new episodes and continue rows honour limits and scope", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const c = w.cookies.listener;
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: c });
    const eps = await s.list(s.a.id);
    await put(
      e,
      eps[0]?.id as string,
      pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t + 10 }),
      c,
    );
    const layout = {
      version: 1,
      rows: [
        { id: "n", kind: "new_episodes", limit: 1 },
        { id: "cp", kind: "continue_podcasts" },
        {
          id: "p",
          kind: "pinned",
          pins: [
            { type: "podcast", id: s.a.id },
            { type: "podcast", id: "missing" },
          ],
        },
      ],
    };
    expect((await e.api.put("/api/home/layout", { layout }, { cookie: c })).statusCode).toBe(200);
    const home = HomeResponse.parse((await e.api.get("/api/home", { cookie: c })).json());
    expect((home.rows ?? []).map((r) => [r.id, r.items.length])).toEqual([
      ["n", 1],
      ["cp", 1],
      ["p", 1],
    ]);
    expect((home.rows ?? [])[1]?.items[0]).toMatchObject({ type: "episode", id: eps[0]?.id });
    expect((home.rows ?? [])[2]?.items[0]).toMatchObject({ type: "podcast", id: s.a.id });
    // Not granted: nothing resolves, nothing leaks.
    await e.api.put("/api/home/layout", { layout }, { cookie: w.cookies.outsider });
    const out = HomeResponse.parse(
      (await e.api.get("/api/home", { cookie: w.cookies.outsider })).json(),
    );
    expect((out.rows ?? []).map((r) => r.items.length)).toEqual([0, 0, 0]);
  });

  it("Home hide: removes from both lists, undo restores, replay resurfaces in continue, scope and auth hold", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const c = w.cookies.listener;
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: c });
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: w.cookies.noDl });
    const eps = await s.list(s.a.id);
    const e1 = eps[0]?.id as string;
    const e2 = eps[1]?.id as string;
    const e3 = eps[2]?.id as string;
    const home = async (cookie = c) =>
      HomeResponse.parse((await e.api.get("/api/home", { cookie })).json());
    const titles = (xs: { title: string }[]) => xs.map((x) => x.title);
    const hide = (ids: string[], cookie = c) =>
      e.api.post("/api/home/hidden-episodes", { episodeIds: ids }, { cookie });
    const rows = () =>
      e.opened.sqlite.prepare("SELECT count(*) AS n FROM home_hidden_episodes").get() as {
        n: number;
      };

    // new episodes: hide, other user unaffected, undo restores
    expect((await hide([e1, e1])).statusCode).toBe(204);
    expect(titles((await home()).newEpisodes)).toEqual(["Episode 2", "Episode 3"]);
    expect(titles((await home(w.cookies.noDl)).newEpisodes)).toEqual([
      "Episode 1",
      "Episode 2",
      "Episode 3",
    ]);
    expect((await e.api.delete(`/api/home/hidden-episodes/${e1}`, { cookie: c })).statusCode).toBe(
      204,
    );
    expect((await e.api.delete(`/api/home/hidden-episodes/${e1}`, { cookie: c })).statusCode).toBe(
      204,
    ); // idempotent
    expect(titles((await home()).newEpisodes)).toEqual(["Episode 1", "Episode 2", "Episode 3"]);

    // continue listening: hide, then playing again brings it back
    // The phone's clock runs 30 s ahead: hiding still works (server times are compared).
    await put(e, e2, pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t + 30_000 }), c);
    expect((await home()).continueListening.map((x) => x.id)).toEqual([e2]);
    e.clock.t += 1000;
    await hide([e2]);
    expect((await home()).continueListening).toEqual([]);
    expect(titles((await home()).newEpisodes)).toEqual(["Episode 1", "Episode 3"]); // still hidden
    e.clock.t += 1000;
    await put(e, e2, pbody(e, { positionMs: 9000, clientUpdatedAt: e.clock.t + 35_000 }), c);
    expect((await home()).continueListening.map((x) => x.id)).toEqual([e2]);
    expect(titles((await home()).newEpisodes)).toEqual(["Episode 1", "Episode 3"]);

    // marking played drops it from both lists
    await put(e, e3, pbody(e, { positionMs: 5000, clientUpdatedAt: e.clock.t }), c);
    await put(
      e,
      e3,
      pbody(e, { positionMs: 100_000, isFinished: true, clientUpdatedAt: e.clock.t + 10 }),
      c,
    );
    await put(
      e,
      e1,
      pbody(e, { positionMs: 100_000, isFinished: true, clientUpdatedAt: e.clock.t }),
      c,
    );
    const h = await home();
    expect(h.continueListening.map((x) => x.id)).toEqual([e2]);
    expect(titles(h.newEpisodes)).toEqual([]);

    // scope: unknown and out-of-scope ids are ignored and create no row
    const before = rows().n;
    const book = e.seed({
      libraryId: w.books.id,
      sourceKey: "books/Z/",
      title: "Z",
      files: [{ key: "books/Z/1.mp3", size: 10 }],
    });
    expect((await hide(["nope", book.itemId])).statusCode).toBe(204);
    expect(rows().n).toBe(before);

    // validation and auth
    expect((await hide([])).statusCode).toBe(400);
    expect((await hide(Array.from({ length: 101 }, (_, i) => `x${i}`))).statusCode).toBe(400);
    expect((await e.api.post("/api/home/hidden-episodes", { episodeIds: [e1] })).statusCode).toBe(
      401,
    );
    expect((await e.api.delete(`/api/home/hidden-episodes/${e1}`)).statusCode).toBe(401);
  });

  it("bulk mark played/unplayed goes through POST /api/sync: Home reflects it, scope is per entry, 201 entries is a 400, users are separate", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const c = w.cookies.listener;
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: c });
    await e.api.put(`/api/podcasts/${s.a.id}/follow`, {}, { cookie: w.cookies.noDl });
    const eps = (await s.list(s.a.id)).map((x) => x.id);
    const home = async (cookie = c) =>
      HomeResponse.parse((await e.api.get("/api/home", { cookie })).json());
    const entry = (id: string, played: boolean, at: number) => ({
      itemId: id,
      targetType: "episode",
      ...pbody(e, {
        positionMs: played ? 100_000 : 0,
        isFinished: played,
        clientUpdatedAt: at,
      }),
    });
    const t = e.clock.t;
    const res = await e.api.post(
      "/api/sync",
      {
        progress: [
          entry(eps[0] as string, true, t),
          entry(eps[1] as string, true, t),
          entry("ghost", true, t),
        ],
      },
      { cookie: c },
    );
    expect(res.statusCode).toBe(200);
    expect(
      SyncResponse.parse(res.json()).progress.map((x) => [x.applied, x.error?.code ?? null]),
    ).toEqual([
      [true, null],
      [true, null],
      [false, "not_found"],
    ]);
    expect((await home()).newEpisodes.map((x) => x.id)).toEqual([eps[2]]);
    expect((await home(w.cookies.noDl)).newEpisodes).toHaveLength(3); // user B unaffected
    // unplayed brings them back to New episodes
    await e.api.post(
      "/api/sync",
      {
        progress: [entry(eps[0] as string, false, t + 10), entry(eps[1] as string, false, t + 10)],
      },
      { cookie: c },
    );
    expect((await home()).newEpisodes).toHaveLength(3);
    const tooMany = Array.from({ length: 201 }, () => entry(eps[0] as string, true, t + 20));
    expect((await e.api.post("/api/sync", { progress: tooMany }, { cookie: c })).statusCode).toBe(
      400,
    );
  });

  it("removing a show keeps progress and answers 204 for a missing id", async () => {
    const e = mk();
    const w = await e.world();
    const s = await shows(e, w);
    const id = (await s.list(s.a.id))[0]?.id as string;
    await put(e, id, pbody(e), w.cookies.listener);
    const res = await e.api.delete(`/api/podcasts/${s.a.id}`, { cookie: w.cookies.libAdmin });
    expect(res.statusCode).toBe(204);
    expect(res.headers["x-sb-preserved-kept"]).toBe("0");
    expect(
      (await e.api.get(`/api/podcasts/${s.a.id}`, { cookie: w.cookies.libAdmin })).statusCode,
    ).toBe(404);
    expect(
      e.opened.sqlite
        .prepare("SELECT count(*) n FROM episodes WHERE podcast_item_id = ?")
        .get(s.a.id),
    ).toEqual({ n: 0 });
    expect(
      e.opened.sqlite
        .prepare("SELECT count(*) n FROM podcast_follows WHERE podcast_item_id = ?")
        .get(s.a.id),
    ).toEqual({ n: 0 });
    expect(
      e.opened.sqlite
        .prepare("SELECT count(*) n FROM podcast_search WHERE entity_id = ?")
        .get(s.a.id),
    ).toEqual({ n: 0 });
    expect(
      e.opened.sqlite.prepare("SELECT count(*) n FROM progress WHERE target_id = ?").get(id),
    ).toEqual({ n: 1 });
    expect(
      (await e.api.delete(`/api/podcasts/${s.a.id}`, { cookie: w.cookies.libAdmin })).statusCode,
    ).toBe(204);
    expect(
      (await e.api.delete("/api/podcasts/never-existed", { cookie: w.cookies.libAdmin }))
        .statusCode,
    ).toBe(204);
  });
});

describe("every podcast route is no-store (the cover stays the one exception)", () => {
  it("sets Cache-Control: no-store on API responses", async () => {
    const e = mk();
    const w = await e.world();
    const f = feedRoute(e, () => [ep(e, 1)]);
    const d = PodcastDetail.parse((await addShow(e, w, f.url)).json());
    await e.pods.idle();
    const id = (
      await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.listener })
    ).json().episodes[0].id;
    for (const url of [
      "/api/podcasts",
      `/api/podcasts/${d.id}`,
      `/api/podcasts/${d.id}/episodes`,
      "/api/episodes",
      `/api/episodes/${id}`,
      `/api/episodes/${id}/stream`,
      "/api/podcasts/search?q=episode",
      "/api/home",
      "/api/progress",
      "/api/libraries",
    ]) {
      const r = await e.api.get(url, { cookie: w.cookies.listener });
      expect(r.headers["cache-control"], url).toBe("no-store");
    }
    const missing = await e.api.get("/api/episodes/nope", { cookie: w.cookies.listener });
    expect(missing.headers["cache-control"]).toBe("no-store");
    const routes = e.app?.routeTable;
    void routes;
  });
});
