import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EpisodeSegmentsResponse,
  PodcastDetail,
  ReportedSegmentsResponse,
  SegmentFlagResponse,
  SkipPrefsResponse,
} from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSecrets, integrationAad } from "../../src/auth/crypto.js";
import { loadConfig } from "../../src/config.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createSafeFetch } from "../../src/podcasts/safe-fetch.js";
import {
  durationsAgree,
  errorBackoffMs,
  mapSegments,
  noneTtlMs,
  parseRetryAfter,
  resolveAction,
  type SbSegment,
  sha256Hex,
} from "../../src/skip/logic.js";
import {
  createSponsorBlock,
  type SkipCandidate,
  type SkipSource,
} from "../../src/skip/sponsorblock.js";
import {
  feedXml,
  makeFakeNet,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
const VIDEO = "dQw4w9WgXcQ";
let pub: Publisher;
let fx: PodcastFixtures;
let fxDir = "";
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-skip-"));
  fx = makePodcastFixtures(fxDir);
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/v.mp4", fx.mp4Aac, { type: "video/mp4" });
});
afterAll(async () => {
  await pub.close();
  rmSync(fxDir, { recursive: true, force: true });
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});
const mk = (settings: Record<string, string> = {}) => {
  const e = makePodcastEnv({ settings });
  envs.push(e);
  return e;
};
type World = Awaited<ReturnType<PodcastEnv["world"]>>;
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];

/** A preserved episode (real file row) to hang segments on. */
async function preserved(e: PodcastEnv, w: World, url = "/a.mp3") {
  const path = `/skip-${++seq}.xml`;
  pub.feed(path, () =>
    feedXml({
      title: "Skip Show",
      items: [
        {
          guid: "g1",
          title: "Ep 1",
          pubDate: e.clock.t - DAY,
          url: pub.url(url),
          duration: "0:03",
          ...(url.endsWith(".mp4") ? { type: "video/mp4" } : {}),
        },
      ],
    }),
  );
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url(path), storageMode: "preserve", backfill: 1 },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const show = PodcastDetail.parse(res.json());
  await e.pods.preserve.runWorker();
  const ep = sql1<{ id: string; file_id: string }>(
    e,
    "SELECT id, file_id FROM episodes WHERE podcast_item_id = ?",
    show.id,
  );
  expect(ep.file_id).toBeTruthy();
  return { showId: show.id, episodeId: ep.id, fileId: ep.file_id };
}

let segSeq = 0;
function seg(
  e: PodcastEnv,
  fileId: string,
  o: Partial<{
    start: number;
    end: number;
    category: string;
    source: string;
    confidence: number;
    status: string;
    upstream: string | null;
  }> = {},
): string {
  const id = `seg-${++segSeq}`;
  e.opened.sqlite
    .prepare(
      "INSERT INTO media_segments (id, file_id, start_ms, end_ms, category, source, confidence, upstream_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      id,
      fileId,
      o.start ?? 500,
      o.end ?? 1500,
      o.category ?? "sponsor",
      o.source ?? "sponsorblock",
      o.confidence ?? 0.9,
      o.upstream === undefined ? `u-${id}` : o.upstream,
      o.status ?? "active",
      e.clock.t,
      e.clock.t,
    );
  return id;
}

const getSegments = async (e: PodcastEnv, episodeId: string, cookie: string) =>
  e.api.get(`/api/episodes/${episodeId}/segments`, { cookie });

// --- pure rules ------------------------------------------------------------------------------

const sbSeg = (o: Partial<SbSegment> & { id: string }): SbSegment => ({
  category: "sponsor",
  start: 10,
  end: 40,
  votes: 3,
  locked: false,
  videoDuration: 0,
  ...o,
});

describe("segment mapping (5.3)", () => {
  it("maps confidence: locked 1.0, else 0.6 + 0.05 * votes clamped to 0.5..0.95", () => {
    const m = mapSegments(
      [
        sbSeg({ id: "a", locked: true, votes: 0 }),
        sbSeg({ id: "b", start: 100, end: 130, votes: 2 }),
        sbSeg({ id: "c", start: 200, end: 230, votes: 100 }),
        sbSeg({ id: "d", start: 300, end: 330, votes: 0 }),
      ],
      1_000_000,
      0,
    ).segments;
    expect(m.map((x) => x.confidence)).toEqual([1, 0.7, 0.95, 0.6]);
  });

  it("drops votes below the minimum, ranges under 1 s, and clamps to the file", () => {
    const m = mapSegments(
      [
        sbSeg({ id: "neg", votes: -1 }),
        sbSeg({ id: "tiny", start: 50, end: 50.5 }),
        sbSeg({ id: "edge", start: 90, end: 500 }),
      ],
      100_000,
      0,
    ).segments;
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ upstreamId: "edge", startMs: 90_000, endMs: 100_000 });
    expect(mapSegments([sbSeg({ id: "x", votes: 1 })], 100_000, 2).segments).toEqual([]);
  });

  it("merges same-category overlaps and gaps under 1 s, never across categories", () => {
    const m = mapSegments(
      [
        sbSeg({ id: "a", start: 10, end: 20, votes: 5 }),
        sbSeg({ id: "b", start: 20.5, end: 30, votes: 1 }),
        sbSeg({ id: "c", start: 32, end: 40 }),
        sbSeg({ id: "d", category: "selfpromo", start: 15, end: 25 }),
      ],
      100_000,
      0,
    ).segments;
    expect(m.map((x) => [x.category, x.startMs, x.endMs])).toEqual([
      ["sponsor", 10_000, 30_000],
      ["selfpromo", 15_000, 25_000],
      ["sponsor", 32_000, 40_000],
    ]);
    // the merged range keeps the first id and the weaker confidence
    expect(m.find((x) => x.startMs === 10_000)).toMatchObject({
      upstreamId: "a",
      confidence: 0.65,
    });
  });

  it("timeline guard: max(2 s, 0.5 %) tolerance; a wrong-length copy gets nothing", () => {
    expect(durationsAgree(3_600_000 + 2000, 3_600_000)).toBe(true); // 0.5 % of 1 h is 18 s
    expect(durationsAgree(3_600_000 + 18_001, 3_600_000)).toBe(false);
    expect(durationsAgree(3_600_000 + 18_000, 3_600_000)).toBe(true);
    expect(durationsAgree(60_000, 62_000)).toBe(true);
    expect(durationsAgree(60_000, 62_001)).toBe(false);
    const r = mapSegments([sbSeg({ id: "a", videoDuration: 3000 })], 600_000, 0);
    expect(r).toEqual({ segments: [], mismatch: true });
    // a submission with no duration cannot be checked and is kept
    expect(mapSegments([sbSeg({ id: "a", videoDuration: 0 })], 600_000, 0).segments).toHaveLength(
      1,
    );
  });
});

describe("cache timing (5.4)", () => {
  it("none: 24 h for a video under 7 days old, 7 days otherwise", () => {
    const now = 100 * DAY;
    expect(noneTtlMs(now, now - 2 * DAY)).toBe(DAY);
    expect(noneTtlMs(now, now - 30 * DAY)).toBe(7 * DAY);
    expect(noneTtlMs(now, null)).toBe(7 * DAY);
  });
  it("error: exponential 15 min to 6 h, Retry-After can only lengthen it", () => {
    const m = 60_000;
    expect([1, 2, 3, 4, 5, 6, 9].map((n) => errorBackoffMs(n, null) / m)).toEqual([
      15, 30, 60, 120, 240, 360, 360,
    ]);
    expect(errorBackoffMs(1, 3_600_000)).toBe(3_600_000);
    expect(errorBackoffMs(3, 60_000)).toBe(60 * m);
    expect(parseRetryAfter("120", 0)).toBe(120_000);
    expect(parseRetryAfter("Thu, 01 Jan 1970 00:10:00 GMT", 0)).toBe(600_000);
    expect(parseRetryAfter("nonsense", 0)).toBeNull();
    expect(parseRetryAfter(undefined, 0)).toBeNull();
  });
});

describe("mode resolution (6)", () => {
  const r = (
    cat: "sponsor" | "selfpromo" | "intro" | "outro",
    source: "sponsorblock" | "ai",
    conf: number,
    show?: object,
    member?: object,
  ) => resolveAction(cat, source, conf, show, member, 0.85);
  it("built-ins, then the member default, then the show override, per category", () => {
    expect(r("sponsor", "sponsorblock", 1)).toBe("button");
    expect(r("selfpromo", "sponsorblock", 1)).toBe("button");
    expect(r("intro", "sponsorblock", 1)).toBe("off");
    expect(r("outro", "sponsorblock", 1)).toBe("off");
    expect(r("sponsor", "sponsorblock", 1, undefined, { sponsor: "auto" })).toBe("auto");
    expect(r("sponsor", "sponsorblock", 1, { sponsor: "off" }, { sponsor: "auto" })).toBe("off");
    expect(r("intro", "sponsorblock", 1, { sponsor: "auto" }, { intro: "button" })).toBe("button");
  });
  it("AI below the auto-skip confidence downgrades auto to button; SponsorBlock never does", () => {
    expect(r("sponsor", "ai", 0.84, undefined, { sponsor: "auto" })).toBe("button");
    expect(r("sponsor", "ai", 0.85, undefined, { sponsor: "auto" })).toBe("auto");
    expect(r("sponsor", "sponsorblock", 0.5, undefined, { sponsor: "auto" })).toBe("auto");
    expect(r("sponsor", "ai", 0.1, undefined, { sponsor: "off" })).toBe("off");
  });
});

// --- SponsorBlock client against a fake service -----------------------------------------------

function sponsorWorld() {
  const e = mk();
  const net = makeFakeNet();
  const requests: { path: string; headers: Record<string, string> }[] = [];
  let reply: (path: string) => {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
  } = () => ({ status: 404 });
  net.site("sponsor.example.test", "93.184.216.34", (path, req) => {
    requests.push({ path, headers: req.headers });
    const r = reply(path);
    return {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...r.headers },
      body: r.body === undefined ? "" : JSON.stringify(r.body),
    };
  });
  const metricsOf = async (outcome: string) => {
    const m = await e.metrics.registry.metrics();
    const hit = new RegExp(`sb_sponsorblock_lookups_total\\{outcome="${outcome}"\\} (\\d+)`).exec(
      m,
    );
    return hit ? Number(hit[1]) : 0;
  };
  const make = (over: Record<string, string> = {}) => {
    const cfg = loadConfig({
      SB_PUBLIC_URL: "https://sb.example.test",
      SB_SECRET_KEY: "x".repeat(40),
      SB_S3_ENDPOINT: "http://127.0.0.1:9000",
      SB_S3_BUCKET: "b",
      SB_S3_ACCESS_KEY_ID: "k",
      SB_S3_SECRET_ACCESS_KEY: "s",
      SB_DATA_DIR: e.dataDir,
      SB_SPONSORBLOCK_URL: "https://sponsor.example.test",
      SB_PODCAST_ALLOW_HOSTS: "",
      ...over,
    }).skip;
    return createSponsorBlock({
      db: e.opened.db,
      fetch: createSafeFetch({
        userAgent: "SoundBucket/test",
        resolver: net.resolver,
        transport: net.transport,
        httpsOnly: true,
      }),
      cfg,
      logger: createSilentLogger(),
      metrics: e.metrics,
      now: () => e.clock.t,
      sleep: async () => undefined,
    });
  };
  return {
    e,
    net,
    requests,
    setReply: (f: typeof reply) => {
      reply = f;
    },
    metricsOf,
    make,
  };
}

const entry = (videoId: string, segments: object[]) => ({
  videoID: videoId,
  hash: sha256Hex(videoId),
  segments,
});
const sbJson = (
  uuid: string,
  start: number,
  end: number,
  o: Partial<{ category: string; votes: number; locked: number; videoDuration: number }> = {},
) => ({
  UUID: uuid,
  actionType: "skip",
  category: o.category ?? "sponsor",
  segment: [start, end],
  votes: o.votes ?? 4,
  locked: o.locked ?? 0,
  videoDuration: o.videoDuration ?? 0,
});

describe("SponsorBlock lookup", () => {
  it("sends only the hash prefix, keeps only the entry whose full hash is ours, and stores segments", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    const other = "AAAAAAAAAAA";
    w.setReply(() => ({
      body: [
        // a different video that shares the prefix (same prefix claimed, different full hash)
        { videoID: other, hash: sha256Hex(other), segments: [sbJson("other-1", 1, 2.5)] },
        entry(VIDEO, [
          sbJson("u1", 0.5, 2, { votes: 4 }),
          sbJson("u2", 1.7, 2.9, { category: "intro" }),
        ]),
      ],
    }));
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    const r = await sb.syncFile(c);
    expect(r.outcome).toBe("found");
    expect(w.requests).toHaveLength(1);
    const path = w.requests[0]?.path ?? "";
    expect(path).toContain(`/api/skipSegments/${sha256Hex(VIDEO).slice(0, 4)}?`);
    expect(path).not.toContain(VIDEO);
    expect(path).not.toContain(sha256Hex(VIDEO).slice(0, 5));
    expect(decodeURIComponent(path)).toContain(
      'categories=["sponsor","selfpromo","intro","outro"]',
    );
    expect(decodeURIComponent(path)).toContain('actionTypes=["skip"]');
    expect(w.requests[0]?.headers["user-agent"]).toBe("SoundBucket/test");
    const rows = sqlAll<{
      upstream_id: string;
      confidence: number;
      source: string;
      status: string;
    }>(w.e, "SELECT upstream_id, confidence, source, status FROM media_segments ORDER BY start_ms");
    expect(rows.map((x) => x.upstream_id)).toEqual(["u1", "u2"]);
    expect(rows.every((x) => x.source === "sponsorblock" && x.status === "active")).toBe(true);
    expect(rows[0]?.confidence).toBeCloseTo(0.8);
    // the cache holds this video's own entry only
    const cache = sql1<{ status: string; body: string }>(w.e, "SELECT * FROM sponsorblock_cache");
    expect(cache.status).toBe("found");
    expect(cache.body).not.toContain("other-1");
    expect(await w.metricsOf("found")).toBe(1);
  });

  it("serves a repeat lookup from the cache with no request; a different file copy reuses it", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    w.setReply(() => ({ body: [entry(VIDEO, [sbJson("u1", 0.5, 2)])] }));
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    await sb.syncFile(c);
    expect((await sb.syncFile(c)).outcome).toBe("cached");
    expect(w.requests).toHaveLength(1);
    // the file is replaced by a re-preserve (new id): segments die with it and are rebuilt from cache
    w.e.opened.sqlite.prepare("UPDATE episodes SET file_id = NULL").run();
    w.e.opened.sqlite.prepare("DELETE FROM files WHERE id = ?").run(p.fileId);
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM media_segments").n).toBe(0);
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM file_hashes").n).toBe(0);
    w.e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued', preserve_attempts = 0")
      .run();
    w.e.store.objects.clear();
    await w.e.pods.preserve.runWorker();
    const fresh = sql1<{ file_id: string }>(w.e, "SELECT file_id FROM episodes").file_id;
    expect(fresh).not.toBe(p.fileId);
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM media_segments").n).toBe(0);
    await sb.syncFile({ ...c, fileId: fresh });
    expect(w.requests).toHaveLength(1); // no new request
    expect(sql1<{ file_id: string }>(w.e, "SELECT file_id FROM media_segments").file_id).toBe(
      fresh,
    );
  });

  it("timeline guard: a wrong-length copy stores nothing and counts a mismatch", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    w.setReply(() => ({ body: [entry(VIDEO, [sbJson("u1", 0.5, 2, { videoDuration: 600 })])] }));
    const r = await sb.syncFile({
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    });
    expect(r.outcome).toBe("mismatch");
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM media_segments").n).toBe(0);
    expect(await w.metricsOf("mismatch")).toBe(1);
  });

  it("none is cached 24 h for a young video and 7 days for an old one", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    w.setReply(() => ({ status: 404 }));
    const t = w.e.clock.t;
    await sb.syncFile({ videoId: VIDEO, fileId: p.fileId, durationMs: 3000, uploadedAt: t - DAY });
    expect(
      sql1<{ e: number; s: string }>(w.e, "SELECT expires_at e, status s FROM sponsorblock_cache"),
    ).toEqual({
      e: t + DAY,
      s: "none",
    });
    w.e.opened.sqlite.prepare("DELETE FROM sponsorblock_cache").run();
    await sb.syncFile({
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: t - 30 * DAY,
    });
    expect(sql1<{ e: number }>(w.e, "SELECT expires_at e FROM sponsorblock_cache").e).toBe(
      t + 7 * DAY,
    );
    expect(await w.metricsOf("none")).toBe(2);
  });

  it("an error backs off exponentially, honours Retry-After, and keeps existing segments", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    w.setReply(() => ({ body: [entry(VIDEO, [sbJson("u1", 0.5, 2)])] }));
    await sb.syncFile(c);
    w.e.opened.sqlite.prepare("UPDATE sponsorblock_cache SET expires_at = 0").run();
    const t = w.e.clock.t;
    w.setReply(() => ({ status: 429, headers: { "retry-after": "7200" } }));
    expect((await sb.syncFile(c)).outcome).toBe("error");
    expect(
      sql1<{ e: number; s: string }>(w.e, "SELECT expires_at e, status s FROM sponsorblock_cache"),
    ).toEqual({
      e: t + 2 * 3_600_000,
      s: "error",
    });
    expect(w.requests).toHaveLength(2);
    expect((await sb.syncFile(c)).outcome).toBe("backoff"); // inside the window: no request
    expect(w.requests).toHaveLength(2);
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM media_segments").n).toBe(1);
    // second failure doubles the base backoff (attempts is kept in the cache row)
    w.e.clock.t = t + 3 * 3_600_000;
    w.setReply(() => ({ status: 503 }));
    await sb.syncFile(c);
    expect(sql1<{ e: number }>(w.e, "SELECT expires_at e FROM sponsorblock_cache").e).toBe(
      w.e.clock.t + 30 * 60_000,
    );
    expect(await w.metricsOf("error")).toBe(2);
  });

  it("a refresh replaces in place, removes what upstream dropped, and never resurrects an admin delete", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    w.setReply(() => ({
      body: [
        entry(VIDEO, [
          sbJson("keep", 0.2, 1.5),
          sbJson("gone", 1.6, 2.8, { category: "selfpromo" }),
          sbJson("del", 1.5, 2.9, { category: "outro" }),
        ]),
      ],
    }));
    await sb.syncFile(c);
    const idOf = (u: string) =>
      sql1<{ id: string }>(w.e, "SELECT id FROM media_segments WHERE upstream_id = ?", u).id;
    const keepId = idOf("keep");
    expect(w.e.pods.skip.remove(idOf("del"))).toBe(true);
    w.e.opened.sqlite.prepare("UPDATE sponsorblock_cache SET expires_at = 0").run();
    w.setReply(() => ({
      body: [
        entry(VIDEO, [
          sbJson("keep", 0.3, 1.6, { votes: 9 }),
          sbJson("del", 1.5, 2.9, { category: "outro" }),
        ]),
      ],
    }));
    await sb.syncFile(c);
    const rows = sqlAll<{ id: string; upstream_id: string; start_ms: number; status: string }>(
      w.e,
      "SELECT id, upstream_id, start_ms, status FROM media_segments ORDER BY upstream_id",
    );
    expect(rows.map((r) => [r.upstream_id, r.status])).toEqual([
      ["del", "deleted"],
      ["keep", "active"],
    ]);
    expect(rows.find((r) => r.upstream_id === "keep")).toMatchObject({ id: keepId, start_ms: 300 });
  });

  it("makes no request when disabled, with no source, or for an episode without a video row", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    w.setReply(() => ({ body: [entry(VIDEO, [sbJson("u1", 0.5, 2)])] }));
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    const off = w.make({ SB_SPONSORBLOCK_ENABLED: "false" });
    expect((await off.syncFile(c)).outcome).toBe("off");
    off.setSource({ due: () => [c], checked: () => undefined, videoOfEpisode: () => null });
    expect(await off.runPass()).toEqual({ checked: 0 });
    // enabled, but nothing supplies a video (every RSS episode today)
    const on = w.make();
    expect(await on.runPass()).toEqual({ checked: 0 });
    on.setSource({ due: () => [], checked: () => undefined, videoOfEpisode: () => null });
    expect(await on.runPass()).toEqual({ checked: 0 });
    expect(on.refreshEpisode(p.episodeId)).toBe(false);
    // the shipped wiring has no source either
    expect(await w.e.pods.sponsorblock.runPass()).toEqual({ checked: 0 });
    expect(w.requests).toHaveLength(0);
    expect(w.net.connected).toHaveLength(0);
    // a malformed video id is refused before any request
    expect((await on.syncFile({ ...c, videoId: "../etc/passwd" })).outcome).toBe("off");
    expect(w.requests).toHaveLength(0);
  });

  it("runPass checks the due videos, records when each is next due, and the admin refresh clears the cache", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    w.setReply(() => ({ body: [entry(VIDEO, [sbJson("u1", 0.5, 2)])] }));
    const c: SkipCandidate = {
      videoId: VIDEO,
      fileId: p.fileId,
      durationMs: 3000,
      uploadedAt: null,
    };
    const checked: [string, number][] = [];
    const src: SkipSource = {
      due: () => [c],
      checked: (x, at) => void checked.push([x.videoId, at]),
      videoOfEpisode: (id) => (id === p.episodeId ? { videoId: VIDEO, fileId: p.fileId } : null),
    };
    sb.setSource(src);
    expect(await sb.runPass()).toEqual({ checked: 1 });
    expect(checked).toEqual([[VIDEO, w.e.clock.t + 7 * DAY]]);
    expect(sb.refreshEpisode(p.episodeId)).toBe(true);
    expect(sql1<{ n: number }>(w.e, "SELECT count(*) n FROM sponsorblock_cache").n).toBe(0);
  });

  it("stops a pass after three failures in a row", async () => {
    const w = sponsorWorld();
    const world = await w.e.world();
    const p = await preserved(w.e, world);
    const sb = w.make();
    w.setReply(() => ({ status: 500 }));
    const vids = ["AAAAAAAAAA1", "AAAAAAAAAA2", "AAAAAAAAAA3", "AAAAAAAAAA4", "AAAAAAAAAA5"];
    sb.setSource({
      due: () =>
        vids.map((v) => ({ videoId: v, fileId: p.fileId, durationMs: 3000, uploadedAt: null })),
      checked: () => undefined,
      videoOfEpisode: () => null,
    });
    await sb.runPass();
    expect(w.requests).toHaveLength(3);
  });
});

describe("SponsorBlock configuration and wiring", () => {
  const base = {
    SB_PUBLIC_URL: "https://sb.example.test",
    SB_SECRET_KEY: "x".repeat(40),
    SB_S3_ENDPOINT: "http://127.0.0.1:9000",
    SB_S3_BUCKET: "b",
    SB_S3_ACCESS_KEY_ID: "k",
    SB_S3_SECRET_ACCESS_KEY: "s",
    SB_DATA_DIR: "/tmp/x",
  };
  it("has the spec defaults", () => {
    expect(loadConfig(base).skip).toEqual({
      sponsorblockEnabled: true,
      sponsorblockUrl: "https://sponsor.ajay.app",
      sponsorblockPrefixLen: 4,
      sponsorblockRps: 1,
      sponsorblockMinVotes: 0,
      reportThreshold: 3,
      aiAutoSkipMinConfidence: 0.85,
    });
  });
  it("refuses an http URL and an out-of-range prefix length", () => {
    expect(() =>
      loadConfig({ ...base, SB_SPONSORBLOCK_URL: "http://sponsor.example.test" }),
    ).toThrow(/https/);
    expect(() => loadConfig({ ...base, SB_SPONSORBLOCK_PREFIX_LEN: "3" })).toThrow();
    expect(() => loadConfig({ ...base, SB_SPONSORBLOCK_PREFIX_LEN: "9" })).toThrow();
    expect(() => loadConfig({ ...base, SB_AI_AUTO_SKIP_MIN_CONFIDENCE: "2" })).toThrow();
    expect(
      loadConfig({ ...base, SB_SPONSORBLOCK_URL: "https://sb-mirror.example.test/" }).skip
        .sponsorblockUrl,
    ).toBe("https://sb-mirror.example.test");
  });
  it("sends http mirrors nowhere: the https-only fetch refuses plain http", async () => {
    const net = makeFakeNet();
    net.site("sponsor.example.test", "93.184.216.34", () => ({ status: 200, body: "[]" }));
    const f = createSafeFetch({
      userAgent: "t",
      resolver: net.resolver,
      transport: net.transport,
      httpsOnly: true,
    });
    await expect(
      f({ url: "http://sponsor.example.test/x", purpose: "sponsorblock" }),
    ).rejects.toMatchObject({
      code: "blocked_url",
    });
    expect(net.connected).toHaveLength(0);
  });
  it("the server's SponsorBlock client talks to the configured host only, redirects included", async () => {
    const net = makeFakeNet();
    const elsewhere: string[] = [];
    net.site("sponsor.example.test", "93.184.216.34", () => ({
      status: 302,
      headers: { location: "https://elsewhere.example.test/api/skipSegments/abcd" },
    }));
    net.site("elsewhere.example.test", "93.184.216.35", (path) => {
      elsewhere.push(path);
      return { status: 200, body: "[]" };
    });
    const e = makePodcastEnv({
      settings: { SB_SPONSORBLOCK_URL: "https://sponsor.example.test" },
      resolver: net.resolver,
      transport: net.transport,
    });
    envs.push(e);
    const r = await e.pods.sponsorblock.syncFile({
      videoId: "dQw4w9WgXcQ",
      fileId: "no-such-file",
      durationMs: 60_000,
      uploadedAt: null,
    });
    expect(r.outcome).toBe("error");
    expect(net.connected.length).toBeGreaterThan(0);
    expect(elsewhere).toEqual([]);
  });
  it("nothing in src/skip reaches the network except through safeFetch", () => {
    for (const f of ["logic.ts", "service.ts", "sponsorblock.ts"]) {
      const src = readFileSync(join(__dirname, "../../src/skip", f), "utf8");
      expect(src, f).not.toMatch(
        /(^|[^.\w])fetch\(|globalThis\.fetch|node:https?|node:net|undici|XMLHttpRequest/,
      );
    }
  });
  it("seals integration secrets with the credential key, bound to the row and field", () => {
    const s = createSecrets("k".repeat(40));
    const sealed = s.sealCredential("cookie-jar", integrationAad("int1", "cookies"));
    expect(s.openCredential(sealed, integrationAad("int1", "cookies"))).toBe("cookie-jar");
    expect(() => s.openCredential(sealed, integrationAad("int2", "cookies"))).toThrow();
    expect(() => s.openCredential(sealed, integrationAad("int1", "secret"))).toThrow();
    expect(sealed).not.toContain("cookie-jar");
  });
});

// --- preserve records the file hash --------------------------------------------------------------

describe("file_hashes", () => {
  it("preserve records the SHA-256 of the stored bytes, and the row follows the file", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const row = sql1<{ sha256: string; created_at: number }>(
      e,
      "SELECT sha256, created_at FROM file_hashes WHERE file_id = ?",
      p.fileId,
    );
    expect(row.sha256).toBe(createHash("sha256").update(fx.mp3).digest("hex"));
    expect(row.created_at).toBe(e.clock.t);
    e.opened.sqlite.prepare("UPDATE episodes SET file_id = NULL").run();
    e.opened.sqlite.prepare("DELETE FROM files WHERE id = ?").run(p.fileId);
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM file_hashes").n).toBe(0);
  });

  it("hashes the extracted audio, not the downloaded video", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w, "/v.mp4");
    const key = sql1<{ key: string }>(e, "SELECT key FROM files WHERE id = ?", p.fileId).key;
    const stored = e.store.objects.get(key)?.body as Buffer;
    expect(sql1<{ sha256: string }>(e, "SELECT sha256 FROM file_hashes").sha256).toBe(
      createHash("sha256").update(stored).digest("hex"),
    );
    expect(stored.equals(fx.mp4Aac)).toBe(false);
  });
});

// --- the playback API ------------------------------------------------------------------------

describe("GET /api/episodes/:id/segments", () => {
  it("is empty for an episode with no preserved copy (ranges only fit a copy we hold)", async () => {
    const e = mk();
    const w = await e.world();
    const path = `/skip-stream-${++seq}.xml`;
    pub.feed(path, () =>
      feedXml({
        items: [
          { guid: "s1", title: "Streamed", pubDate: e.clock.t - DAY, url: pub.url("/a.mp3") },
        ],
      }),
    );
    await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url(path) },
      { cookie: w.cookies.libAdmin },
    );
    const id = sql1<{ id: string }>(e, "SELECT id FROM episodes").id;
    const res = await getSegments(e, id, w.cookies.listener);
    expect(res.statusCode).toBe(200);
    expect(EpisodeSegmentsResponse.parse(res.json())).toEqual({
      fileId: null,
      durationMs: null,
      segments: [],
    });
  });

  it("requires a session and visibility of the episode", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId);
    expect((await e.api.get(`/api/episodes/${p.episodeId}/segments`)).statusCode).toBe(401);
    expect((await getSegments(e, p.episodeId, w.cookies.outsider)).statusCode).toBe(404);
    expect((await getSegments(e, "nope", w.cookies.listener)).statusCode).toBe(404);
  });

  it("applies the built-in modes, sorts by start, and omits segments that resolve to off", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId, { start: 2000, end: 2800, category: "selfpromo" });
    seg(e, p.fileId, { start: 500, end: 1500, category: "sponsor" });
    seg(e, p.fileId, { start: 100, end: 400, category: "intro" });
    const res = await getSegments(e, p.episodeId, w.cookies.listener);
    const body = EpisodeSegmentsResponse.parse(res.json());
    expect(body.fileId).toBe(p.fileId);
    expect(body.durationMs).toBeGreaterThan(2500);
    expect(body.segments.map((s) => [s.category, s.action, s.startMs])).toEqual([
      ["sponsor", "button", 500],
      ["selfpromo", "button", 2000],
    ]);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("honours the member default, a per-show override and the AI downgrade, per member", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId, { start: 500, end: 1500, category: "sponsor" });
    seg(e, p.fileId, {
      start: 1600,
      end: 2000,
      category: "sponsor",
      source: "ai",
      confidence: 0.7,
    });
    seg(e, p.fileId, {
      start: 2100,
      end: 2500,
      category: "sponsor",
      source: "ai",
      confidence: 0.95,
    });
    seg(e, p.fileId, { start: 100, end: 400, category: "intro" });
    const as = async (cookie: string) =>
      EpisodeSegmentsResponse.parse(
        (await getSegments(e, p.episodeId, cookie)).json(),
      ).segments.map((s) => `${s.category}:${s.action}:${s.startMs}`);
    const put = (url: string, body: unknown, cookie: string) => e.api.put(url, body, { cookie });
    expect(
      (
        await put(
          "/api/skip-prefs/default",
          { sponsor: "auto", intro: "button" },
          w.cookies.listener,
        )
      ).statusCode,
    ).toBe(200);
    expect(await as(w.cookies.listener)).toEqual([
      "intro:button:100",
      "sponsor:auto:500",
      "sponsor:button:1600", // AI at 0.7 never auto-skips
      "sponsor:auto:2100",
    ]);
    // another member is unaffected
    expect(await as(w.cookies.noDl)).toEqual([
      "sponsor:button:500",
      "sponsor:button:1600",
      "sponsor:button:2100",
    ]);
    // a show override beats the default, category by category
    await put(`/api/skip-prefs/shows/${p.showId}`, { sponsor: "off" }, w.cookies.listener);
    expect(await as(w.cookies.listener)).toEqual(["intro:button:100"]);
    expect(
      (await e.api.delete(`/api/skip-prefs/shows/${p.showId}`, { cookie: w.cookies.listener }))
        .statusCode,
    ).toBe(200);
    expect((await as(w.cookies.listener)).length).toBe(4);
  });

  it("revalidates with an ETag that follows the member's own view", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId);
    const first = await getSegments(e, p.episodeId, w.cookies.listener);
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    const again = await e.api.get(`/api/episodes/${p.episodeId}/segments`, {
      cookie: w.cookies.listener,
      headers: { "if-none-match": etag },
    });
    expect(again.statusCode).toBe(304);
    await e.api.put("/api/skip-prefs/default", { sponsor: "auto" }, { cookie: w.cookies.listener });
    const changed = await e.api.get(`/api/episodes/${p.episodeId}/segments`, {
      cookie: w.cookies.listener,
      headers: { "if-none-match": etag },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    // another member's modes do not collide
    expect((await getSegments(e, p.episodeId, w.cookies.noDl)).headers.etag).toBe(etag);
  });

  it("never returns a segment of a replaced file under the new file id", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId);
    e.store.objects.clear();
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued', preserve_attempts = 0")
      .run();
    await e.pods.preserve.runWorker();
    const body = EpisodeSegmentsResponse.parse(
      (await getSegments(e, p.episodeId, w.cookies.listener)).json(),
    );
    expect(body.fileId).not.toBe(p.fileId);
    expect(body.fileId).toBeTruthy();
    expect(body.segments).toEqual([]);
  });

  it("returns nothing when the copy is missing from the bucket", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId);
    e.opened.sqlite.prepare("UPDATE files SET missing_since = 1").run();
    expect(
      EpisodeSegmentsResponse.parse((await getSegments(e, p.episodeId, w.cookies.listener)).json())
        .fileId,
    ).toBeNull();
  });
});

describe("skip prefs", () => {
  it("returns the effective default, stores overrides, clears with null, and validates", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const c = { cookie: w.cookies.listener };
    expect(SkipPrefsResponse.parse((await e.api.get("/api/skip-prefs", c)).json())).toEqual({
      default: { sponsor: "button", selfpromo: "button", intro: "off", outro: "off" },
      shows: {},
    });
    let r = SkipPrefsResponse.parse(
      (await e.api.put("/api/skip-prefs/default", { outro: "auto" }, c)).json(),
    );
    expect(r.default.outro).toBe("auto");
    r = SkipPrefsResponse.parse(
      (
        await e.api.put(
          `/api/skip-prefs/shows/${p.showId}`,
          { sponsor: "auto", intro: "button" },
          c,
        )
      ).json(),
    );
    expect(r.shows).toEqual({ [p.showId]: { sponsor: "auto", intro: "button" } });
    r = SkipPrefsResponse.parse(
      (await e.api.put(`/api/skip-prefs/shows/${p.showId}`, { intro: null }, c)).json(),
    );
    expect(r.shows[p.showId]).toEqual({ sponsor: "auto" });
    r = SkipPrefsResponse.parse(
      (await e.api.put("/api/skip-prefs/default", { outro: null }, c)).json(),
    );
    expect(r.default.outro).toBe("off");
    expect((await e.api.put("/api/skip-prefs/default", { sponsor: "loud" }, c)).statusCode).toBe(
      400,
    );
    expect((await e.api.put("/api/skip-prefs/default", { ads: "auto" }, c)).statusCode).toBe(400);
    // a show the member cannot see
    expect(
      (
        await e.api.put(
          `/api/skip-prefs/shows/${p.showId}`,
          { sponsor: "auto" },
          { cookie: w.cookies.outsider },
        )
      ).statusCode,
    ).toBe(404);
    expect((await e.api.get("/api/skip-prefs")).statusCode).toBe(401);
    // personal: another member sees none of it
    expect(
      SkipPrefsResponse.parse(
        (await e.api.get("/api/skip-prefs", { cookie: w.cookies.noDl })).json(),
      ).shows,
    ).toEqual({});
  });
});

describe("turn off, report and admin review (8)", () => {
  const flag = (e: PodcastEnv, id: string, body: unknown, cookie: string) =>
    e.api.post(`/api/segments/${id}/flag`, body, { cookie });
  const ids = async (e: PodcastEnv, ep: string, cookie: string) =>
    EpisodeSegmentsResponse.parse((await getSegments(e, ep, cookie)).json()).segments.map(
      (s) => s.id,
    );

  it("off hides a segment for that member only, immediately, and DELETE undoes it", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId);
    const r = await flag(e, s, { kind: "off" }, w.cookies.listener);
    expect(SegmentFlagResponse.parse(r.json())).toEqual({
      segmentId: s,
      kind: "off",
      suppressed: false,
    });
    expect(await ids(e, p.episodeId, w.cookies.listener)).toEqual([]);
    expect(await ids(e, p.episodeId, w.cookies.noDl)).toEqual([s]);
    expect(
      (await e.api.delete(`/api/segments/${s}/flag`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(200);
    expect(await ids(e, p.episodeId, w.cookies.listener)).toEqual([s]);
    expect(await e.metrics.registry.metrics()).toMatch(/sb_skip_reports_total\{kind="off"\} 1/);
  });

  it("validates the body and the segment", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId);
    const c = w.cookies.listener;
    expect((await flag(e, s, { kind: "ban" }, c)).statusCode).toBe(400);
    expect((await flag(e, s, { kind: "report", reason: "boring" }, c)).statusCode).toBe(400);
    expect((await flag(e, s, { kind: "off", reason: "other" }, c)).statusCode).toBe(400);
    expect((await flag(e, "missing", { kind: "off" }, c)).statusCode).toBe(404);
    expect((await flag(e, s, { kind: "off" }, w.cookies.outsider)).statusCode).toBe(404);
    expect((await e.api.post(`/api/segments/${s}/flag`, { kind: "off" })).statusCode).toBe(401);
    const stale = seg(e, p.fileId, { status: "suppressed" });
    expect((await flag(e, stale, { kind: "report" }, c)).statusCode).toBe(404);
  });

  it("a report hides it for the reporter; the threshold of distinct members suppresses it for all", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId);
    const rep = (cookie: string, reason?: string) =>
      flag(e, s, { kind: "report", ...(reason ? { reason } : {}) }, cookie);
    expect(
      SegmentFlagResponse.parse((await rep(w.cookies.listener, "not_an_ad")).json()).suppressed,
    ).toBe(false);
    // the same member again does not count twice
    expect(
      SegmentFlagResponse.parse((await rep(w.cookies.listener, "not_an_ad")).json()).suppressed,
    ).toBe(false);
    expect(await ids(e, p.episodeId, w.cookies.listener)).toEqual([]);
    expect(await ids(e, p.episodeId, w.cookies.noDl)).toEqual([s]);
    expect(
      SegmentFlagResponse.parse((await rep(w.cookies.noDl, "wrong_place")).json()).suppressed,
    ).toBe(false);
    expect(SegmentFlagResponse.parse((await rep(w.cookies.libAdmin)).json()).suppressed).toBe(true);
    expect(
      sql1<{ status: string }>(e, "SELECT status FROM media_segments WHERE id = ?", s).status,
    ).toBe("suppressed");
    expect(await ids(e, p.episodeId, w.cookies.admin)).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(/sb_skip_reports_total\{kind="report"\} 4/);
  });

  it("the threshold is configurable", async () => {
    const e = mk({ SB_SKIP_REPORT_THRESHOLD: "1" });
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId);
    expect(
      SegmentFlagResponse.parse((await flag(e, s, { kind: "report" }, w.cookies.listener)).json())
        .suppressed,
    ).toBe(true);
  });

  it("admin lists reported segments, restores (reporters keep it hidden) or deletes; members cannot", async () => {
    const e = mk({ SB_SKIP_REPORT_THRESHOLD: "2" });
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId, { start: 500, end: 1500 });
    const quiet = seg(e, p.fileId, { start: 1600, end: 2000 });
    await flag(e, s, { kind: "report", reason: "too_long" }, w.cookies.listener);
    await flag(e, s, { kind: "report", reason: "too_long" }, w.cookies.noDl);
    await flag(e, quiet, { kind: "off" }, w.cookies.listener); // an off is not a report
    const list = ReportedSegmentsResponse.parse(
      (await e.api.get("/api/admin/segments/reported", { cookie: w.cookies.admin })).json(),
    ).segments;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: s,
      episodeId: p.episodeId,
      episodeTitle: "Ep 1",
      showTitle: "Skip Show",
      status: "suppressed",
      reports: 2,
      reasons: { too_long: 2 },
    });
    for (const [method, url] of [
      ["get", "/api/admin/segments/reported"],
      ["post", `/api/admin/segments/${s}/restore`],
      ["delete", `/api/admin/segments/${s}`],
      ["post", `/api/admin/episodes/${p.episodeId}/segments/refresh`],
    ] as const) {
      const r = await (method === "get"
        ? e.api.get(url, { cookie: w.cookies.libAdmin })
        : method === "post"
          ? e.api.post(url, {}, { cookie: w.cookies.libAdmin })
          : e.api.delete(url, { cookie: w.cookies.libAdmin }));
      expect(r.statusCode, url).toBe(403);
    }
    expect(
      (await e.api.post(`/api/admin/segments/${s}/restore`, {}, { cookie: w.cookies.admin }))
        .statusCode,
    ).toBe(200);
    expect(
      sql1<{ status: string }>(e, "SELECT status FROM media_segments WHERE id = ?", s).status,
    ).toBe("active");
    // restored for everyone else, still hidden for the two who reported it, and reports restart
    expect(await ids(e, p.episodeId, w.cookies.libAdmin)).toEqual([s, quiet]);
    expect(await ids(e, p.episodeId, w.cookies.listener)).toEqual([]);
    expect(await ids(e, p.episodeId, w.cookies.noDl)).toEqual([quiet]);
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM segment_flags WHERE kind = 'report'").n,
    ).toBe(0);
    expect(
      (await e.api.get("/api/admin/segments/reported", { cookie: w.cookies.admin })).json()
        .segments,
    ).toEqual([]);
    // delete: gone for everyone, kept as a tombstone
    expect(
      (await e.api.delete(`/api/admin/segments/${s}`, { cookie: w.cookies.admin })).statusCode,
    ).toBe(200);
    expect(await ids(e, p.episodeId, w.cookies.libAdmin)).toEqual([quiet]);
    expect(
      sql1<{ status: string }>(e, "SELECT status FROM media_segments WHERE id = ?", s).status,
    ).toBe("deleted");
    expect(
      (await e.api.delete(`/api/admin/segments/${s}`, { cookie: w.cookies.admin })).statusCode,
    ).toBe(404);
    expect(
      (await e.api.post("/api/admin/segments/nope/restore", {}, { cookie: w.cookies.admin }))
        .statusCode,
    ).toBe(404);
    const audit = sqlAll<{ action: string }>(
      e,
      "SELECT action FROM audit_events WHERE action LIKE 'segment.%' ORDER BY id",
    );
    expect(audit.map((a) => a.action)).toEqual(["segment.restore", "segment.delete"]);
  });

  it("refresh is refused for an episode without a YouTube video", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const r = await e.api.post(
      `/api/admin/episodes/${p.episodeId}/segments/refresh`,
      {},
      { cookie: w.cookies.admin },
    );
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("not_youtube");
  });

  it("deleting tombstones are purged after 30 days, and the segment gauge counts active ones by source", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    seg(e, p.fileId, { source: "sponsorblock" });
    seg(e, p.fileId, { source: "ai", upstream: null });
    seg(e, p.fileId, { source: "ai", upstream: null, status: "suppressed" });
    const gone = seg(e, p.fileId);
    e.pods.skip.remove(gone);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_skip_segments\{source="sponsorblock"\} 1/);
    expect(m).toMatch(/sb_skip_segments\{source="ai"\} 1/);
    e.pods.sponsorblock.purge(e.clock.t + 29 * DAY);
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM media_segments WHERE status = 'deleted'").n,
    ).toBe(1);
    e.pods.sponsorblock.purge(e.clock.t + 31 * DAY);
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM media_segments WHERE status = 'deleted'").n,
    ).toBe(0);
  });

  it("segments, flags and hashes cascade away with the file", async () => {
    const e = mk();
    const w = await e.world();
    const p = await preserved(e, w);
    const s = seg(e, p.fileId);
    await flag(e, s, { kind: "off" }, w.cookies.listener);
    e.opened.sqlite.prepare("UPDATE episodes SET file_id = NULL").run();
    e.opened.sqlite.prepare("DELETE FROM files WHERE id = ?").run(p.fileId);
    for (const t of ["media_segments", "segment_flags", "file_hashes"]) {
      expect(sql1<{ n: number }>(e, `SELECT count(*) n FROM ${t}`).n, t).toBe(0);
    }
  });
});
