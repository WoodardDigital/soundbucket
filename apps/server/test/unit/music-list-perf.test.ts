import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeMark, type Db, openDatabase } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, migrate } from "../../src/db/migrate.js";
import { createItemsService } from "../../src/items/service.js";
import { createPlaylistService, SMART_SUMMARY_CACHE_MS } from "../../src/music/playlists.js";
import { COUNT_CACHE_MS, createMusicService, type MusicScope } from "../../src/music/service.js";
import { type AuthEnv, makeAuthEnv } from "../helpers/auth-env.js";
import { seedAlbum } from "../helpers/music-seed.js";

/** C5/C7/C9 (optimization review): cheaper list counts, artist sort, smart summaries, sync pulls. */

/** Count `db.get` calls whose SQL mentions `needle` (the count query vs the change mark). */
function counting(db: Db, needle: string) {
  const calls = { n: 0 };
  const proxy = new Proxy(db, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== "get" && prop !== "all") return v;
      return (q: { queryChunks?: unknown[] }) => {
        if (JSON.stringify(q.queryChunks ?? "").includes(needle)) calls.n++;
        return (v as (q: unknown) => unknown).call(target, q);
      };
    },
  });
  return { db: proxy as Db, calls };
}

let env: AuthEnv;
let libraryId: string;
let scope: MusicScope;

beforeEach(() => {
  env = makeAuthEnv();
  libraryId = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" }).id;
  scope = { libraryIds: [libraryId], canDownload: () => true };
});
afterEach(() => env.cleanup());

describe("changeMark", () => {
  it("moves on a write by this connection and on a commit by another one", () => {
    const db = env.opened.db;
    const m0 = changeMark(db);
    expect(changeMark(db)).toBe(m0);
    db.run(sql`INSERT INTO app_settings (key, value) VALUES ('a', 'b')`);
    const m1 = changeMark(db);
    expect(m1).not.toBe(m0);
    const other = new Database(env.opened.sqlite.name);
    other.prepare("INSERT INTO app_settings (key, value) VALUES ('c', 'd')").run();
    other.close();
    expect(changeMark(db)).not.toBe(m1);
  });
});

describe("Songs total", () => {
  it("is reused while nothing changes and recounted after any write or the TTL", () => {
    const a = seedAlbum(env, {
      libraryId,
      tracks: [{ title: "a" }, { title: "b" }, { title: "c" }],
    });
    const { db, calls } = counting(env.opened.db, "count(*)");
    const music = createMusicService({ db, now: () => env.clock.t });
    const page = () => music.listTracks(scope, { limit: 2, offset: 0 }).total;
    expect(page()).toBe(3);
    expect(calls.n).toBe(1);
    expect(page()).toBe(3);
    expect(calls.n).toBe(1); // cached
    // Every page keeps `total` (the clients decide "no more pages" from it).
    expect(music.listTracks(scope, { limit: 2, offset: 2 })).toMatchObject({ total: 3 });
    // A hidden file is seen at once.
    env.opened.sqlite
      .prepare("UPDATE files SET missing_since = 1 WHERE id = ?")
      .run(a.fileIds[0] as string);
    expect(page()).toBe(2);
    expect(calls.n).toBe(2);
    // A write by another connection (a CLI, a restore) is seen too.
    const other = new Database(env.opened.sqlite.name);
    other.prepare("UPDATE files SET missing_since = NULL").run();
    other.close();
    expect(page()).toBe(3);
    expect(calls.n).toBe(3);
    env.clock.t += COUNT_CACHE_MS;
    expect(page()).toBe(3);
    expect(calls.n).toBe(4);
  });

  it("is per scope and per search", () => {
    seedAlbum(env, { libraryId, tracks: [{ title: "red song" }, { title: "blue song" }] });
    const other = env.svc.libraries.create({ name: "M2", kind: "music", prefix: "m2/" }).id;
    seedAlbum(env, { libraryId: other, tracks: [{ title: "green song" }] });
    const music = createMusicService({ db: env.opened.db });
    env.opened.db.run(
      sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) SELECT 'track', id, library_id, title, '', '' FROM tracks`,
    );
    const both = { ...scope, libraryIds: [libraryId, other] };
    expect(music.listTracks(scope, { limit: 1, offset: 0 }).total).toBe(2);
    expect(music.listTracks(both, { limit: 1, offset: 0 }).total).toBe(3);
    expect(music.listTracks(both, { limit: 1, offset: 0, q: "red" }).total).toBe(1);
    expect(music.listTracks(both, { limit: 1, offset: 0, q: "song" }).total).toBe(3);
  });
});

describe("Songs sorted by artist", () => {
  it("orders by the first credited artist's sort name, both directions", () => {
    const albums = ["Cee", "Ay", "Bee"].map((title) =>
      seedAlbum(env, { libraryId, title, tracks: [{ title: `${title} 1` }] }),
    );
    // Credit names whose sort order differs from the album order; a second credit never counts.
    const sortNames = ["c artist", "a artist", "b artist"];
    albums.forEach((al, i) => {
      env.opened.sqlite
        .prepare(
          "UPDATE artists SET sort_name = ? WHERE id = (SELECT artist_id FROM track_artists WHERE track_id = ?)",
        )
        .run(sortNames[i] as string, al.trackIds[0] as string);
    });
    const zz = env.opened.sqlite
      .prepare("SELECT artist_id AS id FROM track_artists WHERE track_id = ?")
      .get(albums[0]?.trackIds[0] as string) as { id: string };
    env.opened.sqlite
      .prepare("INSERT INTO track_artists (track_id, artist_id, idx) VALUES (?, ?, 1)")
      .run(albums[1]?.trackIds[0] as string, zz.id);
    const music = createMusicService({ db: env.opened.db });
    const titles = (order: "asc" | "desc") =>
      music
        .listTracks(scope, { limit: 10, offset: 0, sort: "artist", order })
        .tracks.map((t) => t.title);
    expect(titles("asc")).toEqual(["Ay 1", "Bee 1", "Cee 1"]);
    expect(titles("desc")).toEqual(["Cee 1", "Bee 1", "Ay 1"]);
  });
});

describe("smart playlist summaries in the list", () => {
  it("match the detail view and follow writes", () => {
    const a = seedAlbum(env, {
      libraryId,
      tracks: [
        { title: "one", durationMs: 1000 },
        { title: "two", durationMs: 2000 },
        { title: "three", durationMs: 4000 },
      ],
    });
    const userId = env.svc.users.create({ username: "smartuser", passwordHash: "h" }).id;
    const { db, calls } = counting(env.opened.db, "sum(d)");
    const music = createMusicService({ db });
    const playlists = createPlaylistService({
      db,
      music,
      now: () => env.clock.t,
      limits: { maxPerUser: 10, maxTracks: 100 },
    });
    const created = playlists.create(userId, scope, {
      name: "Smart",
      rules: {
        match: "all",
        rules: [{ field: "title", op: "contains", value: "o" }],
        sort: { field: "title", order: "asc" },
        limit: 2,
      },
    });
    const listed = () => playlists.list(userId, scope).find((p) => p.id === created.id);
    const detail = playlists.get(userId, scope, created.id);
    // "one" and "two" contain "o"; the limit keeps two of them in title order.
    expect(detail?.tracks.map((t) => t.title)).toEqual(["one", "two"]);
    expect(listed()).toMatchObject({
      kind: "smart",
      trackCount: detail?.trackCount,
      durationMs: detail?.durationMs,
    });
    expect(listed()).toMatchObject({ trackCount: 2, durationMs: 3000 });
    expect(calls.n).toBe(1); // second list reused the summary
    env.opened.sqlite
      .prepare("UPDATE files SET missing_since = 1 WHERE id = ?")
      .run(a.fileIds[0] as string);
    expect(listed()).toMatchObject({ trackCount: 1, durationMs: 2000 });
    expect(calls.n).toBe(2);
    env.clock.t += SMART_SUMMARY_CACHE_MS;
    listed();
    expect(calls.n).toBe(3);
  });
});

describe("items.visibleIds among given ids", () => {
  it("checks only the given ids, in chunks, and keeps scope and visibility", () => {
    const items = createItemsService({ db: env.opened.db } as never);
    const ins = env.opened.sqlite.prepare(
      "INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (?, ?, 'book', ?, 't', 't', 1, 'f', 1, 1)",
    );
    const books = env.svc.libraries.create({ name: "Books", kind: "book", prefix: "b/" }).id;
    for (let i = 0; i < 450; i++) ins.run(`b${i}`, books, `b/${i}/`);
    const all = items.visibleIds([books]);
    const among = [...Array(450).keys()].map((i) => `b${i}`).concat(["nope"]);
    expect([...items.visibleIds([books], among)].sort()).toEqual([...all].sort());
    expect(items.visibleIds([libraryId], among).size).toBe(0);
    expect(items.visibleIds([books], []).size).toBe(0);
  });
});

describe("migration 0035", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "sb-m35-"));
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("backfills first_artist_sort and keeps it in step with track_artists and artists", () => {
    const old = join(scratch, "old");
    cpSync(MIGRATIONS_FOLDER, old, { recursive: true });
    const jp = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(jp, "utf8")) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((e) => e.tag < "0035");
    writeFileSync(jp, JSON.stringify(journal));
    const { sqlite, db, close } = openDatabase(join(scratch, "m.db"));
    migrate(db, old);
    sqlite.exec(`
      INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('L', 'M', 'music', 'm/', 1, 1);
      INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES
        ('a1', 'L', 'Zed', 'zed', 'zed', 1), ('a2', 'L', 'Abba', 'abba', 'abba', 1);
      INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at)
        VALUES ('i1', 'L', 'album', 'm/x/', 'X', 'x', 0, 'f', 1, 1);
      INSERT INTO albums (item_id, album_artist_id) VALUES ('i1', 'a1');
      INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at)
        VALUES ('f1', 'L', 'm/x/1.mp3', 'e', 1, 'audio/mpeg', 1, 'ok', 1), ('f2', 'L', 'm/x/2.mp3', 'e', 1, 'audio/mpeg', 1, 'ok', 1);
      INSERT INTO tracks (id, library_id, album_item_id, file_id, title, sort_title, duration_ms, added_at)
        VALUES ('t1', 'L', 'i1', 'f1', 'One', 'one', 1, 1), ('t2', 'L', 'i1', 'f2', 'Two', 'two', 1, 1);
      INSERT INTO track_artists (track_id, artist_id, idx) VALUES ('t1', 'a1', 0), ('t1', 'a2', 1);
    `);
    migrate(db);
    const sortOf = (id: string) =>
      (
        sqlite.prepare("SELECT first_artist_sort AS s FROM tracks WHERE id = ?").get(id) as {
          s: string | null;
        }
      ).s;
    expect(sortOf("t1")).toBe("zed");
    expect(sortOf("t2")).toBeNull();
    // Insert: only the lowest idx counts.
    sqlite.exec("INSERT INTO track_artists (track_id, artist_id, idx) VALUES ('t2', 'a2', 3)");
    expect(sortOf("t2")).toBe("abba");
    sqlite.exec("INSERT INTO track_artists (track_id, artist_id, idx) VALUES ('t2', 'a1', 5)");
    expect(sortOf("t2")).toBe("abba");
    // Delete the first credit: the next one takes over; delete all: NULL.
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't1' AND idx = 0");
    expect(sortOf("t1")).toBe("abba");
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't1'");
    expect(sortOf("t1")).toBeNull();
    // Update of a credit and of an artist's sort name.
    sqlite.exec("UPDATE track_artists SET artist_id = 'a1' WHERE track_id = 't2' AND idx = 3");
    expect(sortOf("t2")).toBe("zed");
    sqlite.exec("UPDATE artists SET sort_name = 'zed, the' WHERE id = 'a1'");
    expect(sortOf("t2")).toBe("zed, the");
    // Reorder: moving a later credit to the front makes it the first.
    sqlite.exec("UPDATE track_artists SET artist_id = 'a2' WHERE track_id = 't2' AND idx = 3");
    expect(sortOf("t2")).toBe("abba");
    sqlite.exec("UPDATE track_artists SET idx = 0 WHERE track_id = 't2' AND idx = 5");
    expect(sortOf("t2")).toBe("zed, the");
    // Merge: credits move to another artist, the old artist row goes.
    sqlite.exec("UPDATE track_artists SET artist_id = 'a1' WHERE artist_id = 'a2'");
    sqlite.exec("DELETE FROM artists WHERE id = 'a2'");
    expect(sortOf("t2")).toBe("zed, the");
    // The delete trigger skips credits that are not first, and still follows the first one in
    // any delete order.
    sqlite.exec(
      "INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES ('a3', 'L', 'Mid', 'mid', 'mid', 1)",
    );
    sqlite.exec("UPDATE track_artists SET artist_id = 'a3' WHERE track_id = 't2' AND idx = 3");
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't2' AND idx = 5");
    expect(sortOf("t2")).toBe("zed, the");
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't2' AND idx = 0");
    expect(sortOf("t2")).toBe("mid");
    sqlite.exec(
      "INSERT INTO track_artists (track_id, artist_id, idx) VALUES ('t2', 'a1', 0), ('t2', 'a3', 9)",
    );
    expect(sortOf("t2")).toBe("zed, the");
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't2' AND idx IN (9, 3)");
    expect(sortOf("t2")).toBe("zed, the");
    sqlite.exec("DELETE FROM track_artists WHERE track_id = 't2'");
    expect(sortOf("t2")).toBeNull();
    sqlite.exec("INSERT INTO track_artists (track_id, artist_id, idx) VALUES ('t2', 'a1', 0)");
    // Deleting the track (cascade to its credits) is fine.
    sqlite.exec("DELETE FROM files WHERE id = 'f2'");
    expect(sqlite.prepare("SELECT count(*) AS n FROM tracks").get()).toEqual({ n: 1 });
    const idx = (t: string) =>
      (sqlite.prepare(`PRAGMA index_list(${t})`).all() as { name: string }[]).map((i) => i.name);
    expect(idx("tracks")).toEqual(
      expect.arrayContaining(["tracks_library_added_idx", "tracks_library_first_artist_idx"]),
    );
    expect(idx("youtube_jobs")).toEqual(
      expect.arrayContaining(["youtube_jobs_episode_idx", "youtube_jobs_item_kind_idx"]),
    );
    expect(idx("segment_flags")).toContain("segment_flags_segment_idx");
    expect(idx("shares")).toContain("shares_library_idx");
    expect(idx("drive_oauth_pending")).toContain("drive_oauth_pending_user_id_idx");
    close();
  });
});
