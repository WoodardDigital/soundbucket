import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import type { ProbeOutcome } from "../../src/scan/probe.js";
import { cancelPurgeHolds, listPurgeHolds, releasePurgeHolds } from "../../src/scan/purge-hold.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";

/** H3: a run that marks a large share of the library missing keeps those files until an admin decides. */

const LIB = "lib-1";
const PREFIX = "music/";
const N = 200;

let dir: string;
let opened: OpenedDb;
let objects: Map<string, { size: number; etag: string; tags: Record<string, string> }>;
let clock: number;
let failListingAfter: number | null;
let heldMetric: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-purge-hold-"));
  opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
  opened.db.run(
    sql`INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES (${LIB}, 'Music', 'music', ${PREFIX}, 1, 1)`,
  );
  objects = new Map();
  clock = 1_000_000;
  failListingAfter = null;
  heldMetric = 0;
  for (let i = 0; i < N; i++) {
    objects.set(`${PREFIX}Band ${i}/Album ${i}/01.mp3`, {
      size: 1000 + i,
      etag: "e1",
      tags: { album: `Album ${i}`, title: `Song ${i}`, track: "1", artist: `Band ${i}` },
    });
  }
});
afterEach(() => {
  if (opened.sqlite.open) opened.close();
  rmSync(dir, { recursive: true, force: true });
});

const store = {
  async *list(prefix: string) {
    let n = 0;
    for (const [key, o] of objects) {
      if (!key.startsWith(prefix)) continue;
      if (failListingAfter !== null && n++ >= failListingAfter)
        throw new Error("listing timed out");
      yield { key, size: o.size, etag: `"${o.etag}"`, lastModified: new Date(5) };
    }
  },
  async getBytes() {
    return null;
  },
  async presignGet() {
    return "https://x.test/y";
  },
};

const probeFile = async (key: string): Promise<ProbeOutcome> => {
  const o = objects.get(key);
  if (!o) return { ok: false, error: "gone" };
  return {
    ok: true,
    result: {
      durationMs: 60_000,
      bitrate: 128_000,
      codec: "mp3",
      sampleRate: 44_100,
      channels: 2,
      tags: o.tags,
      chapters: [],
      attachedPicStream: null,
    },
  };
};

const scan = () => {
  clock += 10_000; // past the 1 s grace period every time
  return new MusicScanner({
    db: opened.db,
    store: store as never,
    settings: {
      probeConcurrency: 4,
      probeTimeoutMs: 1000,
      missingGraceMs: 1000,
      ffprobePath: "ffprobe",
      ffmpegPath: "ffmpeg",
      artDir: join(dir, "art"),
      version: "test",
    },
    logger: createSilentLogger(),
    metrics: {
      probeDuration: { observe: () => undefined },
      scanFiles: { inc: () => undefined },
      scanRelinked: { inc: () => undefined },
      scanPurgeHeld: { inc: () => heldMetric++ },
    } as never,
    now: () => clock,
    probeFile,
  }).scan(
    { id: LIB, name: "Music", kind: "music", prefix: PREFIX },
    { runId: `run-${clock}`, full: false, force: false },
  );
};

const count = (q: string) => (opened.sqlite.prepare(q).get() as { n: number }).n;
const fileCount = () => count("SELECT count(*) AS n FROM files");
const missingCount = () => count("SELECT count(*) AS n FROM files WHERE missing_since IS NOT NULL");

const removeFiles = (n: number) => {
  for (const key of [...objects.keys()].slice(0, n)) objects.delete(key);
};

describe("large purge hold", () => {
  it("keeps files from a run that lost 30% of the library, and warns", async () => {
    expect((await scan()).ok).toBe(true);
    expect(fileCount()).toBe(N);
    removeFiles(60);
    const marked = await scan();
    expect(marked.ok).toBe(true);
    expect(marked.warnings.join(" ")).toMatch(/purge of 60 missing files held/);
    expect(heldMetric).toBe(1);
    // Later scans are past the grace period but the held batch stays.
    const later = await scan();
    expect(later.ok && later.counts.purged).toBe(0);
    expect(fileCount()).toBe(N);
    expect(missingCount()).toBe(60);
    expect(listPurgeHolds(opened.db, LIB)).toMatchObject([{ libraryId: LIB, count: 60 }]);
  });

  it("purges a held batch once an admin releases it, and play history survives", async () => {
    await scan();
    const track = opened.sqlite.prepare("SELECT id FROM tracks LIMIT 1").get() as { id: string };
    opened.sqlite.exec(
      "INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('U1','u1','x',0,1,1,1)",
    );
    // Drop the first 60 albums, including the track that has a play.
    objects = new Map();
    for (let i = 60; i < N; i++) {
      objects.set(`${PREFIX}Band ${i}/Album ${i}/01.mp3`, {
        size: 1000 + i,
        etag: "e1",
        tags: { album: `Album ${i}`, title: `Song ${i}`, track: "1", artist: `Band ${i}` },
      });
    }
    opened.sqlite
      .prepare(
        "INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms, title) VALUES ('U1', 'track', ?, 1, 1000, 'Song 0')",
      )
      .run(track.id);
    await scan();
    await scan();
    expect(fileCount()).toBe(N);
    expect(releasePurgeHolds(opened.db, LIB)).toBe(60);
    const after = await scan();
    expect(after.ok && after.counts.purged).toBe(60);
    expect(fileCount()).toBe(N - 60);
    expect(listPurgeHolds(opened.db)).toEqual([]);
    expect(count("SELECT count(*) AS n FROM play_history")).toBe(1);
  });

  it("cancel clears the missing flag of the held files", async () => {
    await scan();
    removeFiles(60);
    await scan();
    expect(cancelPurgeHolds(opened.db, LIB)).toBe(60);
    expect(missingCount()).toBe(0);
    expect(listPurgeHolds(opened.db)).toEqual([]);
  });

  it("drops a hold whose files came back", async () => {
    await scan();
    const gone = [...objects.entries()].slice(0, 60);
    removeFiles(60);
    await scan();
    for (const [k, v] of gone) objects.set(k, v);
    await scan();
    expect(missingCount()).toBe(0);
    expect(listPurgeHolds(opened.db)).toEqual([]);
  });

  it("purges a small deletion after the grace period with no admin action", async () => {
    await scan();
    removeFiles(10);
    await scan();
    expect(missingCount()).toBe(10);
    const later = await scan();
    expect(later.ok && later.counts.purged).toBe(10);
    expect(fileCount()).toBe(N - 10);
    expect(heldMetric).toBe(0);
    expect(listPurgeHolds(opened.db)).toEqual([]);
  });

  it("marks nothing missing when the listing fails part way", async () => {
    await scan();
    failListingAfter = 100; // half the library listed, then a timeout
    const res = await scan();
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toMatch(/listing failed/);
    expect(missingCount()).toBe(0);
    expect(fileCount()).toBe(N);
    expect(listPurgeHolds(opened.db)).toEqual([]);
  });
});
