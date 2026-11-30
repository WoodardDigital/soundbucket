import {
  MusicHomeResponse,
  PlaylistDetail,
  PlaylistSummary,
  type SmartRules,
} from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { album, type PersonalWorld, personalWorld, play } from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

const HASH = "ab".repeat(32);

async function setup() {
  w = await personalWorld();
  const { env, lib, other } = w;
  const withArt = album(env, {
    libraryId: lib.id,
    title: "Art",
    albumArtist: "Ann",
    coverHash: HASH,
    tracks: [{ title: "a1" }, { title: "a2" }, { title: "a3" }],
  });
  const bare = album(env, {
    libraryId: lib.id,
    title: "Bare",
    albumArtist: "Bo",
    tracks: [{ title: "b1" }],
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret",
    albumArtist: "Hid",
    prefix: "tunes/",
    coverHash: "cd".repeat(32),
    tracks: [{ title: "s1" }],
  });
  const cookie = w.u("a").cookie;
  const api = env.api;
  const create = async (body: unknown) =>
    PlaylistDetail.parse((await api.post("/api/playlists", body, { cookie })).json());
  const patch = (id: string, body: unknown) => api.patch(`/api/playlists/${id}`, body, { cookie });
  const get = async (id: string) =>
    PlaylistDetail.parse((await api.get(`/api/playlists/${id}`, { cookie })).json());
  const list = async () =>
    (await api.get("/api/playlists", { cookie })).json().playlists as PlaylistSummary[];
  return { ...w, withArt, bare, secret, cookie, api, create, patch, get, list };
}

describe("playlist cover", () => {
  it("sets, reads everywhere and clears the cover; a set bumps updatedAt", async () => {
    const s = await setup();
    const p = await s.create({ name: "Mix", trackIds: s.withArt.trackIds });
    expect(p.coverAlbumId ?? null).toBeNull();
    expect(p.coverHash ?? null).toBeNull();

    s.env.clock.t += 5000;
    const res = await s.patch(p.id, { coverAlbumId: s.withArt.albumId });
    expect(res.statusCode).toBe(200);
    const updated = PlaylistSummary.parse(res.json());
    expect(updated).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: HASH });
    expect(updated.updatedAt).toBeGreaterThan(p.updatedAt);

    expect(await s.get(p.id)).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: HASH });
    expect(await s.list()).toEqual([
      expect.objectContaining({ id: p.id, coverAlbumId: s.withArt.albumId, coverHash: HASH }),
    ]);
    const withTrack = (
      await s.api.get(`/api/playlists?trackId=${s.withArt.trackIds[0]}`, { cookie: s.cookie })
    ).json().playlists;
    expect(withTrack[0]).toMatchObject({ coverHash: HASH, containsTrack: true });
    const search = (await s.api.get("/api/music/search?q=Mix", { cookie: s.cookie })).json();
    expect(search.playlists[0]).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: HASH });

    // A rename keeps the cover.
    await s.patch(p.id, { name: "Mix 2" });
    expect(await s.get(p.id)).toMatchObject({ name: "Mix 2", coverHash: HASH });

    const cleared = await s.patch(p.id, { coverAlbumId: null });
    expect(cleared.statusCode).toBe(200);
    expect(PlaylistSummary.parse(cleared.json())).toMatchObject({
      coverAlbumId: null,
      coverHash: null,
    });
    expect(await s.get(p.id)).toMatchObject({ coverAlbumId: null, coverHash: null });
  });

  it("an album without art is accepted but has a null coverHash", async () => {
    const s = await setup();
    const p = await s.create({ name: "Mix", trackIds: s.bare.trackIds });
    const res = await s.patch(p.id, { coverAlbumId: s.bare.albumId });
    expect(PlaylistSummary.parse(res.json())).toMatchObject({
      coverAlbumId: s.bare.albumId,
      coverHash: null,
    });
  });

  it("refuses unknown and out-of-scope albums (400 invalid_cover) and bad bodies", async () => {
    const s = await setup();
    const p = await s.create({ name: "Mix", trackIds: s.withArt.trackIds });
    for (const id of [s.secret.albumId, "nope"]) {
      const res = await s.patch(p.id, { coverAlbumId: id });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe("invalid_cover");
    }
    // A track id or a missing-art-free non-album item is not an album either.
    expect((await s.patch(p.id, { coverAlbumId: s.withArt.trackIds[0] })).statusCode).toBe(400);
    expect((await s.patch(p.id, { coverAlbumId: "" })).statusCode).toBe(400);
    expect((await s.patch(p.id, {})).statusCode).toBe(400);
    expect((await s.get(p.id)).coverAlbumId ?? null).toBeNull();
    // Someone else's playlist is a 404.
    expect(
      (
        await s.api.patch(
          `/api/playlists/${p.id}`,
          { coverAlbumId: s.withArt.albumId },
          { cookie: s.u("b").cookie },
        )
      ).statusCode,
    ).toBe(404);
  });

  it("an album that leaves the member's scope or disappears gives coverHash null", async () => {
    const s = await setup();
    const p = await s.create({ name: "Mix", trackIds: s.withArt.trackIds });
    await s.patch(p.id, { coverAlbumId: s.withArt.albumId });

    // Out of scope: the member loses the library (the id stays, the art does not resolve).
    s.env.svc.libraries.removeGrant(s.lib.id, s.u("a").id);
    expect(await s.get(p.id)).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: null });
    s.env.svc.libraries.setGrant({ libraryId: s.lib.id, userId: s.u("a").id, role: "listener" });
    expect((await s.get(p.id)).coverHash).toBe(HASH);

    // Direct: point the playlist at an album in a library the member cannot reach.
    s.env.opened.db.run(
      sql`UPDATE playlists SET cover_album_id = ${s.secret.albumId} WHERE id = ${p.id}`,
    );
    expect(await s.get(p.id)).toMatchObject({ coverAlbumId: s.secret.albumId, coverHash: null });
    expect((await s.list())[0]).toMatchObject({ coverAlbumId: s.secret.albumId, coverHash: null });

    // Purged: the id stays (no cascade) but no art resolves.
    s.env.opened.db.run(
      sql`UPDATE playlists SET cover_album_id = ${s.withArt.albumId} WHERE id = ${p.id}`,
    );
    expect((await s.get(p.id)).coverHash).toBe(HASH);
    s.env.opened.db.run(sql`DELETE FROM items WHERE id = ${s.withArt.albumId}`);
    expect(await s.get(p.id)).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: null });
    expect((await s.list())[0]).toMatchObject({ coverHash: null });
  });

  it("works for smart playlists", async () => {
    const s = await setup();
    const rules: SmartRules = {
      match: "all",
      rules: [{ field: "title", op: "contains", value: "a" }],
      sort: { field: "title", order: "asc" },
      limit: 100,
    };
    const p = await s.create({ name: "Smart", rules });
    expect(p.kind).toBe("smart");
    const res = await s.patch(p.id, { coverAlbumId: s.withArt.albumId });
    expect(res.statusCode).toBe(200);
    expect(PlaylistSummary.parse(res.json())).toMatchObject({
      kind: "smart",
      coverHash: HASH,
    });
    expect(await s.get(p.id)).toMatchObject({ kind: "smart", coverHash: HASH });
    expect((await s.list())[0]).toMatchObject({ kind: "smart", coverAlbumId: s.withArt.albumId });
    // Rules stay intact.
    expect((await s.get(p.id)).rules).toEqual(rules);
  });

  it("home rows carry the cover on playlist tiles", async () => {
    const s = await setup();
    const p = await s.create({ name: "Mix", trackIds: s.withArt.trackIds });
    await s.patch(p.id, { coverAlbumId: s.withArt.albumId });
    const plain = await s.create({ name: "Plain", trackIds: s.bare.trackIds });
    const u = s.u("a").id;
    play(s.env, u, s.withArt.trackIds[0] as string, s.env.clock.t - 2000, {
      type: "playlist",
      id: p.id,
    });
    play(s.env, u, s.bare.trackIds[0] as string, s.env.clock.t - 1000, {
      type: "playlist",
      id: plain.id,
    });
    // A row needs at least three tiles.
    play(s.env, u, s.withArt.trackIds[1] as string, s.env.clock.t - 500, {
      type: "album",
      id: s.withArt.albumId,
    });
    const res = await s.api.get("/api/music/home", { cookie: s.cookie });
    const home = MusicHomeResponse.parse(res.json());
    const recent = home.rows.find((r) => r.id === "recent")?.items as {
      id: string;
      coverHash: string | null;
      coverAlbumId?: string | null;
    }[];
    const byId = new Map(recent.map((t) => [t.id, t]));
    expect(byId.get(p.id)).toMatchObject({ coverAlbumId: s.withArt.albumId, coverHash: HASH });
    expect(byId.get(plain.id)).toMatchObject({ coverHash: null });
  });
});
