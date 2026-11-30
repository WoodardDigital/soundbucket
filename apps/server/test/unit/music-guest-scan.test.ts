import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { ALBUM_VISIBLE } from "../../src/music/visibility.js";
import type { ProbeOutcome } from "../../src/scan/probe.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";

const LIB = "lib-1";
const PREFIX = "music/";

interface Obj {
  size: number;
  etag: string;
  tags: Record<string, string>;
}

let dir: string;
let opened: OpenedDb;
let objects: Map<string, Obj>;
let probed: string[];
/** Keys whose probe fails. */
let failing: Set<string>;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-guest-scan-"));
  opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
  opened.db.run(
    sql`INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES (${LIB}, 'Music', 'music', ${PREFIX}, 1, 1)`,
  );
  objects = new Map();
  probed = [];
  failing = new Set();
  clock = 1_000_000;
});
afterEach(() => {
  opened.close();
  rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, tags: Record<string, string>, etag = "e1") =>
  objects.set(PREFIX + rel, { size: 1000 + rel.length, etag, tags });

const store = {
  async *list(prefix: string) {
    for (const [key, o] of objects) {
      if (key.startsWith(prefix))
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
  probed.push(key);
  const o = objects.get(key);
  if (!o || failing.has(key)) return { ok: false, error: "boom" };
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

const scanner = () =>
  new MusicScanner({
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
  });

async function scan(full = false) {
  clock += 10_000;
  const res = await scanner().scan(
    { id: LIB, name: "Music", kind: "music", prefix: PREFIX },
    { runId: `run-${clock}`, full, force: false },
  );
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res;
}

const rows = <T>(q: string): T[] => opened.sqlite.prepare(q).all() as T[];

const visibleAlbums = (): string[] =>
  opened.db
    .all<{ t: string }>(
      sql`SELECT items.title AS t FROM items WHERE ${ALBUM_VISIBLE} ORDER BY items.id`,
    )
    .map((r) => r.t);
const trackIdsOf = (): Record<string, string> =>
  Object.fromEntries(
    rows<{ id: string; title: string }>("SELECT id, title FROM tracks").map((r) => [r.title, r.id]),
  );
const albumOfTrack = (title: string) =>
  rows<{ id: string; origin: string | null }>(
    `SELECT t.album_item_id AS id, t.origin_item_id AS origin FROM tracks t WHERE t.title = '${title}'`,
  )[0];
const ordered = (albumId: string) =>
  rows<{ title: string }>(
    `SELECT title FROM tracks WHERE album_item_id = '${albumId}' ORDER BY disc, number, title, id`,
  ).map((r) => r.title);
const search = (type: string) =>
  rows<{ entity_id: string; album: string }>(
    `SELECT entity_id, album FROM music_search WHERE entity_type = '${type}'`,
  );
const searchDump = () =>
  JSON.stringify(
    rows(
      "SELECT entity_type, entity_id, title, artist, album FROM music_search ORDER BY entity_type, entity_id",
    ),
  );
const trackState = () =>
  JSON.stringify(rows("SELECT id, album_item_id, origin_item_id FROM tracks ORDER BY id"));

const GUEST = "The Piano Guys, Lexi Walker";
const tags = (title: string, n: string, aa: string, artist = aa, extra = {}) => ({
  title,
  track: n,
  album: "Christmas Together",
  albumartist: aa,
  artist,
  date: "2017",
  ...extra,
});
const MAIN_DIR = "Shared/The Piano Guys/Christmas Together/";

function christmas() {
  put(`${MAIN_DIR}01 A.mp3`, tags("A", "1", "The Piano Guys"));
  put(`${MAIN_DIR}03 C.mp3`, tags("C", "3", "The Piano Guys"));
  put(
    `Shared/${GUEST}/Christmas Together/02 B.mp3`,
    tags("B", "2", GUEST, GUEST, { date: "2018" }),
  );
  put(
    "Shared/The Piano Guys, Plácido Domingo/Christmas Together/04 D.mp3",
    tags("D", "4", "The Piano Guys, Plácido Domingo"),
  );
  // Same guest credit, different album title: stays its own album.
  put(`Shared/${GUEST}/Other/01 X.mp3`, { ...tags("X", "1", GUEST), album: "Other" });
}

const mainEntries = () =>
  [...objects.entries()].filter(([k]) => k.includes(`/${MAIN_DIR.slice("Shared/".length)}`));

describe("guest albums fold into the main album", () => {
  it("folds on the first scan: one album, tracks in order, guests invisible", async () => {
    christmas();
    await scan();
    expect(visibleAlbums().sort()).toEqual(["Christmas Together", "Other"]);
    const a = albumOfTrack("A");
    expect(albumOfTrack("B")?.id).toBe(a?.id);
    expect(albumOfTrack("D")?.id).toBe(a?.id);
    expect(albumOfTrack("X")?.id).not.toBe(a?.id);
    expect(ordered(a?.id as string)).toEqual(["A", "B", "C", "D"]);
    expect(albumOfTrack("B")?.origin).not.toBeNull();
    expect(albumOfTrack("A")?.origin).toBeNull();
    expect(search("album")).toHaveLength(2);
    expect(search("track").filter((r) => r.album === "Christmas Together")).toHaveLength(4);
    // Track credits keep the guest.
    expect(
      rows<{ n: string }>(
        "SELECT a.name AS n FROM track_artists ta JOIN artists a ON a.id = ta.artist_id JOIN tracks t ON t.id = ta.track_id WHERE t.title = 'B'",
      ),
    ).toEqual([{ n: GUEST }]);
  });

  it("is idempotent: no churn, same search index, no re-probe of unchanged files", async () => {
    christmas();
    await scan();
    const ids = trackIdsOf();
    const state = trackState();
    const index = searchDump();
    await scan();
    expect(trackState()).toBe(state);
    expect(searchDump()).toBe(index);
    probed = [];
    await scan();
    expect(probed).toEqual([]);
    // A full rescan rewrites every folder; the fold and the index come out the same.
    await scan(true);
    expect(trackIdsOf()).toEqual(ids);
    expect(trackState()).toBe(state);
    expect(searchDump()).toBe(index);
    expect(rows("SELECT count(*) AS n FROM items")).toEqual([{ n: 4 }]);
    expect(visibleAlbums()).toHaveLength(2);
  });

  it("a changed guest file stays folded and a new guest file joins", async () => {
    christmas();
    await scan();
    const ids = trackIdsOf();
    put(`Shared/${GUEST}/Christmas Together/02 B.mp3`, tags("B", "2", GUEST), "e2");
    put(`Shared/${GUEST}/Christmas Together/05 E.mp3`, tags("E", "5", GUEST));
    await scan();
    expect(trackIdsOf().B).toBe(ids.B);
    expect(ordered(albumOfTrack("A")?.id as string)).toEqual(["A", "B", "C", "D", "E"]);
    expect(visibleAlbums().sort()).toEqual(["Christmas Together", "Other"]);
    expect(search("album")).toHaveLength(2);
  });

  it("un-merges when the main album disappears and re-merges when it returns", async () => {
    christmas();
    await scan();
    const ids = trackIdsOf();
    const saved = mainEntries();
    expect(saved).toHaveLength(2);
    for (const [k] of saved) objects.delete(k);
    await scan();
    // Missing files are inside the grace period: the main album is not visible any more.
    expect(visibleAlbums().sort()).toEqual(["Christmas Together", "Christmas Together", "Other"]);
    expect(albumOfTrack("B")?.origin).toBeNull();
    expect(albumOfTrack("B")?.id).not.toBe(albumOfTrack("D")?.id);
    expect(search("album")).toHaveLength(4); // the invisible main album keeps its row
    // Past the grace period the main album is purged; the guests stay as their own albums.
    clock += 10_000;
    await scan();
    expect(rows("SELECT title FROM tracks ORDER BY title")).toEqual([
      { title: "B" },
      { title: "D" },
      { title: "X" },
    ]);
    expect(trackIdsOf().B).toBe(ids.B);
    expect(visibleAlbums()).toHaveLength(3);
    // The main album comes back: the guests fold again, with their ids intact.
    for (const [k, o] of saved) objects.set(k, o);
    await scan();
    expect(visibleAlbums().sort()).toEqual(["Christmas Together", "Other"]);
    expect(albumOfTrack("B")?.id).toBe(albumOfTrack("A")?.id);
    expect(trackIdsOf().B).toBe(ids.B);
  });

  it("keeps a like on a guest track working across the merge", async () => {
    opened.db.run(
      sql`INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('U1', 'alice_sb', 'x', 0, 1, 1, 1)`,
    );
    christmas();
    const saved = mainEntries();
    for (const [k] of saved) objects.delete(k);
    await scan();
    expect(visibleAlbums()).toHaveLength(3);
    const b = trackIdsOf().B as string;
    opened.db.run(
      sql`INSERT INTO track_likes (user_id, track_id, liked_at) VALUES ('U1', ${b}, 1)`,
    );
    for (const [k, o] of saved) objects.set(k, o);
    await scan();
    expect(trackIdsOf().B).toBe(b);
    expect(
      rows<{ album: string; title: string }>(
        "SELECT i.title AS album, t.title FROM track_likes l JOIN tracks t ON t.id = l.track_id JOIN items i ON i.id = t.album_item_id",
      ),
    ).toEqual([{ album: "Christmas Together", title: "B" }]);
    expect(albumOfTrack("B")?.id).toBe(albumOfTrack("A")?.id);
    expect(visibleAlbums()).toHaveLength(2);
  });
});
