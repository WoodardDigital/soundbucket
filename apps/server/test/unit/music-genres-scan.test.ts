import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { TAGS_VERSION } from "../../src/scan/music-tags.js";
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
  dir = mkdtempSync(join(tmpdir(), "sb-genre-scan-"));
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

const genresOf = (title: string): string[] =>
  rows<{ name: string }>(
    `SELECT g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id JOIN tracks t ON t.id = tg.track_id WHERE t.title = '${title}' ORDER BY tg.idx`,
  ).map((r) => r.name);

function album() {
  put("Band/Record/01 One.mp3", {
    title: "One",
    artist: "Band",
    album: "Record",
    track: "1",
    genre: "Rock; (17)",
  });
  put("Band/Record/02 Two.mp3", {
    title: "Two",
    artist: "Band",
    album: "Record",
    track: "2",
    genre: "rock/Pop",
  });
  put("Band/Record/03 Three.mp3", {
    title: "Three",
    artist: "Band",
    album: "Record",
    track: "3",
  });
}

describe("scan writes genres", () => {
  it("stores genres per track in tag order, one genre row per library and name", async () => {
    album();
    await scan();
    expect(genresOf("One")).toEqual(["Rock"]);
    expect(genresOf("Two")).toEqual(["rock", "Pop"].map((n) => (n === "rock" ? "Rock" : n)));
    expect(genresOf("Three")).toEqual([]);
    // `Rock` and `rock` are one genre (the first spelling seen is the display name).
    expect(rows("SELECT name FROM genres ORDER BY norm_name")).toEqual([
      { name: "Pop" },
      { name: "Rock" },
    ]);
    expect(
      rows<{ v: number }>("SELECT DISTINCT tags_version AS v FROM tracks").map((r) => r.v),
    ).toEqual([TAGS_VERSION]);
  });

  it("updates a changed file's genres and prunes genres no track has any more", async () => {
    album();
    await scan();
    const before = rows<{ id: string }>("SELECT id FROM tracks ORDER BY title").map((r) => r.id);
    put(
      "Band/Record/02 Two.mp3",
      {
        title: "Two",
        artist: "Band",
        album: "Record",
        track: "2",
        genre: "Jazz",
      },
      "e2",
    );
    await scan();
    expect(genresOf("Two")).toEqual(["Jazz"]);
    // `Pop` was only on track Two: gone. Track ids are unchanged.
    expect(rows("SELECT name FROM genres ORDER BY norm_name")).toEqual([
      { name: "Jazz" },
      { name: "Rock" },
    ]);
    expect(rows<{ id: string }>("SELECT id FROM tracks ORDER BY title").map((r) => r.id)).toEqual(
      before,
    );
  });

  it("prunes a genre when its only track is purged, and cascades with the library", async () => {
    album();
    put("Solo/Single/01 Solo.mp3", {
      title: "Solo",
      artist: "Solo",
      album: "Single",
      genre: "Folk",
    });
    await scan();
    expect(rows("SELECT name FROM genres WHERE name = 'Folk'")).toHaveLength(1);
    objects.delete(`${PREFIX}Solo/Single/01 Solo.mp3`);
    await scan(); // marked missing
    await scan(); // past the grace period: purged
    expect(rows("SELECT name FROM genres WHERE name = 'Folk'")).toEqual([]);
    expect(
      rows(
        "SELECT 1 FROM track_genres tg WHERE NOT EXISTS (SELECT 1 FROM tracks t WHERE t.id = tg.track_id)",
      ),
    ).toEqual([]);
    // Deleting a track or a genre cascades to the link rows.
    opened.sqlite.prepare("DELETE FROM tracks WHERE title = 'One'").run();
    expect(genresOf("One")).toEqual([]);
    opened.sqlite.prepare("DELETE FROM genres").run();
    expect(rows("SELECT 1 FROM track_genres")).toEqual([]);
  });
});

describe("backfill for tracks scanned before genres existed", () => {
  /** Put the database into the state an older version left: no genre rows, tracks on version 1. */
  function downgrade() {
    opened.sqlite.exec(
      "DELETE FROM track_genres; DELETE FROM genres; UPDATE tracks SET tags_version = 1",
    );
  }

  it("re-probes those tracks once, adds only genres, and leaves ids, albums, plays and playlists alone", async () => {
    album();
    await scan();
    downgrade();
    const snapshot = () => ({
      tracks: rows(
        "SELECT id, library_id, album_item_id, file_id, disc, number, title, sort_title, duration_ms, mbid_recording, added_at FROM tracks ORDER BY id",
      ),
      items: rows("SELECT * FROM items ORDER BY id"),
      albums: rows("SELECT * FROM albums ORDER BY item_id"),
      artists: rows("SELECT * FROM artists ORDER BY id"),
      files: rows("SELECT * FROM files ORDER BY id"),
      search: rows(
        "SELECT entity_type, entity_id, title, artist, album FROM music_search ORDER BY entity_id",
      ),
    });
    const trackIds = rows<{ id: string }>("SELECT id FROM tracks ORDER BY title").map((r) => r.id);
    // A user, a playlist and a play that point at the tracks.
    opened.sqlite.exec(
      `INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('u1', 'u', 'x', 0, 1, 1, 1)`,
    );
    opened.sqlite
      .prepare(
        "INSERT INTO playlists (id, user_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Mine', 1, 1)",
      )
      .run();
    for (const [i, id] of trackIds.entries()) {
      opened.sqlite
        .prepare(
          "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES ('p1', ?, ?, 1)",
        )
        .run(id, i);
    }
    opened.sqlite
      .prepare(
        "INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms) VALUES ('u1', 'track', ?, 1, 40000)",
      )
      .run(trackIds[0]);
    const before = snapshot();
    const playlistBefore = rows("SELECT * FROM playlist_tracks ORDER BY position");
    const historyBefore = rows("SELECT * FROM play_history");

    probed.length = 0;
    await scan();
    // One probe per track (headers only), no folder rewrite.
    expect(probed.sort()).toEqual(
      [
        `${PREFIX}Band/Record/01 One.mp3`,
        `${PREFIX}Band/Record/02 Two.mp3`,
        `${PREFIX}Band/Record/03 Three.mp3`,
      ].sort(),
    );
    expect(genresOf("One")).toEqual(["Rock"]);
    expect(genresOf("Two")).toEqual(["Rock", "Pop"]);
    expect(genresOf("Three")).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(rows("SELECT * FROM playlist_tracks ORDER BY position")).toEqual(playlistBefore);
    expect(rows("SELECT * FROM play_history")).toEqual(historyBefore);
    expect(
      rows<{ v: number }>("SELECT DISTINCT tags_version AS v FROM tracks").map((r) => r.v),
    ).toEqual([TAGS_VERSION]);

    // Done once: the next scan reads nothing.
    probed.length = 0;
    await scan();
    expect(probed).toEqual([]);
  });

  it("keeps a track whose probe failed on the old version and retries it next scan", async () => {
    album();
    await scan();
    downgrade();
    const bad = `${PREFIX}Band/Record/02 Two.mp3`;
    failing.add(bad);
    const res = await scan();
    expect(res.warnings.join("\n")).toMatch(/could not be re-read for 1 file/);
    expect(genresOf("One")).toEqual(["Rock"]);
    expect(genresOf("Two")).toEqual([]);
    expect(
      rows<{ title: string; v: number }>(
        "SELECT title, tags_version AS v FROM tracks ORDER BY title",
      ),
    ).toEqual([
      { title: "One", v: TAGS_VERSION },
      { title: "Three", v: TAGS_VERSION },
      { title: "Two", v: 1 },
    ]);
    failing.clear();
    probed.length = 0;
    await scan();
    expect(probed).toEqual([bad]);
    expect(genresOf("Two")).toEqual(["Rock", "Pop"]);
  });

  it("does not read tracks outside a scoped scan, nor files that are gone", async () => {
    album();
    put("Other/Disc/01 Far.mp3", { title: "Far", artist: "Other", album: "Disc", genre: "Folk" });
    await scan();
    downgrade();
    probed.length = 0;
    clock += 10_000;
    const res = await scanner().scan(
      { id: LIB, name: "Music", kind: "music", prefix: PREFIX },
      { runId: "scoped", full: false, force: false, scope: ["Other/"] },
    );
    expect(res.ok).toBe(true);
    expect(probed).toEqual([`${PREFIX}Other/Disc/01 Far.mp3`]);
    expect(genresOf("Far")).toEqual(["Folk"]);
    expect(genresOf("One")).toEqual([]);
  });
});

describe("MusicBrainz genres as a fallback for untagged files", () => {
  const flags = () =>
    Object.fromEntries(
      rows<{ title: string; h: number }>("SELECT title, has_tag_genres AS h FROM tracks").map(
        (r) => [r.title, r.h],
      ),
    );
  const setMb = (g: string[] | null) =>
    opened.sqlite
      .prepare("UPDATE albums SET mb_genres = ?")
      .run(g === null ? null : JSON.stringify(g));
  const three = (extra: Record<string, string> = {}, etag = "e1") =>
    put(
      "Band/Record/03 Three.mp3",
      { title: "Three", artist: "Band", album: "Record", track: "3", ...extra },
      etag,
    );

  it("flags tagged tracks and leaves untagged ones without genres until MusicBrainz has some", async () => {
    album();
    await scan();
    expect(flags()).toEqual({ One: 1, Two: 1, Three: 0 });
    expect(genresOf("Three")).toEqual([]);
  });

  it("a rescan keeps the album's MusicBrainz genres on untagged files and never overwrites mb_genres", async () => {
    album();
    await scan();
    setMb(["Art Rock", "Psychedelic Rock"]);
    three({}, "e2");
    await scan();
    expect(genresOf("Three")).toEqual(["Art Rock", "Psychedelic Rock"]);
    expect(genresOf("One")).toEqual(["Rock"]);
    expect(flags()).toEqual({ One: 1, Two: 1, Three: 0 });
    expect(rows("SELECT mb_genres FROM albums")).toEqual([
      { mb_genres: JSON.stringify(["Art Rock", "Psychedelic Rock"]) },
    ]);
  });

  it("a file that gains a genre tag switches to tag genres, and back when the tag is removed", async () => {
    album();
    await scan();
    setMb(["Art Rock"]);
    three({}, "e2");
    await scan();
    three({ genre: "Jazz" }, "e3");
    await scan();
    expect(genresOf("Three")).toEqual(["Jazz"]);
    expect(flags().Three).toBe(1);
    three({}, "e4");
    await scan();
    expect(genresOf("Three")).toEqual(["Art Rock"]);
    expect(flags().Three).toBe(0);
  });

  it("the tags backfill pass does the same", async () => {
    album();
    await scan();
    setMb(["Art Rock"]);
    opened.sqlite.exec(
      "DELETE FROM track_genres; DELETE FROM genres; UPDATE tracks SET tags_version = 1, has_tag_genres = 0",
    );
    await scan();
    expect(genresOf("Three")).toEqual(["Art Rock"]);
    expect(genresOf("One")).toEqual(["Rock"]);
    expect(flags()).toEqual({ One: 1, Two: 1, Three: 0 });
  });
});

describe("migration 0015 on an existing database", () => {
  it("adds mb_genres and marks tracks that already have genres as tag-genred", () => {
    const before = join(dir, "before-0015");
    cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
    const journalPath = join(before, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((e) => e.tag < "0015");
    writeFileSync(journalPath, JSON.stringify(journal));

    const old = openDatabase(join(dir, "old15.db"));
    migrate(old.db, before);
    old.sqlite.exec(
      `INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('l', 'L', 'music', 'm/', 1, 1);
       INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES ('a', 'l', 'A', 'a', 'a', 1);
       INSERT INTO items (id, library_id, kind, source_key, title, sort_title, fingerprint, added_at, updated_at) VALUES ('i', 'l', 'album', 'm/A/', 'T', 't', 'f', 1, 1);
       INSERT INTO albums (item_id, album_artist_id) VALUES ('i', 'a');
       INSERT INTO files (id, library_id, key, size, probe_status, first_seen_at) VALUES ('f1', 'l', 'm/A/1.mp3', 1, 'ok', 1), ('f2', 'l', 'm/A/2.mp3', 1, 'ok', 1);
       INSERT INTO tracks (id, library_id, album_item_id, file_id, title, sort_title, duration_ms, added_at) VALUES ('t1', 'l', 'i', 'f1', 'Tagged', 'a', 1, 1), ('t2', 'l', 'i', 'f2', 'Bare', 'b', 1, 1);
       INSERT INTO genres (id, library_id, name, norm_name) VALUES ('g', 'l', 'Rock', 'rock');
       INSERT INTO track_genres (track_id, genre_id, idx) VALUES ('t1', 'g', 0);`,
    );
    migrate(old.db);
    expect(
      old.sqlite.prepare("SELECT id, has_tag_genres AS h FROM tracks ORDER BY id").all(),
    ).toEqual([
      { id: "t1", h: 1 },
      { id: "t2", h: 0 },
    ]);
    expect(old.sqlite.prepare("SELECT mb_genres FROM albums").get()).toEqual({ mb_genres: null });
    old.close();
  });
});

describe("migration 0014 on an existing database", () => {
  it("adds genres and keeps existing tracks on tags version 1", () => {
    // A copy of the migrations folder whose journal stops before 0014: the database as released.
    const before = join(dir, "before-0014");
    cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
    const journalPath = join(before, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((e) => e.tag < "0014");
    writeFileSync(journalPath, JSON.stringify(journal));

    const old = openDatabase(join(dir, "old.db"));
    migrate(old.db, before);
    expect(old.sqlite.prepare("PRAGMA table_info(tracks)").all()).not.toContainEqual(
      expect.objectContaining({ name: "tags_version" }),
    );
    old.sqlite.exec(
      `INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('l', 'L', 'music', 'm/', 1, 1)`,
    );
    old.sqlite.exec(
      `INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES ('a', 'l', 'A', 'a', 'a', 1);
       INSERT INTO items (id, library_id, kind, source_key, title, sort_title, fingerprint, added_at, updated_at) VALUES ('i', 'l', 'album', 'm/A/', 'T', 't', 'f', 1, 1);
       INSERT INTO albums (item_id, album_artist_id) VALUES ('i', 'a');
       INSERT INTO files (id, library_id, key, size, probe_status, first_seen_at) VALUES ('f', 'l', 'm/A/1.mp3', 1, 'ok', 1);
       INSERT INTO tracks (id, library_id, album_item_id, file_id, title, sort_title, duration_ms, added_at) VALUES ('t', 'l', 'i', 'f', 'T', 't', 1, 1);`,
    );
    migrate(old.db);
    expect(old.sqlite.prepare("SELECT id, tags_version FROM tracks").all()).toEqual([
      { id: "t", tags_version: 1 },
    ]);
    expect(old.sqlite.prepare("SELECT count(*) AS n FROM genres").get()).toEqual({ n: 0 });
    expect(old.sqlite.prepare("SELECT count(*) AS n FROM track_genres").get()).toEqual({ n: 0 });
    old.close();
  });
});
