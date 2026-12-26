import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import type { ProbeOutcome } from "../../src/scan/probe.js";
import { assertOpen } from "../../src/scan/scanner.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";

/** C1/C2: the music write phase yields between album transactions and rewrites search rows once. */

const LIB = "lib-1";
const PREFIX = "music/";

let dir: string;
let opened: OpenedDb;
let objects: Map<string, { size: number; etag: string; tags: Record<string, string> }>;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-write-phase-"));
  opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
  opened.db.run(
    sql`INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES (${LIB}, 'Music', 'music', ${PREFIX}, 1, 1)`,
  );
  objects = new Map();
  clock = 1_000_000;
});
afterEach(() => {
  if (opened.sqlite.open) opened.close();
  rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, tags: Record<string, string>, etag = "e1") =>
  objects.set(PREFIX + rel, { size: 1000 + rel.length, etag, tags });

const store = {
  async *list(prefix: string) {
    for (const [key, o] of objects)
      if (key.startsWith(prefix))
        yield { key, size: o.size, etag: `"${o.etag}"`, lastModified: new Date(5) };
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

const scan = (full = false) => {
  clock += 10_000;
  return new MusicScanner({
    db: opened.db,
    store: store as never,
    settings: {
      probeConcurrency: 2,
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
    } as never,
    now: () => clock,
    probeFile,
  }).scan(
    { id: LIB, name: "Music", kind: "music", prefix: PREFIX },
    { runId: `run-${clock}`, full, force: false },
  );
};

const rows = <T>(q: string): T[] => opened.sqlite.prepare(q).all() as T[];

const tags = (album: string, title: string, n: string, artist: string, albumartist = artist) => ({
  album,
  title,
  track: n,
  artist,
  albumartist,
});

function threeAlbums() {
  for (const [i, a] of ["One", "Two", "Three"].entries()) {
    put(`Band ${i}/${a}/01.mp3`, tags(a, `${a} A`, "1", `Band ${i}`));
    put(`Band ${i}/${a}/02.mp3`, tags(a, `${a} B`, "2", `Band ${i}; Guest ${i}`, `Band ${i}`));
  }
}

/** Search rows must mirror the entities exactly: one per album, track and credited artist. */
function expectSearchInStep() {
  const search = rows<{ entity_type: string; entity_id: string }>(
    "SELECT entity_type, entity_id FROM music_search ORDER BY entity_type, entity_id",
  );
  const want = [
    ...rows<{ id: string }>(
      "SELECT item_id AS id FROM albums JOIN items ON items.id = albums.item_id",
    ).map((r) => ({ entity_type: "album", entity_id: r.id })),
    ...rows<{ id: string }>("SELECT id FROM artists").map((r) => ({
      entity_type: "artist",
      entity_id: r.id,
    })),
    ...rows<{ id: string }>("SELECT id FROM tracks").map((r) => ({
      entity_type: "track",
      entity_id: r.id,
    })),
  ].sort((x, y) =>
    `${x.entity_type}${x.entity_id}`.localeCompare(`${y.entity_type}${y.entity_id}`),
  );
  expect(search).toEqual(want);
}

describe("music write phase", () => {
  it("gives the event loop a turn between album transactions", async () => {
    threeAlbums();
    // Record which event-loop turn each album row is written in.
    let turn = 0;
    let ticking = true;
    const tick = () => {
      turn++;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    const writtenAt: number[] = [];
    opened.sqlite.function("sb_mark", () => {
      writtenAt.push(turn);
      return null;
    });
    opened.sqlite.exec(
      "CREATE TEMP TRIGGER mark_album AFTER INSERT ON albums BEGIN SELECT sb_mark(); END",
    );
    const res = await scan();
    ticking = false;
    expect(res.ok).toBe(true);
    expect(writtenAt).toHaveLength(3);
    expect(new Set(writtenAt).size).toBe(3);
  });

  it("stops the write phase once the database has been closed (shutdown between commits)", async () => {
    threeAlbums();
    let closing = false;
    opened.sqlite.function("sb_mark", () => {
      if (!closing) {
        closing = true;
        setImmediate(() => opened.close());
      }
      return null;
    });
    opened.sqlite.exec(
      "CREATE TEMP TRIGGER mark_album AFTER INSERT ON albums BEGIN SELECT sb_mark(); END",
    );
    const res = await scan();
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toMatch(/database closed during the scan write phase/);
  });

  it("assertOpen passes on an open database and throws on a closed one", () => {
    expect(() => assertOpen(opened.db)).not.toThrow();
    opened.close();
    expect(() => assertOpen(opened.db)).toThrow(/database closed/);
  });

  it("keeps search rows in step across first scan, retag and forced rewrite", async () => {
    threeAlbums();
    expect((await scan()).ok).toBe(true);
    expectSearchInStep();
    expect(rows("SELECT 1 FROM music_search")).toHaveLength(3 + 6 + 6);

    // Retag one album: new title and a different guest; the old guest artist goes away.
    put("Band 0/One/01.mp3", tags("Uno", "Uno A", "1", "Band 0"), "e2");
    put("Band 0/One/02.mp3", tags("Uno", "Uno B", "2", "Band 0; Other Guest", "Band 0"), "e2");
    expect((await scan()).ok).toBe(true);
    expectSearchInStep();
    expect(
      rows<{ title: string }>(
        "SELECT title FROM music_search WHERE entity_type = 'artist' ORDER BY title",
      ).map((r) => r.title),
    ).toEqual(["Band 0", "Band 1", "Band 2", "Guest 1", "Guest 2", "Other Guest"]);
    expect(
      rows<{ album: string }>(
        "SELECT DISTINCT album FROM music_search WHERE entity_type = 'track' ORDER BY album",
      ).map((r) => r.album),
    ).toEqual(["Three", "Two", "Uno"]);

    // A full scan rewrites every album: still exactly one row per entity.
    expect((await scan(true)).ok).toBe(true);
    expectSearchInStep();
  });

  it("stores each track's first credited artist sort name and follows retags", async () => {
    put("The Band/Album/01.mp3", tags("Album", "Song", "1", "The Band; Zed"), "e1");
    expect((await scan()).ok).toBe(true);
    const sortOf = () =>
      rows<{ s: string | null; want: string | null }>(
        `SELECT t.first_artist_sort AS s, (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = t.id ORDER BY ta.idx LIMIT 1) AS want FROM tracks t`,
      );
    const [first] = sortOf();
    expect(first?.s).toBeTruthy();
    expect(first?.s).toBe(first?.want);
    put("The Band/Album/01.mp3", tags("Album", "Song", "1", "Abba; The Band"), "e2");
    expect((await scan()).ok).toBe(true);
    const [after] = sortOf();
    expect(after?.s).toBe(after?.want);
    expect(after?.s).not.toBe(first?.s);
  });

  it("leaves a track's credits alone when a rescan finds the same artists", async () => {
    put("The Band/Album/01.mp3", tags("Album", "Song", "1", "The Band; Zed"), "e1");
    expect((await scan()).ok).toBe(true);
    const credits = () =>
      rows<{ r: number; artist_id: string; idx: number }>(
        "SELECT rowid AS r, artist_id, idx FROM track_artists ORDER BY idx",
      );
    const before = credits();
    expect(before).toHaveLength(2);
    expect((await scan(true)).ok).toBe(true); // a forced rewrite of every album
    expect(credits()).toEqual(before); // same rows: nothing was deleted and inserted again
  });
});
