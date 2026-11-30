import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import {
  emptyCounts,
  MAX_SCOPES,
  normalizeScope,
  type ScanLibrary,
  type ScanOptions,
} from "../../src/scan/scanner.js";
import { type ScanRunView, ScanService } from "../../src/scan/service.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

describe("normalizeScope", () => {
  it("returns null for no, empty or invalid scopes", () => {
    expect(normalizeScope(undefined)).toBeNull();
    expect(normalizeScope([])).toBeNull();
    expect(normalizeScope(["a"])).toBeNull();
    expect(normalizeScope(["/a/"])).toBeNull();
    expect(normalizeScope(["a//b/"])).toBeNull();
    expect(normalizeScope(["/"])).toBeNull();
    expect(normalizeScope(["a/", "b"])).toBeNull();
  });

  it("dedupes, sorts and drops scopes covered by a shorter one", () => {
    expect(normalizeScope(["b/x/", "a/", "b/", "a/", "b/x/y/"])).toEqual(["a/", "b/"]);
  });

  it("falls back to the whole library above the limit", () => {
    const many = Array.from({ length: MAX_SCOPES + 1 }, (_, i) => `f${i}/`);
    expect(normalizeScope(many)).toBeNull();
    expect(normalizeScope(many.slice(0, MAX_SCOPES))).toHaveLength(MAX_SCOPES);
  });
});

// --- ScanService with a controllable fake scanner --------------------------------------------------

interface Call {
  lib: ScanLibrary;
  opts: ScanOptions;
  release: () => void;
  fail: () => void;
}

let dir: string;
let opened: OpenedDb;
const noop = { inc: () => undefined, observe: () => undefined, set: () => undefined };

function setup() {
  const calls: Call[] = [];
  const hold = { on: true };
  const scanner = {
    scan: (lib: ScanLibrary, opts: ScanOptions) =>
      new Promise<
        | { ok: true; counts: ReturnType<typeof emptyCounts>; warnings: string[] }
        | { ok: false; error: string; counts: ReturnType<typeof emptyCounts>; warnings: string[] }
      >((resolve) => {
        const done = (ok: boolean) =>
          resolve(
            ok
              ? { ok: true, counts: emptyCounts(), warnings: [] }
              : { ok: false, error: "boom", counts: emptyCounts(), warnings: [] },
          );
        calls.push({ lib, opts, release: () => done(true), fail: () => done(false) });
        if (!hold.on) done(true);
      }),
  };
  let t = 1000;
  const svc = new ScanService({
    db: opened.db,
    scanner: scanner as never,
    logger: createSilentLogger(),
    metrics: {
      scanRuns: noop,
      scanDuration: noop,
      scanRunning: noop,
      scanLastSuccess: noop,
      scanObjectsListed: noop,
    } as never,
    now: () => ++t,
  });
  const finished: ScanRunView[] = [];
  svc.onRunFinished((r) => finished.push(r));
  const lib = { id: "lib1" };
  opened.sqlite
    .prepare(
      "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('lib1','L','book','p/',1,1)",
    )
    .run();
  const waitCalls = async (n: number) => {
    for (let i = 0; i < 200 && calls.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    expect(calls.length).toBeGreaterThanOrEqual(n);
  };
  return { svc, calls, lib, finished, waitCalls, hold };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-scoped-"));
  opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
});

afterEach(() => {
  opened.close();
  rmSync(dir, { recursive: true, force: true });
});

const scopeJson = (id: string) =>
  (
    opened.sqlite
      .prepare("SELECT scope_json, trigger, full FROM scan_runs WHERE id = ?")
      .get(id) as {
      scope_json: string | null;
      trigger: string;
      full: number;
    }
  ).scope_json;

describe("ScanService.startScoped", () => {
  it("runs a scoped scan with the scope recorded in scan_runs and the run view", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const { run, alreadyRunning } = svc.startScoped(lib, ["b/", "a/"], { trigger: "upload" });
    expect(alreadyRunning).toBe(false);
    expect(run.scope).toEqual(["a/", "b/"]);
    expect(run.trigger).toBe("upload");
    expect(run.full).toBe(false);
    expect(scopeJson(run.id)).toBe('["a/","b/"]');
    await waitCalls(1);
    expect(calls[0]?.opts).toMatchObject({ scope: ["a/", "b/"], full: false, force: false });
    calls[0]?.release();
    await svc.idle();
    const done = svc.get(lib.id, run.id);
    expect(done?.status).toBe("ok");
    expect(done?.scope).toEqual(["a/", "b/"]);
    expect(svc.list(lib.id, 5)[0]?.scope).toEqual(["a/", "b/"]);
  });

  it("whole-library runs have scope null", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const { run } = svc.start(lib, { trigger: "manual" });
    expect(run.scope).toBeNull();
    await waitCalls(1);
    expect(calls[0]?.opts.scope).toBeUndefined();
    calls[0]?.release();
    await svc.idle();
  });

  it("unions scopes requested behind a running full scan into ONE queued scoped run", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const full = svc.start(lib, { trigger: "manual", full: true });
    await waitCalls(1);
    // The full scan is running: it may have listed before the new objects existed, so it never
    // "covers" them.
    const a = svc.startScoped(lib, ["a/"], { trigger: "upload" });
    expect(a.run.id).not.toBe(full.run.id);
    expect(a.alreadyRunning).toBe(false);
    const b = svc.startScoped(lib, ["b/", "a/"], { trigger: "upload" });
    expect(b.run.id).toBe(a.run.id);
    expect(b.alreadyRunning).toBe(true);
    expect(scopeJson(a.run.id)).toBe('["a/","b/"]');
    expect(calls).toHaveLength(1);
    expect(svc.busy()).toBe(true);

    calls[0]?.release();
    await waitCalls(2);
    expect(calls[1]?.opts).toMatchObject({ scope: ["a/", "b/"], full: false });
    // The scope is frozen once the run started; a request now queues a third run.
    const c = svc.startScoped(lib, ["c/"], { trigger: "upload" });
    expect(c.run.id).not.toBe(a.run.id);
    calls[1]?.release();
    await waitCalls(3);
    expect(calls[2]?.opts.scope).toEqual(["c/"]);
    calls[2]?.release();
    await svc.idle();
    expect(svc.busy()).toBe(false);
    expect(svc.get(lib.id, a.run.id)?.status).toBe("ok");
  });

  it("scopes ride along with a queued run that has not started listing", async () => {
    const { svc, calls, lib, waitCalls, finished } = setup();
    // Another library's scan holds the global queue.
    opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('lib2','M','book','q/',1,1)",
      )
      .run();
    svc.start({ id: "lib2" }, { trigger: "manual" });
    await waitCalls(1);
    const a = svc.startScoped(lib, ["a/"], { trigger: "upload" });
    const b = svc.startScoped(lib, ["b/"], { trigger: "upload" });
    expect(b.run.id).toBe(a.run.id);
    expect(scopeJson(a.run.id)).toBe('["a/","b/"]');
    calls[0]?.release();
    await waitCalls(2);
    expect(calls[1]?.opts.scope).toEqual(["a/", "b/"]);
    calls[1]?.release();
    await svc.idle();
    expect(finished.map((r) => r.status)).toEqual(["ok", "ok"]);
  });

  it("a queued full scan absorbs pending scopes and is returned", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const first = svc.startScoped(lib, ["x/"], { trigger: "upload" });
    await waitCalls(1);
    // A scoped run is executing; a full scan queues behind it.
    const fullRun = svc.start(lib, { trigger: "manual", full: true });
    expect(fullRun.run.id).not.toBe(first.run.id);
    expect(fullRun.alreadyRunning).toBe(false);
    expect(fullRun.run.scope).toBeNull();
    // Scopes requested now are redundant: the queued full scan is returned.
    const s = svc.startScoped(lib, ["a/", "b/"], { trigger: "upload" });
    expect(s.run.id).toBe(fullRun.run.id);
    expect(s.run.scope).toBeNull();
    expect(s.alreadyRunning).toBe(true);
    calls[0]?.release();
    await waitCalls(2);
    expect(calls[1]?.opts.scope).toBeUndefined();
    expect(calls[1]?.opts.full).toBe(true);
    calls[1]?.release();
    await svc.idle();
    expect(calls).toHaveLength(2);
  });

  it("a full request absorbs a queued scoped run that has not started", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('lib2','M','book','q/',1,1)",
      )
      .run();
    svc.start({ id: "lib2" }, { trigger: "manual" });
    await waitCalls(1);
    const scoped = svc.startScoped(lib, ["a/"], { trigger: "upload", force: true });
    const full = svc.start(lib, { trigger: "manual", full: true });
    expect(full.run.id).toBe(scoped.run.id);
    expect(full.run.scope).toBeNull();
    expect(full.run.full).toBe(true);
    expect(scopeJson(scoped.run.id)).toBeNull();
    calls[0]?.release();
    await waitCalls(2);
    // A forced scoped run must not become a forced whole-library run.
    expect(calls[1]?.opts).toMatchObject({ full: true, force: false });
    expect(calls[1]?.opts.scope).toBeUndefined();
    calls[1]?.release();
    await svc.idle();
  });

  it("a full request while a full scan runs reports it and leaves the queued scoped run", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    svc.start(lib, { trigger: "manual" });
    await waitCalls(1);
    const scoped = svc.startScoped(lib, ["a/"], { trigger: "upload", force: true });
    const full = svc.start(lib, { trigger: "manual" });
    expect(full.alreadyRunning).toBe(true);
    expect(full.run.id).not.toBe(scoped.run.id);
    calls[0]?.release();
    await waitCalls(2);
    // The queued scoped run is unchanged by it.
    expect(calls[1]?.opts).toMatchObject({ scope: ["a/"], force: true });
    calls[1]?.release();
    await svc.idle();
  });

  it("more than the limit of scopes falls back to a full run", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const many = Array.from({ length: MAX_SCOPES + 1 }, (_, i) => `f${i}/`);
    const { run } = svc.startScoped(lib, many, { trigger: "upload" });
    expect(run.scope).toBeNull();
    expect(scopeJson(run.id)).toBeNull();
    await waitCalls(1);
    expect(calls[0]?.opts.scope).toBeUndefined();
    calls[0]?.release();
    await svc.idle();
  });

  it("growing a queued scoped run past the limit turns it into a full run", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    svc.start(lib, { trigger: "manual" });
    await waitCalls(1);
    const first = svc.startScoped(
      lib,
      Array.from({ length: MAX_SCOPES }, (_, i) => `f${i}/`),
      { trigger: "upload" },
    );
    const more = svc.startScoped(lib, ["extra/"], { trigger: "upload" });
    expect(more.run.id).toBe(first.run.id);
    expect(scopeJson(first.run.id)).toBeNull();
    calls[0]?.release();
    await waitCalls(2);
    expect(calls[1]?.opts.scope).toBeUndefined();
    calls[1]?.release();
    await svc.idle();
  });

  it("force is carried to the scanner and unions", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    svc.start(lib, { trigger: "manual" });
    await waitCalls(1);
    svc.startScoped(lib, ["a/"], { trigger: "upload" });
    svc.startScoped(lib, ["b/"], { trigger: "manual", force: true });
    calls[0]?.release();
    await waitCalls(2);
    expect(calls[1]?.opts).toMatchObject({ scope: ["a/", "b/"], force: true });
    calls[1]?.release();
    await svc.idle();
  });

  it("calls onRunFinished after the row is final, for ok and failed runs, and swallows errors", async () => {
    const { svc, calls, lib, waitCalls, finished } = setup();
    svc.onRunFinished(() => {
      throw new Error("listener bug");
    });
    const seenRows: string[] = [];
    svc.onRunFinished((r) => {
      seenRows.push(svc.get(r.libraryId, r.id)?.status ?? "?");
    });
    const ok = svc.startScoped(lib, ["a/"], { trigger: "upload" });
    await waitCalls(1);
    calls[0]?.release();
    await svc.idle();
    const bad = svc.startScoped(lib, ["b/"], { trigger: "upload" });
    await waitCalls(2);
    calls[1]?.fail();
    await svc.idle();
    expect(finished.map((r) => [r.id, r.status])).toEqual([
      [ok.run.id, "ok"],
      [bad.run.id, "failed"],
    ]);
    expect(finished[1]?.error).toBe("boom");
    expect(finished[1]?.finishedAt).not.toBeNull();
    expect(seenRows).toEqual(["ok", "failed"]);
  });

  it("reports queued runs as interrupted when the service is closed", async () => {
    const { svc, calls, lib, waitCalls, finished } = setup();
    svc.start(lib, { trigger: "manual" });
    await waitCalls(1);
    const queued = svc.startScoped(lib, ["a/"], { trigger: "upload" });
    const closing = svc.close();
    calls[0]?.release();
    await closing;
    expect(calls).toHaveLength(1);
    expect(svc.get(lib.id, queued.run.id)?.status).toBe("interrupted");
    expect(finished.map((r) => r.status)).toEqual(["ok", "interrupted"]);
  });

  it("a finished-run listener can be removed", async () => {
    const { svc, calls, lib, waitCalls } = setup();
    const seen: string[] = [];
    const off = svc.onRunFinished((r) => seen.push(r.id));
    off();
    svc.startScoped(lib, ["a/"], { trigger: "upload" });
    await waitCalls(1);
    calls[0]?.release();
    await svc.idle();
    expect(seen).toEqual([]);
  });
});

// --- the media routes resolve their store per library ----------------------------------------------

describe("media routes use registry.forLibrary(lib)", () => {
  let env: MediaEnv | undefined;
  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
  });

  /** A store whose presigned URLs name the bucket it serves. */
  const fake = (bucket: string) => {
    const objects = new Map<string, Buffer>();
    const gets: string[] = [];
    return {
      bucket,
      objects,
      gets,
      presignGet: async (key: string, ttl: number) =>
        `https://${bucket}.test/${encodeURIComponent(key)}?X-Amz-Signature=sig&X-Amz-Expires=${ttl}`,
      getObject: async (key: string) => {
        gets.push(key);
        const buf = objects.get(key);
        if (!buf) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        const { Readable } = await import("node:stream");
        return {
          body: Readable.from([buf]),
          contentLength: buf.length,
          contentRange: undefined,
          etag: undefined,
        };
      },
    };
  };

  it("streams, downloads and plays tracks through the bucket of each library", async () => {
    const media = fake("media");
    const second = fake("second");
    const asked: (string | null)[] = [];
    const registry = {
      media,
      forBucket: (name: string) => (name === "second" ? second : media),
      forLibrary: (l: { bucket: string | null }) => {
        asked.push(l.bucket);
        return l.bucket === "second" ? second : media;
      },
    };
    env = makeMediaEnv({ registry });
    const e = env;
    const w = await e.world("books/");
    const cookie = await e.cookieFor(w.listener);
    e.svc.libraries.setGrant({ libraryId: w.other.id, userId: w.listener.id, role: "listener" });
    // `world` creates the "other" book library; the first library lives in the second bucket.
    e.opened.sqlite.prepare("UPDATE libraries SET bucket = 'second' WHERE id = ?").run(w.lib.id);

    const inSecond = e.seed({
      libraryId: w.lib.id,
      sourceKey: "books/S/",
      title: "In second",
      files: [{ key: "books/S/a.mp3", size: 3, etag: "e1" }],
    });
    second.objects.set("books/S/a.mp3", Buffer.from("two"));
    const inMedia = e.seed({
      libraryId: w.other.id,
      sourceKey: "other/M/",
      title: "In media",
      files: [{ key: "other/M/a.mp3", size: 3, etag: "e2" }],
    });
    media.objects.set("other/M/a.mp3", Buffer.from("one"));

    const s1 = (await e.api.get(`/api/items/${inSecond.itemId}/stream`, { cookie })).json();
    expect(s1.files[0].url).toContain("https://second.test/");
    const s2 = (await e.api.get(`/api/items/${inMedia.itemId}/stream`, { cookie })).json();
    expect(s2.files[0].url).toContain("https://media.test/");

    const d1 = await e.api.get(
      `/api/items/${inSecond.itemId}/files/${inSecond.fileIds[0]}/download`,
      { cookie },
    );
    expect(d1.statusCode).toBe(200);
    expect(d1.body).toBe("two");
    expect(second.gets).toEqual(["books/S/a.mp3"]);
    expect(media.gets).toEqual([]);
    const d2 = await e.api.get(
      `/api/items/${inMedia.itemId}/files/${inMedia.fileIds[0]}/download`,
      { cookie },
    );
    expect(d2.body).toBe("one");
    expect(media.gets).toEqual(["other/M/a.mp3"]);

    // Music: a library in the second bucket.
    const music = e.svc.libraries.create({ name: "Tunes", kind: "music", prefix: "tunes/" });
    e.opened.sqlite.prepare("UPDATE libraries SET bucket = 'second' WHERE id = ?").run(music.id);
    e.svc.libraries.setGrant({ libraryId: music.id, userId: w.listener.id, role: "listener" });
    const album = seedAlbum(e, {
      libraryId: music.id,
      title: "Alb",
      albumArtist: "Art",
      prefix: "tunes/",
      tracks: [{ title: "T1" }],
    });
    const track = (await e.api.get(`/api/tracks/${album.trackIds[0]}/stream`, { cookie })).json();
    expect(track.url).toContain("https://second.test/");
    const batch = (
      await e.api.post("/api/tracks/streams", { trackIds: [album.trackIds[0]] }, { cookie })
    ).json();
    expect(batch.tracks[0].url).toContain("https://second.test/");
    expect(asked).toContain("second");
    expect(asked).toContain(null);
  });
});
