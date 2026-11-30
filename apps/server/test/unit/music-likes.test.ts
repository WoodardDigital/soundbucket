import { randomUUID } from "node:crypto";
import { LikeIdsResponse, LikesResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import {
  album,
  count,
  DAY,
  like,
  type PersonalWorld,
  personalWorld,
  play,
} from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

async function setup(opts: Parameters<typeof personalWorld>[0] = {}) {
  w = await personalWorld(opts);
  const { env, lib, other } = w;
  const x = album(env, {
    libraryId: lib.id,
    title: "Alpha",
    albumArtist: "Ann",
    year: 2000,
    tracks: [
      { title: "One", durationMs: 100_000 },
      { title: "Two", artists: ["Zed"], durationMs: 200_000 },
      { title: "Three", durationMs: 300_000 },
    ],
  });
  const hidden = album(env, {
    libraryId: lib.id,
    title: "Gone",
    albumArtist: "Ann",
    tracks: [{ title: "Missing", missing: true }],
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret",
    albumArtist: "Hidden",
    prefix: "tunes/",
    tracks: [{ title: "Classified" }],
  });
  return { ...w, x, hidden, secret };
}

describe("likes", () => {
  it("PUT and DELETE are idempotent; likedAt is kept; updatedAt moves on change only", async () => {
    const s = await setup();
    const [t1] = s.x.trackIds as [string];
    const c = s.u("a").cookie;
    const first = await s.env.api.put(`/api/tracks/${t1}/like`, undefined, { cookie: c });
    expect(first.statusCode).toBe(200);
    const likedAt = first.json().likedAt;
    expect(first.json().liked).toBe(true);
    expect(first.headers["cache-control"]).toBe("no-store");
    s.env.clock.t += 5000;
    const again = await s.env.api.put(`/api/tracks/${t1}/like`, undefined, { cookie: c });
    expect(again.json().likedAt).toBe(likedAt);
    expect(count(s.env, "track_likes")).toBe(1);
    const ids = LikeIdsResponse.parse(
      (await s.env.api.get("/api/likes/ids", { cookie: c })).json(),
    );
    expect(ids).toEqual({ ids: [t1], updatedAt: likedAt });

    s.env.clock.t += 5000;
    const del = await s.env.api.delete(`/api/tracks/${t1}/like`, { cookie: c });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ liked: false });
    const updated = (await s.env.api.get("/api/likes/ids", { cookie: c })).json().updatedAt;
    expect(updated).toBe(s.env.clock.t);
    s.env.clock.t += 5000;
    expect((await s.env.api.delete(`/api/tracks/${t1}/like`, { cookie: c })).statusCode).toBe(200);
    expect((await s.env.api.get("/api/likes/ids", { cookie: c })).json().updatedAt).toBe(updated);
    expect(count(s.env, "track_likes")).toBe(0);
  });

  it("is private to the member, 401 without a session", async () => {
    const s = await setup();
    const t = s.x.trackIds[0] as string;
    await s.env.api.put(`/api/tracks/${t}/like`, undefined, { cookie: s.u("a").cookie });
    const b = await s.env.api.get("/api/likes", { cookie: s.u("b").cookie });
    expect(LikesResponse.parse(b.json())).toMatchObject({ total: 0, tracks: [] });
    expect((await s.env.api.get("/api/likes")).statusCode).toBe(401);
    expect((await s.env.api.put(`/api/tracks/${t}/like`, undefined)).statusCode).toBe(401);
  });

  it("404s a track outside the scope or hidden, but DELETE always works", async () => {
    const s = await setup();
    const c = s.u("a").cookie;
    for (const id of [s.secret.trackIds[0], s.hidden.trackIds[0], "nope"]) {
      const r = await s.env.api.put(`/api/tracks/${id}/like`, undefined, { cookie: c });
      expect(r.statusCode, String(id)).toBe(404);
    }
    // A like that exists on a track the member can no longer reach can be removed.
    const sec = s.secret.trackIds[0] as string;
    like(s.env, s.u("a").id, sec, s.env.clock.t);
    expect((await s.env.api.delete(`/api/tracks/${sec}/like`, { cookie: c })).statusCode).toBe(200);
    expect(count(s.env, "track_likes")).toBe(0);
  });

  it("bulk likes and unlikes, skips unreachable ids, and answers 409 likes_full over the limit", async () => {
    const s = await setup({ likesMax: 3 });
    const c = s.u("a").cookie;
    const [t1, t2, t3] = s.x.trackIds as [string, string, string];
    const post = (body: unknown) => s.env.api.post("/api/likes", body, { cookie: c });
    const r = await post({ trackIds: [t1, t2, t1, s.secret.trackIds[0], "nope"], liked: true });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ changed: 2, skipped: 2 });
    expect((await post({ trackIds: [t1, t2], liked: true })).json().changed).toBe(0);
    // Over the limit: the third like fits, the fourth does not.
    expect(
      (await s.env.api.put(`/api/tracks/${t3}/like`, undefined, { cookie: c })).statusCode,
    ).toBe(200);
    const extra = album(s.env, {
      libraryId: s.lib.id,
      title: "More",
      albumArtist: "Ann",
      tracks: [{ title: "x" }, { title: "y" }],
    });
    const full = await s.env.api.put(`/api/tracks/${extra.trackIds[0]}/like`, undefined, {
      cookie: c,
    });
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("likes_full");
    const bulkFull = await post({ trackIds: extra.trackIds, liked: true });
    expect(bulkFull.statusCode).toBe(409);
    expect(count(s.env, "track_likes")).toBe(3);
    // Re-liking something already liked never counts against the limit.
    expect(
      (await s.env.api.put(`/api/tracks/${t1}/like`, undefined, { cookie: c })).statusCode,
    ).toBe(200);
    const un = await post({ trackIds: [t1, t2], liked: false });
    expect(un.json().changed).toBe(2);
    expect(count(s.env, "track_likes")).toBe(1);
    expect((await post({ trackIds: [], liked: true })).statusCode).toBe(400);
    expect((await post({ trackIds: Array(501).fill("a"), liked: true })).statusCode).toBe(400);
  });

  it("lists with total, durationMs, sort and paging; hides what is out of scope without deleting it", async () => {
    const s = await setup();
    const c = s.u("a").cookie;
    const [t1, t2, t3] = s.x.trackIds as [string, string, string];
    for (const t of [t1, t3, t2]) {
      s.env.clock.t += 1000;
      await s.env.api.put(`/api/tracks/${t}/like`, undefined, { cookie: c });
    }
    like(s.env, s.u("a").id, s.secret.trackIds[0] as string, 1);
    like(s.env, s.u("a").id, s.hidden.trackIds[0] as string, 1);
    like(s.env, s.u("a").id, randomUUID(), 1);
    const get = async (q = "") =>
      LikesResponse.parse((await s.env.api.get(`/api/likes${q}`, { cookie: c })).json());
    const all = await get();
    expect(all.tracks.map((t) => t.id)).toEqual([t2, t3, t1]); // newest like first
    expect(all).toMatchObject({ total: 3, unavailableCount: 3, durationMs: 600_000 });
    expect(all.updatedAt).toBe(s.env.clock.t);
    expect((await get("?sort=liked&order=asc")).tracks.map((t) => t.id)).toEqual([t1, t3, t2]);
    expect((await get("?sort=title")).tracks.map((t) => t.title)).toEqual(["One", "Three", "Two"]);
    expect((await get("?sort=title&order=desc")).tracks.map((t) => t.title)).toEqual([
      "Two",
      "Three",
      "One",
    ]);
    expect((await get("?sort=artist")).tracks.map((t) => t.title).at(-1)).toBe("Two");
    expect((await get("?sort=album")).tracks).toHaveLength(3);
    const page = await get("?limit=1&offset=1");
    expect(page.tracks.map((t) => t.id)).toEqual([t3]);
    expect(page.total).toBe(3);
    expect((await s.env.api.get("/api/likes?sort=bogus", { cookie: c })).statusCode).toBe(400);
    // Nothing from the other library or a missing file shows up anywhere.
    const ids = (await s.env.api.get("/api/likes/ids", { cookie: c })).json().ids as string[];
    expect(ids.sort()).toEqual([t1, t2, t3].sort());

    // Losing access hides, never deletes.
    const before = count(s.env, "track_likes");
    s.env.svc.libraries.removeGrant(s.lib.id, s.u("a").id);
    const gone = LikesResponse.parse((await s.env.api.get("/api/likes", { cookie: c })).json());
    expect(gone).toMatchObject({ total: 0, tracks: [], durationMs: 0 });
    expect(gone.unavailableCount).toBe(6);
    expect((await s.env.api.get("/api/likes/ids", { cookie: c })).json().ids).toEqual([]);
    expect(count(s.env, "track_likes")).toBe(before);
    s.env.svc.libraries.setGrant({ libraryId: s.lib.id, userId: s.u("a").id, role: "listener" });
    expect((await get()).total).toBe(3);
  });

  it("removes likes with the library and with the user", async () => {
    const s = await setup();
    const sec = s.secret.trackIds[0] as string;
    like(s.env, s.u("a").id, sec, 1);
    like(s.env, s.u("b").id, s.x.trackIds[0] as string, 1);
    expect(count(s.env, "track_likes")).toBe(2);
    // (albums.album_artist_id is ON DELETE RESTRICT, so a bare library delete trips over seeded artists; drop the albums first.)
    s.env.opened.sqlite
      .prepare("DELETE FROM albums WHERE item_id IN (SELECT id FROM items WHERE library_id = ?)")
      .run(s.other.id);
    s.env.svc.libraries.delete(s.other.id);
    expect(count(s.env, "track_likes", `track_id = '${sec}'`)).toBe(0);
    expect(count(s.env, "track_likes")).toBe(1);
    s.env.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(s.u("b").id);
    expect(count(s.env, "track_likes")).toBe(0);
  });

  it("adds the Liked Songs entry to the playlists list only with ?system=1", async () => {
    const s = await setup();
    const c = s.u("a").cookie;
    await s.env.api.post("/api/playlists", { name: "Mine" }, { cookie: c });
    for (const t of s.x.trackIds.slice(0, 2))
      await s.env.api.put(`/api/tracks/${t}/like`, undefined, { cookie: c });
    const plain = (await s.env.api.get("/api/playlists", { cookie: c })).json().playlists;
    expect(plain.map((p: { id: string }) => p.id)).not.toContain("liked");
    const sys = (await s.env.api.get("/api/playlists?system=1", { cookie: c })).json().playlists;
    expect(sys[0]).toEqual({
      id: "liked",
      name: "Liked Songs",
      kind: "liked",
      trackCount: 2,
      durationMs: 300_000,
      updatedAt: s.env.clock.t,
    });
    expect(sys).toHaveLength(2);
  });

  it("accepts the liked and radio play contexts; only liked gets a shortcut tile", async () => {
    const s = await setup();
    const c = s.u("a").cookie;
    const t = s.x.trackIds[0] as string;
    const body = (over: Record<string, unknown>) => ({
      clientId: randomUUID(),
      trackId: t,
      contextType: null,
      contextId: null,
      startedAt: s.env.clock.t - 1000,
      listenedMs: 60_000,
      deviceId: "d",
      ...over,
    });
    const post = (b: unknown) => s.env.api.post("/api/plays", b, { cookie: c });
    expect((await post(body({ contextType: "radio", contextId: "sess" }))).json()).toEqual({
      recorded: true,
    });
    const q = (sql: string) => s.env.opened.sqlite.prepare(sql).all() as Record<string, unknown>[];
    expect(q("SELECT context_type, context_id FROM play_history")).toEqual([
      { context_type: "radio", context_id: "sess" },
    ]);
    expect((await s.env.api.get("/api/home", { cookie: c })).json().shortcuts ?? []).toEqual([]);
    s.env.clock.t += 10_000;
    const liked = await post(
      body({ contextType: "liked", contextId: "whatever", startedAt: s.env.clock.t - 1000 }),
    );
    expect(liked.json()).toEqual({ recorded: true });
    expect(
      q("SELECT context_type, context_id FROM play_history WHERE context_type = 'liked'"),
    ).toEqual([{ context_type: "liked", context_id: "liked" }]);
    const shortcuts = (await s.env.api.get("/api/home", { cookie: c })).json().shortcuts;
    expect(shortcuts).toEqual([
      { kind: "liked", id: "liked", title: "Liked Songs", coverHash: null },
    ]);
    // /api/sync takes the same contexts.
    const sync = await s.env.api.post(
      "/api/sync",
      {
        plays: [body({ contextType: "liked", contextId: "liked", startedAt: s.env.clock.t - 500 })],
      },
      { cookie: c },
    );
    expect(sync.json().plays[0]).toMatchObject({ recorded: true, error: null });
  });

  it("stores the musicAutoplay preference", async () => {
    const s = await setup();
    const c = s.u("a").cookie;
    const res = await s.env.api.patch(
      "/api/me/preferences",
      { musicAutoplay: false },
      { cookie: c },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().preferences.musicAutoplay).toBe(false);
    expect((await s.env.api.get("/api/me", { cookie: c })).json().preferences.musicAutoplay).toBe(
      false,
    );
    expect(
      (await s.env.api.patch("/api/me/preferences", { musicAutoplay: "yes" }, { cookie: c }))
        .statusCode,
    ).toBe(400);
  });

  it("counts likes in sb_likes and sb_like_writes_total", async () => {
    const s = await setup();
    const t = s.x.trackIds[0] as string;
    await s.env.api.put(`/api/tracks/${t}/like`, undefined, { cookie: s.u("a").cookie });
    await s.env.api.delete(`/api/tracks/${t}/like`, { cookie: s.u("a").cookie });
    await s.env.api.put(`/api/tracks/${t}/like`, undefined, { cookie: s.u("b").cookie });
    const text = await s.env.metrics.registry.metrics();
    expect(text).toContain("sb_likes 1");
    expect(text).toContain('sb_like_writes_total{op="like"} 2');
    expect(text).toContain('sb_like_writes_total{op="unlike"} 1');
    void play;
    void DAY;
  });
});
