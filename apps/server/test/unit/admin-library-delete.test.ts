import { afterEach, describe, expect, it } from "vitest";
import { type CallOptions, type HttpEnv, makeHttpEnv } from "../helpers/http-env.js";
import { seedBook } from "../helpers/media-env.js";

/**
 * Deleting a library removes it from SoundBucket only. The bucket probe below records every call
 * the app makes against storage; a delete must add none (only `list` is ever expected, and the
 * delete route makes none at all).
 */
let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const none = { requireTotp: "none" as const };

function bucket(calls: string[]) {
  const write = (name: string) => async () => {
    calls.push(name);
  };
  return {
    list: async function* (prefix: string) {
      calls.push(`list ${prefix}`);
      yield* [];
    },
    put: write("put"),
    delete: write("delete"),
    remove: write("remove"),
    copy: write("copy"),
  };
}

async function adminAuth(): Promise<CallOptions> {
  const admin = await e.addUser("root-admin", { admin: true });
  const { cookie } = await e.login(admin);
  return { cookie };
}

describe("admin deletes a library it did not create", () => {
  it("removes every row that belongs to it and writes nothing to the bucket", async () => {
    const calls: string[] = [];
    e = makeHttpEnv({ auth: none, media: bucket(calls) });
    const auth = await adminAuth();
    const shelf = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Shelf", kind: "book", prefix: "shelf/" },
        auth,
      )
    ).json().library;
    const keep = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Keep", kind: "book", prefix: "keep/" },
        auth,
      )
    ).json().library;
    const alice = await e.addUser("alice");
    await e.api.put(
      `/api/admin/libraries/${shelf.id}/grants/${alice.id}`,
      { role: "listener" },
      auth,
    );

    const dune = seedBook(e, {
      libraryId: shelf.id,
      sourceKey: "shelf/dune",
      title: "Dune",
      files: [{ key: "shelf/dune/01.m4b", size: 100 }],
    });
    const emma = seedBook(e, {
      libraryId: keep.id,
      sourceKey: "keep/emma",
      title: "Emma",
      files: [{ key: "keep/emma/01.m4b", size: 100 }],
    });
    const db = e.opened.sqlite;
    const trackId = "track-1";
    db.prepare(
      "INSERT INTO tracks (id, library_id, album_item_id, file_id, title, sort_title, duration_ms, added_at) VALUES (?, ?, ?, ?, 'Song', 'song', 1000, 1)",
    ).run(trackId, shelf.id, dune.itemId, dune.fileIds[0]);
    db.prepare(
      "INSERT INTO playlists (id, user_id, name, created_at, updated_at) VALUES ('mix', ?, 'Mix', 1, 1)",
    ).run(alice.id);
    db.prepare(
      "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES ('mix', ?, 0, 1)",
    ).run(trackId);
    const progress = db.prepare(
      "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (?, 'book', ?, 1000, 60000, 0, 1, 1)",
    );
    progress.run(alice.id, dune.itemId);
    progress.run(alice.id, emma.itemId);
    db.prepare(
      "INSERT INTO bookmarks (id, user_id, book_item_id, position_ms, note, created_at, updated_at) VALUES ('b1', ?, ?, 5000, '', 1, 1)",
    ).run(alice.id, dune.itemId);
    db.prepare(
      "INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms, title, library_id) VALUES (?, 'book', ?, 1, 1000, 'Dune', ?), (?, 'track', ?, 1, 1000, 'Song', ?)",
    ).run(alice.id, dune.itemId, shelf.id, alice.id, trackId, shelf.id);
    db.prepare(
      "INSERT INTO scan_runs (id, library_id, trigger, full, status, started_at) VALUES ('r1', ?, 'manual', 0, 'ok', 1)",
    ).run(shelf.id);
    db.prepare(
      "INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('track', ?, ?, 'Song', '', '')",
    ).run(trackId, shelf.id);
    db.prepare(
      "INSERT INTO podcast_search (entity_type, entity_id, library_id, title, show, author) VALUES ('podcast', 'pod-1', ?, 'Show', 'Show', '')",
    ).run(shelf.id);

    const count = (sqlText: string, ...params: unknown[]) =>
      (db.prepare(sqlText).get(...params) as { n: number }).n;
    expect(count("SELECT count(*) n FROM items WHERE library_id = ?", shelf.id)).toBe(1);
    const before = calls.length;

    const res = await e.api.delete(`/api/admin/libraries/${shelf.id}`, auth);
    expect(res.statusCode).toBe(200);

    expect(count("SELECT count(*) n FROM libraries WHERE id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM items WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM files WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM book_files WHERE item_id = ?", dune.itemId)).toBe(0);
    expect(count("SELECT count(*) n FROM tracks WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM library_grants WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM scan_runs WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM progress WHERE target_id = ?", dune.itemId)).toBe(0);
    expect(count("SELECT count(*) n FROM bookmarks WHERE book_item_id = ?", dune.itemId)).toBe(0);
    // Play history outlives the library, with its snapshot intact.
    expect(
      count(
        "SELECT count(*) n FROM play_history WHERE user_id = ? AND library_id = ? AND title IN ('Dune', 'Song')",
        alice.id,
        shelf.id,
      ),
    ).toBe(2);
    expect(count("SELECT count(*) n FROM playlist_tracks WHERE track_id = ?", trackId)).toBe(0);
    expect(count("SELECT count(*) n FROM item_search WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM music_search WHERE library_id = ?", shelf.id)).toBe(0);
    expect(count("SELECT count(*) n FROM podcast_search WHERE library_id = ?", shelf.id)).toBe(0);

    // The other library, and its progress, is untouched.
    expect(count("SELECT count(*) n FROM items WHERE library_id = ?", keep.id)).toBe(1);
    expect(count("SELECT count(*) n FROM files WHERE library_id = ?", keep.id)).toBe(1);
    expect(count("SELECT count(*) n FROM progress WHERE target_id = ?", emma.itemId)).toBe(1);
    expect(count("SELECT count(*) n FROM item_search WHERE library_id = ?", keep.id)).toBe(1);
    expect(count("SELECT count(*) n FROM playlists WHERE id = 'mix'")).toBe(1);

    // Nothing reached the bucket: the only storage call allowed is a listing, and the delete makes none.
    expect(calls.length).toBe(before);
    expect(calls.filter((c) => !c.startsWith("list "))).toEqual([]);
    expect(e.auditActions()).toContain("library.delete");
  });

  it("refuses a listener with a grant, and leaves the library in place", async () => {
    const calls: string[] = [];
    e = makeHttpEnv({ auth: none, media: bucket(calls) });
    const auth = await adminAuth();
    const lib = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Shelf", kind: "book", prefix: "shelf/" },
        auth,
      )
    ).json().library;
    const alice = await e.addUser("alice");
    await e.api.put(
      `/api/admin/libraries/${lib.id}/grants/${alice.id}`,
      { role: "listener" },
      auth,
    );
    const { cookie } = await e.login(alice);

    const res = await e.api.delete(`/api/admin/libraries/${lib.id}`, { cookie });
    expect(res.statusCode).toBe(403);
    expect((await e.api.get("/api/admin/libraries", auth)).json().libraries).toHaveLength(1);
    expect(calls.filter((c) => !c.startsWith("list "))).toEqual([]);
  });

  it("keeps the existing behaviour for a user-owned library (progress is not purged)", async () => {
    const calls: string[] = [];
    e = makeHttpEnv({ auth: none, media: bucket(calls) });
    const auth = await adminAuth();
    const owner = await e.addUser("ben");
    const db = e.opened.sqlite;
    db.prepare(
      "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at, owner_user_id) VALUES ('own-1', 'Ben books', 'book', 'users/ben/', 1, 1, ?)",
    ).run(owner.id);
    const book = seedBook(e, {
      libraryId: "own-1",
      sourceKey: "users/ben/x",
      title: "X",
      files: [{ key: "users/ben/x/01.m4b", size: 100 }],
    });
    db.prepare(
      "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (?, 'book', ?, 1000, 60000, 0, 1, 1)",
    ).run(owner.id, book.itemId);

    const res = await e.api.delete("/api/admin/libraries/own-1", auth);
    expect(res.statusCode).toBe(200);
    const left = (sqlText: string, ...p: unknown[]) =>
      (db.prepare(sqlText).get(...p) as { n: number }).n;
    expect(left("SELECT count(*) n FROM libraries WHERE id = 'own-1'")).toBe(0);
    expect(left("SELECT count(*) n FROM items WHERE library_id = 'own-1'")).toBe(0);
    expect(left("SELECT count(*) n FROM progress WHERE target_id = ?", book.itemId)).toBe(1);
    expect(calls.filter((c) => !c.startsWith("list "))).toEqual([]);
  });
});
