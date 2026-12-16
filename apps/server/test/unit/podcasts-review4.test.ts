/**
 * Phase 4 pre-deploy review (REVIEW4) fixes, one describe per finding: bucket safety of the
 * preserve worker and the retention sweep, pinned ffmpeg demuxers, download limits, audio-cache
 * build limits, direct-play policy and library kind/prefix guards. Fixtures use the real ffmpeg.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpisodesResponse, PodcastDetail } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuthError } from "../../src/auth/errors.js";
import { AudioCache } from "../../src/podcasts/extract.js";
import { chooseStream, type StreamRow } from "../../src/podcasts/playback.js";
import { createSafeFetch, readAll } from "../../src/podcasts/safe-fetch.js";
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
  pub.file("/v.mp4", fx.mp4Aac, { type: "video/mp4" });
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
async function show(e: PodcastEnv, w: World, items: () => Item[], extra: object = {}) {
  const path = `/r4-feed-${++seq}.xml`;
  pub.feed(path, () => feedXml({ title: "Test Show", items: items() }));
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
    eps,
    byTitle: (t: string) => list.find((x) => x.title === t) as (typeof list)[number],
  };
}
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];
const workDir = (e: PodcastEnv) => join(e.dataDir, "tmp", "podcasts");
const tmpLeft = (e: PodcastEnv) => {
  try {
    return readdirSync(workDir(e));
  } catch {
    return [];
  }
};
const state = (e: PodcastEnv, id: string) =>
  sql1<{
    preserve_state: string;
    preserve_attempts: number;
    preserve_error: string | null;
    file_id: string | null;
  }>(
    e,
    "SELECT preserve_state, preserve_attempts, preserve_error, file_id FROM episodes WHERE id = ?",
    id,
  );
const nFiles = (e: PodcastEnv) => sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n;
const puts = (e: PodcastEnv) => e.store.calls.filter((c) => c === "PutObjectCommand").length;
const deletes = (e: PodcastEnv) => e.store.calls.filter((c) => c === "DeleteObjectCommand").length;

/** A route that answers only once `release()` is called, so a test can act mid-download. */
function gated(path: string, body: Buffer = fx.mp3, type = "audio/mpeg") {
  let release: () => void = () => undefined;
  const open = new Promise<void>((r) => {
    release = r;
  });
  pub.on(path, async (_q, r) => {
    await open;
    r.writeHead(200, { "content-type": type, "content-length": String(body.length) }).end(body);
  });
  return { release, hit: () => vi.waitFor(() => expect(pub.hitsOf(path)).toBeGreaterThan(0)) };
}

/** A preserve show whose episodes (ages in days) all have a copy, with grace 0 for the sweep. */
async function preservedShow(e: PodcastEnv, w: World, retention: object, ages: number[]) {
  const s = await show(
    e,
    w,
    () =>
      ages.map((a) =>
        item(e, a, pub.url(a % 2 ? "/a.mp3" : "/b.mp3"), { title: `Age ${a}`, guid: `age${a}` }),
      ),
    { storageMode: "preserve", retention, backfill: ages.length },
  );
  e.opened.sqlite
    .prepare(
      "UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ? WHERE file_id IS NULL AND podcast_item_id = ?",
    )
    .run(e.clock.t, s.d.id);
  await e.pods.preserve.runWorker();
  return s;
}
const grace0 = { settings: { SB_PODCAST_RETENTION_GRACE_HOURS: "0" } };

// ---------------------------------------------------------------------------------------------

describe("finding 2: switching to stream stops queued preserve work", () => {
  it("drops queued and failed unpinned work on the switch, and the worker never writes", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(
      e,
      w,
      () => [1, 2, 3].map((n) => item(e, n, pub.url("/a.mp3"), { guid: `s${n}` })),
      { storageMode: "preserve", backfill: 3 },
    );
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ?")
      .run(e.clock.t);
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'failed' WHERE title = 'Ep 3'")
      .run();
    expect(sqlAll(e, "SELECT 1 FROM episodes WHERE preserve_state = 'queued'")).toHaveLength(2);
    // Ep 1 is pinned: a pin is the one thing that still copies in a stream feed.
    e.opened.sqlite.prepare("UPDATE episodes SET pinned = 1 WHERE title = 'Ep 1'").run();
    const r = await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { storageMode: "stream" },
      { cookie: w.cookies.libAdmin },
    );
    expect(r.statusCode, r.body).toBe(200);
    const states = Object.fromEntries(
      sqlAll<{ title: string; preserve_state: string }>(
        e,
        "SELECT title, preserve_state FROM episodes",
      ).map((x) => [x.title, x.preserve_state]),
    );
    expect(states).toEqual({ "Ep 1": "queued", "Ep 2": "none", "Ep 3": "none" });
    await e.pods.preserve.runWorker();
    expect(e.store.objects.size).toBe(1); // only the pinned one
    expect(puts(e)).toBe(1);
  });

  it("a stale queued row in a stream feed is never picked up or written", async () => {
    const e = mk();
    const w = await e.world();
    await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))]); // stream
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued', preserve_next_at = 0")
      .run();
    await e.pods.preserve.runWorker();
    expect(puts(e)).toBe(0);
    expect(e.store.objects.size).toBe(0);
    expect(pub.hitsOf("/a.mp3")).toBeGreaterThanOrEqual(0);
  });

  it("a download already running when the feed goes to stream is not kept", async () => {
    const e = mk();
    const w = await e.world();
    const g = gated("/r4-slow-stream.mp3");
    const s = await show(e, w, () => [item(e, 1, pub.url("/r4-slow-stream.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    const run = e.pods.preserve.runWorker();
    await g.hit();
    // The job works in its own private directory.
    expect(tmpLeft(e).filter((n) => n.startsWith("job-"))).toHaveLength(1);
    await e.api.patch(
      `/api/podcasts/${s.d.id}`,
      { storageMode: "stream" },
      { cookie: w.cookies.libAdmin },
    );
    g.release();
    await run;
    expect(e.store.objects.size).toBe(0); // the upload was taken back
    expect(deletes(e)).toBe(1);
    expect(nFiles(e)).toBe(0);
    expect(state(e, s.byTitle("Ep 1").id)).toMatchObject({ preserve_state: "none", file_id: null });
    expect(tmpLeft(e)).toEqual([]);
  });
});

describe("finding 7: no unreferenced objects left by the preserve worker", () => {
  it("removing the show mid-upload deletes the object it just uploaded and no files row appears", async () => {
    const e = mk();
    const w = await e.world();
    const g = gated("/r4-slow-remove.mp3");
    const s = await show(e, w, () => [item(e, 1, pub.url("/r4-slow-remove.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    const run = e.pods.preserve.runWorker();
    await g.hit();
    const del = await e.api.delete(`/api/podcasts/${s.d.id}`, { cookie: w.cookies.libAdmin });
    expect(del.statusCode).toBe(204);
    g.release();
    await run;
    expect(puts(e)).toBe(1);
    expect(e.store.objects.size).toBe(0);
    expect(nFiles(e)).toBe(0);
  });

  it("a commit that throws after the upload deletes that key, and the retry gets the plain key", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    const id = s.byTitle("Ep 1").id;
    e.opened.sqlite.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await e.pods.preserve.runWorker();
    expect(puts(e)).toBe(1);
    expect(e.store.objects.size).toBe(0);
    expect(nFiles(e)).toBe(0);
    expect(state(e, id)).toMatchObject({ preserve_state: "queued", preserve_attempts: 1 });
    e.opened.sqlite.exec("DROP TRIGGER boom");
    e.clock.t += HOUR;
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done");
    const key = sql1<{ key: string }>(e, "SELECT key FROM files").key;
    expect(key).not.toMatch(/-\d\.mp3$/); // no -2 suffix: the failed copy was removed
    expect(e.store.objects.size).toBe(1);
  });

  it("never deletes an object it did not upload (a foreign object at the key stays)", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    e.store.objects.set("podcasts/foreign.txt", { body: Buffer.from("x"), etag: "f" });
    e.opened.sqlite.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    await e.pods.preserve.runWorker();
    expect([...e.store.objects.keys()]).toEqual(["podcasts/foreign.txt"]);
    expect(deletes(e)).toBe(1);
    expect(s.d.id).toBeTruthy();
  });
});

describe("findings 3 and 9: the sweep claims atomically and deletes only what it recorded", () => {
  it("an episode pinned while the sweep is running keeps its copy", async () => {
    const e = mk(grace0);
    const w = await e.world();
    await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2, 3]);
    const head = e.store.head.bind(e.store);
    let first = true;
    e.store.head = async (k: string) => {
      if (first) {
        first = false; // after the first claim: pin whichever expired copy is still attached
        e.opened.sqlite
          .prepare(
            "UPDATE episodes SET pinned = 1, retention_expired_at = NULL WHERE file_id IS NOT NULL AND title IN ('Age 2', 'Age 3')",
          )
          .run();
      }
      return head(k);
    };
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    const left = sqlAll<{ title: string; pinned: number }>(
      e,
      "SELECT title, pinned FROM episodes WHERE file_id IS NOT NULL ORDER BY title",
    );
    expect(left).toHaveLength(2); // Age 1 and the pinned one; its object is still there
    expect(left.some((r) => r.pinned === 1)).toBe(true);
    expect(e.store.objects.size).toBe(2);
    expect(nFiles(e)).toBe(2);
  });

  it("a policy loosened while the sweep is running spares the remaining copies", async () => {
    const e = mk(grace0);
    const w = await e.world();
    await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2, 3]);
    const head = e.store.head.bind(e.store);
    let first = true;
    e.store.head = async (k: string) => {
      if (first) {
        first = false;
        e.opened.sqlite
          .prepare("UPDATE podcasts SET retention_kind = 'all', retention_value = NULL")
          .run();
      }
      return head(k);
    };
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    expect(e.store.objects.size).toBe(2);
    expect(nFiles(e)).toBe(2);
  });

  it("a pin that lands after the claim re-queues a fresh copy instead of leaving a bare pin", async () => {
    const e = mk(grace0);
    const w = await e.world();
    const s = await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2]);
    const id = s.byTitle("Age 2").id;
    const head = e.store.head.bind(e.store);
    e.store.head = async (k: string) => {
      const r = await head(k);
      // the admin pins the episode whose copy is being deleted right now
      await e.api.put(`/api/episodes/${id}/pin`, { pinned: true }, { cookie: w.cookies.libAdmin });
      return r;
    };
    expect((await e.pods.preserve.sweep()).deleted).toBe(1);
    e.store.head = head;
    await e.pods.idle();
    await e.pods.preserve.runWorker();
    expect(state(e, id).preserve_state).toBe("done"); // pinned and has a copy again
    expect(state(e, id).file_id).not.toBeNull();
    expect(e.store.objects.size).toBe(2);
  });

  it("deletes nothing when the object at the key is not the recorded one (etag or size differ)", async () => {
    const e = mk(grace0);
    const w = await e.world();
    await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2, 3]);
    const keyOf = (title: string) =>
      sql1<{ key: string }>(
        e,
        "SELECT f.key FROM files f JOIN episodes e ON e.file_id = f.id WHERE e.title = ?",
        title,
      ).key;
    const k2 = keyOf("Age 2");
    const k3 = keyOf("Age 3");
    const o2 = e.store.objects.get(k2);
    const o3 = e.store.objects.get(k3);
    if (!o2 || !o3) throw new Error("setup");
    o2.etag = "someone-elses-etag"; // same size, other etag
    o3.body = Buffer.from("a different, restored file"); // other size
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(deletes(e)).toBe(0);
    expect(e.store.objects.has(k2)).toBe(true);
    expect(e.store.objects.has(k3)).toBe(true);
    // the records of the replaced files are dropped; the episodes fall back to the enclosure
    expect(nFiles(e)).toBe(1);
    expect(
      sqlAll(e, "SELECT 1 FROM episodes WHERE file_id IS NOT NULL AND title IN ('Age 2','Age 3')"),
    ).toHaveLength(0);
  });

  it("an object that is already gone is not deleted again; the record is cleared", async () => {
    const e = mk(grace0);
    const w = await e.world();
    await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2]);
    const k = sql1<{ key: string }>(
      e,
      "SELECT f.key FROM files f JOIN episodes e ON e.file_id = f.id WHERE e.title = 'Age 2'",
    ).key;
    e.store.objects.delete(k);
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(deletes(e)).toBe(0);
    expect(nFiles(e)).toBe(1);
  });

  it("a failing delete puts the copy back as it was", async () => {
    const e = mk(grace0);
    const w = await e.world();
    await preservedShow(e, w, { kind: "last_n", value: 1 }, [1, 2]);
    e.store.delete = async () => {
      throw new Error("bucket hiccup");
    };
    expect((await e.pods.preserve.sweep()).deleted).toBe(0);
    expect(nFiles(e)).toBe(2);
    const row = sql1<{ file_id: string | null; preserve_state: string; exp: number | null }>(
      e,
      "SELECT file_id, preserve_state, retention_expired_at exp FROM episodes WHERE title = 'Age 2'",
    );
    expect(row.file_id).not.toBeNull();
    expect(row.preserve_state).toBe("done");
    expect(row.exp).not.toBeNull(); // still expired: the next sweep retries
  });
});

describe("finding 4: ffmpeg and ffprobe only see content of the expected class", () => {
  it("refuses playlists, ffconcat scripts and a class mismatch before any tool runs", async () => {
    const e = mk();
    const w = await e.world();
    pub.on(
      "/r4-evil-m3u.mp3",
      (_q, r) =>
        void r
          .writeHead(200, { "content-type": "audio/mpeg" })
          .end("#EXTM3U\n#EXTINF:1,\nfile:///etc/hostname\n"),
    );
    pub.on(
      "/r4-evil-concat.mp3",
      (_q, r) =>
        void r
          .writeHead(200, { "content-type": "audio/mpeg" })
          .end("ffconcat version 1.0\nfile '/etc/hostname'\n"),
    );
    pub.file("/r4-mp3-as-video.mp4", fx.mp3, { type: "video/mp4" });
    const s = await show(
      e,
      w,
      () => [
        item(e, 1, pub.url("/r4-evil-m3u.mp3"), { title: "m3u" }),
        item(e, 2, pub.url("/r4-evil-concat.mp3"), { title: "concat" }),
        item(e, 3, pub.url("/r4-mp3-as-video.mp4"), { type: "video/mp4", title: "vid" }),
      ],
      { storageMode: "preserve", backfill: 3 },
    );
    await e.pods.preserve.runWorker();
    for (const t of ["m3u", "concat", "vid"]) {
      expect(state(e, s.byTitle(t).id), t).toMatchObject({
        preserve_state: "failed",
        preserve_error: "not_audio",
      });
    }
    expect(puts(e)).toBe(0);
    expect(tmpLeft(e)).toEqual([]);
  });

  it("the audio cache refuses a playlist posing as video, and a real mp4 still builds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-r4cache-"));
    const tmp = mkdtempSync(join(tmpdir(), "sb-r4tmp-"));
    pub.on(
      "/r4-evil.mp4",
      (_q, r) =>
        void r
          .writeHead(200, { "content-type": "video/mp4" })
          .end("#EXTM3U\n#EXTINF:1,\nfile:///etc/hostname\n"),
    );
    const cache = new AudioCache({
      dir,
      tmpDir: tmp,
      maxBytes: 50_000_000,
      maxEpisodeBytes: 50_000_000,
      headroomBytes: 0,
      tools: { ffprobePath: "ffprobe", ffmpegPath: "ffmpeg", timeoutMs: 60_000 },
      fetch: createSafeFetch({ userAgent: "t", allow: parseAllowList("127.0.0.1:*").list }),
      now: Date.now,
    });
    try {
      const bad = { id: "bad", enclosureUrl: pub.url("/r4-evil.mp4") };
      const good = { id: "good", enclosureUrl: pub.url("/v.mp4") };
      cache.prepare(bad);
      cache.prepare(good);
      await cache.idle();
      expect(cache.failure(bad)).toBe("extract_failed");
      expect((await cache.state(good)).state).toBe("ready");
      expect(readdirSync(join(tmp, "podcasts"))).toEqual([]); // every job dir is gone
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("finding 5: enclosure downloads have a total and a throughput limit", () => {
  const trickle = (path: string) =>
    pub.on(path, (_q, r) => {
      r.writeHead(200, { "content-type": "audio/mpeg", "content-length": "1000000" });
      const t = setInterval(() => r.write("x"), 20);
      r.on("close", () => clearInterval(t));
    });
  const fetcher = () =>
    createSafeFetch({ userAgent: "t", allow: parseAllowList("127.0.0.1:*").list });

  it("aborts a body that moves fewer bytes per second than the minimum", async () => {
    trickle("/r4-trickle.mp3");
    const res = await fetcher()({
      url: pub.url("/r4-trickle.mp3"),
      purpose: "preserve",
      maxBytes: 10_000_000,
      decode: false,
      idleTimeoutMs: 30_000,
      minBytesPerSec: 10_000,
      throughputWindowMs: 200,
    });
    await expect(readAll(res)).rejects.toMatchObject({ code: "timeout" });
  });

  it("does not abort a body that keeps up", async () => {
    const res = await fetcher()({
      url: pub.url("/a.mp3"),
      purpose: "preserve",
      maxBytes: 10_000_000,
      decode: false,
      minBytesPerSec: 1,
      throughputWindowMs: 200,
    });
    expect((await readAll(res)).equals(fx.mp3)).toBe(true);
  });

  it("a preserve download is cut off by the total timeout and by the throughput floor", async () => {
    trickle("/r4-trickle2.mp3");
    for (const limits of [
      { totalTimeoutMs: 300, minBytesPerSec: 0 },
      { totalTimeoutMs: 60_000, minBytesPerSec: 10_000, throughputWindowMs: 200 },
    ]) {
      const e = mk({ downloadLimits: limits });
      const w = await e.world();
      const s = await show(e, w, () => [item(e, 1, pub.url("/r4-trickle2.mp3"))], {
        storageMode: "preserve",
        backfill: 1,
      });
      await e.pods.preserve.runWorker(); // returns: the stuck download no longer holds the queue
      expect(state(e, s.byTitle("Ep 1").id)).toMatchObject({
        preserve_state: "queued",
        preserve_attempts: 1,
        preserve_error: "fetch_timeout",
      });
      expect(tmpLeft(e)).toEqual([]);
    }
  });
});

describe("finding 6: audio-cache builds are bounded", () => {
  const mkCache = (
    tmp: string,
    dir: string,
    o: { maxConcurrent?: number; headroomBytes?: number },
  ) =>
    new AudioCache({
      dir,
      tmpDir: tmp,
      maxBytes: 100_000_000,
      maxEpisodeBytes: 50_000_000,
      tools: { ffprobePath: "ffprobe", ffmpegPath: "ffmpeg", timeoutMs: 60_000 },
      fetch: createSafeFetch({ userAgent: "t", allow: parseAllowList("127.0.0.1:*").list }),
      now: Date.now,
      headroomBytes: 0,
      ...o,
    });

  it("runs at most maxConcurrent downloads at once; the rest wait and all complete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-r4c-"));
    const tmp = mkdtempSync(join(tmpdir(), "sb-r4t-"));
    let cur = 0;
    let max = 0;
    pub.on("/r4-conc.mp4", async (_q, r) => {
      cur++;
      max = Math.max(max, cur);
      await new Promise((res) => setTimeout(res, 80));
      r.writeHead(200, { "content-type": "video/mp4" }).end(fx.mp4Aac);
      cur--;
    });
    try {
      const cache = mkCache(tmp, dir, { maxConcurrent: 1 });
      const eps = [1, 2, 3].map((n) => ({ id: `c${n}`, enclosureUrl: pub.url("/r4-conc.mp4") }));
      for (const ep of eps) cache.prepare(ep);
      for (const ep of eps) expect((await cache.state(ep)).state).toBe("preparing");
      await cache.idle();
      expect(max).toBe(1);
      for (const ep of eps) expect((await cache.state(ep)).state).toBe("ready");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("checks free space first: no download starts when the disk is too full", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-r4c-"));
    const tmp = mkdtempSync(join(tmpdir(), "sb-r4t-"));
    pub.on("/r4-nospace.mp4", (_q, r) => void r.writeHead(200).end(fx.mp4Aac));
    try {
      const cache = mkCache(tmp, dir, { headroomBytes: 1e15 });
      const ep = { id: "full", enclosureUrl: pub.url("/r4-nospace.mp4") };
      cache.prepare(ep);
      await cache.idle();
      expect(cache.failure(ep)).toBe("extract_failed");
      expect(pub.hitsOf("/r4-nospace.mp4")).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("POST /audio is limited per session: the 11th new build within a minute is refused", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () =>
      Array.from({ length: 12 }, (_, i) =>
        item(e, i + 1, pub.url(`/v.mp4?e=${i}`), { type: "video/mp4", guid: `v${i}` }),
      ),
    );
    const c = w.cookies.listener;
    const codes: number[] = [];
    for (const ep of await s.eps()) {
      codes.push((await e.api.post(`/api/episodes/${ep.id}/audio`, {}, { cookie: c })).statusCode);
    }
    expect(codes.slice(0, 10).every((x) => x === 202 || x === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    // polling an episode already being built does not count
    const first = (await s.eps())[0]?.id;
    expect(
      (await e.api.post(`/api/episodes/${first}/audio`, {}, { cookie: c })).statusCode,
    ).not.toBe(429);
  });
});

describe("finding 8: direct play only for URLs the outbound policy accepts", () => {
  const row = (enclosureUrl: string): StreamRow => ({
    id: "e1",
    enclosureUrl,
    enclosureType: "audio/mpeg",
    mediaKind: "audio",
    durationMs: 1000,
    keepVideo: false,
    copy: null,
  });
  const env = {
    cfg: { proxyAll: false },
    now: () => 1,
    metrics: { episodeStreams: { inc: () => undefined } },
    store: { presignGet: async () => "https://bucket.test/x" },
  } as never;

  it("hands private, loopback, odd-port and credentialed URLs to the (refusing) proxy", async () => {
    for (const url of [
      "https://192.168.1.1:8443/x.mp3",
      "https://192.168.1.1/x.mp3",
      "https://[::1]/a.mp3",
      "https://10.0.0.5/a.mp3",
      "https://169.254.169.254/latest",
      "https://localhost/a.mp3",
      "https://cdn.example.com:8443/a.mp3",
      "https://user:pw@cdn.example.com/a.mp3",
      "https://[2001::1]/a.mp3",
    ]) {
      const r = await chooseStream(env, row(url), 60);
      expect(r.source, url).toBe("proxy");
      expect(r.url).toBe("/api/episodes/e1/fetch");
    }
  });
  it("still plays a public https enclosure directly", async () => {
    const r = await chooseStream(env, row("https://cdn.example.com/a.mp3"), 60);
    expect([r.source, r.url]).toEqual(["direct", "https://cdn.example.com/a.mp3"]);
  });
});

describe("finding 10: a podcast library with shows keeps its kind and prefix", () => {
  const code = (fn: () => unknown): string | null => {
    try {
      fn();
    } catch (err) {
      return err instanceof AuthError ? err.code : String(err);
    }
    return null;
  };

  it("rejects kind and prefix changes while shows exist, allows a rename and no-op values", async () => {
    const e = mk();
    const w = await e.world();
    await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))]);
    const lib = e.svc.libraries;
    expect(code(() => lib.update(w.lib.id, { kind: "book" }))).toBe("kind_immutable");
    expect(code(() => lib.update(w.lib.id, { kind: "music" }))).toBe("kind_immutable");
    expect(code(() => lib.update(w.lib.id, { prefix: "elsewhere/" }))).toBe("library_in_use");
    expect(lib.get(w.lib.id)).toMatchObject({ kind: "podcast", prefix: "podcasts/" });
    expect(
      code(() => lib.update(w.lib.id, { name: "Renamed", kind: "podcast", prefix: "podcasts" })),
    ).toBe(null);
    expect(lib.get(w.lib.id)?.name).toBe("Renamed");
    // an empty podcast library can still move its prefix, but never its kind
    expect(code(() => lib.update(w.lib2.id, { prefix: "moved/" }))).toBe(null);
    expect(code(() => lib.update(w.lib2.id, { kind: "book" }))).toBe("kind_immutable");
    // over HTTP
    const r = await e.api.patch(
      `/api/admin/libraries/${w.lib.id}`,
      { kind: "book" },
      { cookie: w.cookies.admin },
    );
    expect([r.statusCode, r.json().error.code]).toEqual([400, "kind_immutable"]);
  });

  it("also rejects when only a preserved episode file remains in the library", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, () => [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    await e.pods.preserve.runWorker();
    expect(nFiles(e)).toBe(1);
    expect(code(() => e.svc.libraries.update(w.lib.id, { prefix: "other/" }))).toBe(
      "library_in_use",
    );
    expect(s.d.id).toBeTruthy();
  });
});
