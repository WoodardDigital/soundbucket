import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPlaylistService,
  isExactOrder,
  PlaylistError,
  planAppend,
} from "../../src/music/playlists.js";
import { createMusicService, type MusicScope } from "../../src/music/service.js";
import { makeAuthEnv } from "../helpers/auth-env.js";
import { seedAlbum } from "../helpers/music-seed.js";

describe("planAppend", () => {
  const set = (...v: string[]) => new Set(v);
  it("appends reachable new ids in the requested order", () => {
    expect(planAppend(["c", "a", "b"], set(), set("a", "b", "c"))).toEqual({
      add: ["c", "a", "b"],
      skipped: 0,
    });
  });
  it("skips ids already in the playlist", () => {
    expect(planAppend(["a", "b"], set("a"), set("a", "b"))).toEqual({ add: ["b"], skipped: 1 });
  });
  it("skips duplicates inside the request, keeping the first", () => {
    expect(planAppend(["a", "a", "b", "a"], set(), set("a", "b"))).toEqual({
      add: ["a", "b"],
      skipped: 2,
    });
  });
  it("skips unreachable ids", () => {
    expect(planAppend(["a", "x"], set(), set("a"))).toEqual({ add: ["a"], skipped: 1 });
  });
  it("an empty request adds nothing", () => {
    expect(planAppend([], set("a"), set("a"))).toEqual({ add: [], skipped: 0 });
  });
});

describe("isExactOrder", () => {
  it("accepts any permutation of exactly the current entries", () => {
    expect(isExactOrder(["a", "b", "c"], ["c", "a", "b"])).toBe(true);
    expect(isExactOrder([], [])).toBe(true);
  });
  it("rejects missing, extra, unknown and repeated ids", () => {
    expect(isExactOrder(["a", "b", "c"], ["a", "b"])).toBe(false);
    expect(isExactOrder(["a", "b"], ["a", "b", "c"])).toBe(false);
    expect(isExactOrder(["a", "b"], ["a", "x"])).toBe(false);
    expect(isExactOrder(["a", "b"], ["a", "a"])).toBe(false);
  });
});

describe("playlist service rules (temp DB)", () => {
  let env: ReturnType<typeof makeAuthEnv>;
  let libraryId: string;
  let userId: string;
  let otherId: string;
  let scope: MusicScope;
  let svc: ReturnType<typeof createPlaylistService>;
  let tick: number;

  const make = (limits = { maxPerUser: 200, maxTracks: 5000 }) =>
    createPlaylistService({
      db: env.opened.db,
      music: createMusicService({ db: env.opened.db }),
      now: () => {
        tick += 1000;
        return env.clock.t + tick;
      },
      limits,
    });

  const err = (fn: () => unknown): PlaylistError | undefined => {
    try {
      fn();
    } catch (e) {
      if (e instanceof PlaylistError) return e;
      throw e;
    }
    return undefined;
  };

  const positions = (playlistId: string) =>
    env.opened.db
      .all<{ track_id: string; position: number }>(
        sql`SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ${playlistId} ORDER BY position`,
      )
      .map((r) => [r.track_id, r.position] as const);

  beforeEach(() => {
    env = makeAuthEnv();
    tick = 0;
    libraryId = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music" }).id;
    userId = env.svc.users.create({ username: "alice", passwordHash: "h" }).id;
    otherId = env.svc.users.create({ username: "bob", passwordHash: "h" }).id;
    scope = { libraryIds: [libraryId], canDownload: () => true };
    svc = make();
  });
  afterEach(() => env.cleanup());

  const album = (n: number, extra: Partial<Parameters<typeof seedAlbum>[1]> = {}) =>
    seedAlbum(env, {
      libraryId,
      tracks: Array.from({ length: n }, (_, i) => ({ title: `Song ${i + 1}` })),
      ...extra,
    });

  describe("names", () => {
    it("trims names and rejects empty or over-long ones", () => {
      expect(svc.create(userId, scope, { name: "  Mix  " }).name).toBe("Mix");
      expect(err(() => svc.create(userId, scope, { name: "   " }))?.code).toBe("invalid_name");
      expect(err(() => svc.create(userId, scope, { name: "x".repeat(101) }))?.code).toBe(
        "invalid_name",
      );
      expect(svc.create(userId, scope, { name: "x".repeat(100) }).name).toHaveLength(100);
    });

    it("is unique per user ignoring case (409 name_taken)", () => {
      svc.create(userId, scope, { name: "Road Trip" });
      const e = err(() => svc.create(userId, scope, { name: "road TRIP" }));
      expect(e).toMatchObject({ status: 409, code: "name_taken" });
      expect(err(() => svc.create(userId, scope, { name: " Road Trip " }))?.code).toBe(
        "name_taken",
      );
    });

    it("another user may use the same name", () => {
      svc.create(userId, scope, { name: "Mix" });
      expect(svc.create(otherId, scope, { name: "mix" }).name).toBe("mix");
    });

    it("rename enforces uniqueness against other playlists but not itself", () => {
      const a = svc.create(userId, scope, { name: "A" });
      const b = svc.create(userId, scope, { name: "B" });
      expect(err(() => svc.rename(userId, scope, b.id, "a"))?.code).toBe("name_taken");
      expect(svc.rename(userId, scope, a.id, "a")?.name).toBe("a");
      expect(svc.rename(userId, scope, b.id, "Bee")?.name).toBe("Bee");
      expect(svc.rename(otherId, scope, b.id, "Hijack")).toBeNull();
    });
  });

  describe("caps", () => {
    it("playlist_limit when the user has too many playlists", () => {
      svc = make({ maxPerUser: 2, maxTracks: 10 });
      svc.create(userId, scope, { name: "1" });
      svc.create(userId, scope, { name: "2" });
      const e = err(() => svc.create(userId, scope, { name: "3" }));
      expect(e).toMatchObject({ status: 409, code: "playlist_limit" });
      // the cap is per user
      expect(svc.create(otherId, scope, { name: "1" }).name).toBe("1");
      // deleting frees a slot
      const first = svc.list(userId, scope)[0];
      svc.delete(userId, first?.id as string);
      expect(svc.create(userId, scope, { name: "3" }).name).toBe("3");
    });

    it("playlist_full when adding would exceed the track cap", () => {
      svc = make({ maxPerUser: 10, maxTracks: 3 });
      const a = album(5);
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds.slice(0, 2) });
      expect(
        err(() => svc.addTracks(userId, scope, p.id, { trackIds: a.trackIds.slice(2, 4) })),
      ).toMatchObject({ status: 409, code: "playlist_full" });
      // nothing was added by the failed call
      expect(positions(p.id)).toHaveLength(2);
      expect(svc.addTracks(userId, scope, p.id, { trackIds: [a.trackIds[2] as string] })).toEqual({
        added: 1,
        skipped: 0,
      });
    });

    it("playlist_full on create, and nothing is created", () => {
      svc = make({ maxPerUser: 10, maxTracks: 2 });
      const a = album(3);
      expect(err(() => svc.create(userId, scope, { name: "P", trackIds: a.trackIds }))?.code).toBe(
        "playlist_full",
      );
      expect(svc.list(userId, scope)).toEqual([]);
    });

    it("duplicates and already-present tracks do not count against the cap", () => {
      svc = make({ maxPerUser: 10, maxTracks: 2 });
      const a = album(3);
      const [t1, t2] = a.trackIds as [string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t1, t2, t2] });
      expect(p.trackCount).toBe(2);
      expect(p.skipped).toBe(2);
    });
  });

  describe("no duplicates and position numbering", () => {
    it("never holds a track twice; skipped is reported", () => {
      const a = album(3);
      const [t1, t2, t3] = a.trackIds as [string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t2] });
      expect(svc.addTracks(userId, scope, p.id, { trackIds: [t2, t3, t3] })).toEqual({
        added: 1,
        skipped: 2,
      });
      expect(positions(p.id)).toEqual([
        [t1, 0],
        [t2, 1],
        [t3, 2],
      ]);
    });

    it("an album adds its visible tracks in play order and skips hidden ones", () => {
      const a = seedAlbum(env, {
        libraryId,
        tracks: [{ title: "One" }, { title: "Gone", missing: true }, { title: "Three" }],
      });
      const p = svc.create(userId, scope, { name: "P", albumId: a.itemId });
      expect(p.tracks.map((t) => t.title)).toEqual(["One", "Three"]);
      expect(positions(p.id).map(([, pos]) => pos)).toEqual([0, 1]);
    });

    it("an unknown or invisible album is not_found", () => {
      expect(err(() => svc.create(userId, scope, { name: "P", albumId: "nope" }))).toMatchObject({
        status: 404,
        code: "not_found",
      });
    });

    it("albumIds add each album's tracks in the order given, deduped", () => {
      const a = album(2);
      const b = album(2);
      const p = svc.create(userId, scope, { name: "P" });
      expect(
        svc.addTracks(userId, scope, p.id, { albumIds: [b.itemId, a.itemId, b.itemId] }),
      ).toEqual({
        added: 4,
        skipped: 2,
      });
      expect(positions(p.id).map(([id]) => id)).toEqual([...b.trackIds, ...a.trackIds]);
      // a second pass adds nothing
      expect(svc.addTracks(userId, scope, p.id, { albumIds: [a.itemId] })).toEqual({
        added: 0,
        skipped: 2,
      });
    });

    it("albumIds work on create and skip hidden tracks", () => {
      const a = seedAlbum(env, {
        libraryId,
        tracks: [{ title: "One" }, { title: "Gone", missing: true }],
      });
      const b = album(1);
      const p = svc.create(userId, scope, { name: "P", albumIds: [a.itemId, b.itemId] });
      expect(p.tracks.map((t) => t.title)).toEqual(["One", "Song 1"]);
    });

    it("one unknown or inaccessible album fails the whole albumIds request", () => {
      const a = album(2);
      const p = svc.create(userId, scope, { name: "P" });
      expect(
        err(() => svc.addTracks(userId, scope, p.id, { albumIds: [a.itemId, "nope"] })),
      ).toMatchObject({ status: 404, code: "not_found" });
      const noAccess: MusicScope = { libraryIds: [], canDownload: () => false };
      expect(err(() => svc.addTracks(userId, noAccess, p.id, { albumIds: [a.itemId] }))?.code).toBe(
        "not_found",
      );
      expect(positions(p.id)).toEqual([]);
    });

    it("albumIds respect the track cap atomically", () => {
      svc = make({ maxPerUser: 10, maxTracks: 3 });
      const a = album(2);
      const b = album(2);
      const p = svc.create(userId, scope, { name: "P" });
      expect(
        err(() => svc.addTracks(userId, scope, p.id, { albumIds: [a.itemId, b.itemId] }))?.code,
      ).toBe("playlist_full");
      expect(positions(p.id)).toEqual([]);
      expect(
        err(() => svc.create(userId, scope, { name: "Q", albumIds: [a.itemId, b.itemId] }))?.code,
      ).toBe("playlist_full");
      expect(svc.list(userId, scope).map((x) => x.name)).toEqual(["P"]);
    });

    it("unreachable tracks are silently skipped on create and add", () => {
      const a = album(1);
      const noAccess: MusicScope = { libraryIds: [], canDownload: () => false };
      const p = svc.create(userId, noAccess, { name: "P", trackIds: a.trackIds });
      expect(p.skipped).toBe(1);
      expect(p.trackCount).toBe(0);
      const hidden = seedAlbum(env, { libraryId, tracks: [{ title: "H", missing: true }] });
      expect(svc.addTracks(userId, scope, p.id, { trackIds: hidden.trackIds })).toEqual({
        added: 0,
        skipped: 1,
      });
      expect(svc.addTracks(userId, scope, p.id, { trackIds: ["no-such-track"] })).toEqual({
        added: 0,
        skipped: 1,
      });
    });

    it("renumbers positions without gaps after a remove, in the same transaction", () => {
      const a = album(4);
      const [t1, t2, t3, t4] = a.trackIds as [string, string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t2, t3, t4] });
      expect(svc.removeTrack(userId, p.id, t2)).toBe(true);
      expect(positions(p.id)).toEqual([
        [t1, 0],
        [t3, 1],
        [t4, 2],
      ]);
      // appending continues from the compacted end
      svc.addTracks(userId, scope, p.id, { trackIds: [t2] });
      expect(positions(p.id).at(-1)).toEqual([t2, 3]);
      svc.removeTrack(userId, p.id, t1);
      expect(positions(p.id).map(([, pos]) => pos)).toEqual([0, 1, 2]);
    });

    it("removing a missing entry is a no-op, a foreign playlist is false", () => {
      const a = album(2);
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds });
      const updated = svc.get(userId, scope, p.id)?.updatedAt;
      expect(svc.removeTrack(userId, p.id, "not-there")).toBe(true);
      expect(positions(p.id)).toHaveLength(2);
      expect(svc.get(userId, scope, p.id)?.updatedAt).toBe(updated);
      expect(svc.removeTrack(otherId, p.id, a.trackIds[0] as string)).toBe(false);
    });

    it("updated_at moves only when something was added", () => {
      const a = album(2);
      const [t1, t2] = a.trackIds as [string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1] });
      const before = svc.get(userId, scope, p.id)?.updatedAt as number;
      svc.addTracks(userId, scope, p.id, { trackIds: [t1] });
      expect(svc.get(userId, scope, p.id)?.updatedAt).toBe(before);
      svc.addTracks(userId, scope, p.id, { trackIds: [t2] });
      expect(svc.get(userId, scope, p.id)?.updatedAt).toBeGreaterThan(before);
    });
  });

  describe("unavailable counting", () => {
    it("omits hidden tracks from the list and counts them, keeping their ids", () => {
      const a = album(3);
      const [t1, t2, t3] = a.trackIds as [string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t2, t3] });
      env.opened.db.run(
        sql`UPDATE files SET missing_since = ${env.clock.t} WHERE id = ${a.fileIds[1] as string}`,
      );
      const d = svc.get(userId, scope, p.id);
      expect(d?.tracks.map((t) => t.id)).toEqual([t1, t3]);
      expect(d).toMatchObject({ unavailableCount: 1, unavailableIds: [t2], trackCount: 2 });
      // the summary counts only available tracks
      expect(svc.list(userId, scope)[0]?.trackCount).toBe(2);
    });

    it("a purged track (row gone) is unavailable, but its entry stays", () => {
      const a = album(2);
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds });
      env.opened.db.run(sql`DELETE FROM files WHERE id = ${a.fileIds[0] as string}`);
      expect(svc.get(userId, scope, p.id)).toMatchObject({ unavailableCount: 1, trackCount: 1 });
      expect(positions(p.id)).toHaveLength(2);
    });

    it("a track from a library the caller lost is omitted and counted", () => {
      const a = album(2);
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds });
      const none: MusicScope = { libraryIds: [], canDownload: () => false };
      expect(svc.get(userId, none, p.id)).toMatchObject({
        trackCount: 0,
        unavailableCount: 2,
        tracks: [],
      });
    });

    it("duration sums available tracks only", () => {
      const a = seedAlbum(env, {
        libraryId,
        tracks: [
          { title: "A", durationMs: 1000 },
          { title: "B", durationMs: 2000 },
        ],
      });
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds });
      expect(p.durationMs).toBe(3000);
      env.opened.db.run(
        sql`UPDATE files SET missing_since = ${env.clock.t} WHERE id = ${a.fileIds[0] as string}`,
      );
      expect(svc.get(userId, scope, p.id)?.durationMs).toBe(2000);
    });
  });

  describe("reorder", () => {
    it("rewrites positions for exactly the current set, including unavailable entries", () => {
      const a = album(3);
      const [t1, t2, t3] = a.trackIds as [string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t2, t3] });
      env.opened.db.run(
        sql`UPDATE files SET missing_since = ${env.clock.t} WHERE id = ${a.fileIds[1] as string}`,
      );
      const before = svc.get(userId, scope, p.id)?.updatedAt as number;
      const d = svc.reorder(userId, scope, p.id, [t3, t2, t1]);
      expect(positions(p.id)).toEqual([
        [t3, 0],
        [t2, 1],
        [t1, 2],
      ]);
      expect(d?.tracks.map((t) => t.id)).toEqual([t3, t1]);
      expect(d?.unavailableIds).toEqual([t2]);
      expect(d?.updatedAt).toBeGreaterThan(before);
    });

    it("order_mismatch (409) for missing, extra, unknown or repeated ids, and nothing changes", () => {
      const a = album(3);
      const [t1, t2, t3] = a.trackIds as [string, string, string];
      const p = svc.create(userId, scope, { name: "P", trackIds: [t1, t2, t3] });
      const before = svc.get(userId, scope, p.id)?.updatedAt;
      for (const bad of [[t1, t2], [t1, t2, t3, t3], [t1, t2, "x"], [t1, t1, t2], []]) {
        expect(err(() => svc.reorder(userId, scope, p.id, bad))).toMatchObject({
          status: 409,
          code: "order_mismatch",
        });
      }
      expect(positions(p.id)).toEqual([
        [t1, 0],
        [t2, 1],
        [t3, 2],
      ]);
      expect(svc.get(userId, scope, p.id)?.updatedAt).toBe(before);
    });

    it("a foreign playlist yields null, not a mismatch", () => {
      const a = album(1);
      const p = svc.create(userId, scope, { name: "P", trackIds: a.trackIds });
      expect(svc.reorder(otherId, scope, p.id, a.trackIds)).toBeNull();
    });
  });

  describe("ownership and listing", () => {
    it("other users' playlists are invisible (null/false)", () => {
      const p = svc.create(userId, scope, { name: "P" });
      expect(svc.get(otherId, scope, p.id)).toBeNull();
      expect(svc.addTracks(otherId, scope, p.id, { trackIds: [] })).toBeNull();
      expect(svc.ownsPlaylist(otherId, p.id)).toBe(false);
      expect(svc.ownsPlaylist(userId, p.id)).toBe(true);
      svc.delete(otherId, p.id);
      expect(svc.get(userId, scope, p.id)).not.toBeNull();
    });

    it("deleting a missing id is a no-op", () => {
      expect(() => svc.delete(userId, "nope")).not.toThrow();
    });

    it("lists most recently updated first, with containsTrack when asked", () => {
      const a = album(2);
      const [t1, t2] = a.trackIds as [string, string];
      const p1 = svc.create(userId, scope, { name: "One", trackIds: [t1] });
      const p2 = svc.create(userId, scope, { name: "Two" });
      expect(svc.list(userId, scope).map((p) => p.id)).toEqual([p2.id, p1.id]);
      svc.addTracks(userId, scope, p1.id, { trackIds: [t2] });
      const withFlag = svc.list(userId, scope, t2);
      expect(withFlag.map((p) => [p.id, (p as { containsTrack?: boolean }).containsTrack])).toEqual(
        [
          [p1.id, true],
          [p2.id, false],
        ],
      );
      expect("containsTrack" in (svc.list(userId, scope)[0] as object)).toBe(false);
    });

    it("search matches names case-insensitively among own playlists", () => {
      svc.create(userId, scope, { name: "Road Trip" });
      svc.create(otherId, scope, { name: "Road Rage" });
      expect(svc.search(userId, scope, "ROAD", 10).map((p) => p.name)).toEqual(["Road Trip"]);
      expect(svc.search(userId, scope, "  ", 10)).toEqual([]);
    });
  });
});
