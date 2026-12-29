import { randomUUID } from "node:crypto";
import { PlaylistDetail, PlaylistTagPlay } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { album, like, type PersonalWorld, personalWorld } from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

async function setup() {
  w = await personalWorld();
  const { env, lib, other } = w;
  const songs = album(env, {
    libraryId: lib.id,
    title: "Songs",
    albumArtist: "Ann",
    tracks: ["one", "two", "three"].map((title) => ({ title, genres: ["Country"] })),
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret",
    albumArtist: "Hid",
    prefix: "tunes/",
    tracks: [{ title: "hidden", genres: ["Country"] }],
  });
  const api = env.api;
  const owner = w.u("a").cookie;
  const member = w.u("b").cookie;
  const outsider = w.outsider.cookie;
  // Order on purpose: three, one, (a track in the other library), two.
  const made = await api.post(
    "/api/playlists",
    { name: "Mix", trackIds: [songs.trackIds[2], songs.trackIds[0], songs.trackIds[1]] },
    { cookie: owner },
  );
  const id = made.json().id as string;
  env.opened.db.run(
    sql`INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (${id}, ${secret.trackIds[0]}, 3, 1)`,
  );
  const read = (pid: string, cookie: string) =>
    api.get(`/api/playlists/${pid}/tag-play`, { cookie });
  const put = (pid: string, cookie: string) =>
    api.put(`/api/playlists/${pid}/tag-play`, {}, { cookie });
  const del = (pid: string, cookie: string) =>
    api.delete(`/api/playlists/${pid}/tag-play`, { cookie });
  const names = (res: { json(): unknown }) =>
    PlaylistTagPlay.parse(res.json()).tracks.map((t) => t.title);
  return { ...w, songs, secret, id, owner, member, outsider, read, put, del, names, api };
}

describe("playlist tag play", () => {
  const detailOf = async (s: Awaited<ReturnType<typeof setup>>, cookie = s.owner) =>
    (await s.api.get(`/api/playlists/${s.id}`, { cookie })).json() as Record<string, unknown>;

  it("is never set at first, and the owner reads it either way", async () => {
    const s = await setup();
    const detail = await detailOf(s);
    PlaylistDetail.parse(detail);
    // Left out until set, so "turned off" can be told apart from "never set".
    expect("tagPlay" in detail).toBe(false);
    expect(s.names(await s.read(s.id, s.owner))).toEqual(["three", "one", "two"]);
  });

  it("a member gets 404 while it is not on, and the same 404 as an unknown id", async () => {
    const s = await setup();
    const off = await s.read(s.id, s.member);
    const unknown = await s.read(randomUUID(), s.member);
    expect(off.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(off.json()).toEqual(unknown.json());
  });

  it("the owner switches it on and off, idempotently, and off is not 'never set'", async () => {
    const s = await setup();
    expect((await s.put(s.id, s.owner)).statusCode).toBe(204);
    expect((await s.put(s.id, s.owner)).statusCode).toBe(204);
    expect((await detailOf(s)).tagPlay).toBe(true);
    expect((await s.del(s.id, s.owner)).statusCode).toBe(204);
    expect((await s.del(s.id, s.owner)).statusCode).toBe(204);
    expect((await detailOf(s)).tagPlay).toBe(false);
    expect((await s.read(s.id, s.member)).statusCode).toBe(404);
  });

  it("someone else cannot switch it, and cannot tell the playlist exists", async () => {
    const s = await setup();
    const unknown = await s.put(randomUUID(), s.member);
    const put = await s.put(s.id, s.member);
    expect(put.statusCode).toBe(404);
    expect(put.json()).toEqual(unknown.json());
    const del = await s.del(s.id, s.member);
    expect(del.statusCode).toBe(404);
    expect(del.json()).toEqual((await s.del(randomUUID(), s.member)).json());
    expect((await s.read(s.id, s.member)).statusCode).toBe(404);
    // Nothing changed.
    expect("tagPlay" in (await detailOf(s))).toBe(false);
  });

  it("with it on, a member gets the songs in order and no more than they can see", async () => {
    const s = await setup();
    await s.put(s.id, s.owner);
    const res = await s.read(s.id, s.member);
    expect(res.statusCode).toBe(200);
    const body = PlaylistTagPlay.parse(res.json());
    expect(body.tracks.map((t) => t.title)).toEqual(["three", "one", "two"]);
    // Only these keys: no owner, no count of what was left out.
    expect(Object.keys(res.json() as object).sort()).toEqual(["id", "name", "tracks"]);
    // The rows are the Songs list rows.
    const list = (await s.api.get("/api/tracks?limit=200", { cookie: s.member })).json().tracks;
    for (const t of body.tracks) expect(list).toContainEqual(t);
  });

  it("a caller with a grant only on the other library gets just what is there; an admin gets all", async () => {
    const s = await setup();
    await s.put(s.id, s.owner);
    const res = await s.read(s.id, s.outsider);
    expect(res.statusCode).toBe(200);
    expect(s.names(res)).toEqual(["hidden"]);
    const admin = await s.read(s.id, s.adminCookie);
    expect(admin.statusCode).toBe(200);
    expect(s.names(admin)).toEqual(["three", "one", "two", "hidden"]);
  });

  it("a caller who can see none of the songs gets 200 and an empty list", async () => {
    const s = await setup();
    const made = await s.api.post(
      "/api/playlists",
      { name: "Only mine", trackIds: s.songs.trackIds },
      { cookie: s.owner },
    );
    const pid = made.json().id as string;
    await s.put(pid, s.owner);
    const res = await s.read(pid, s.outsider);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: pid, name: "Only mine", tracks: [] });
  });

  it("a smart playlist uses the owner's likes for the rules and the caller's libraries for what is shown", async () => {
    const s = await setup();
    // The owner likes "one" and "three"; the member likes "two". The rule is "liked by me".
    like(s.env, s.u("a").id, s.songs.trackIds[0] as string, 1);
    like(s.env, s.u("a").id, s.songs.trackIds[2] as string, 2);
    like(s.env, s.u("b").id, s.songs.trackIds[1] as string, 3);
    const made = await s.api.post(
      "/api/playlists",
      {
        name: "My likes",
        rules: {
          match: "all",
          rules: [{ field: "liked", op: "is", value: true }],
          sort: { field: "title", order: "asc" },
          limit: 100,
        },
      },
      { cookie: s.owner },
    );
    expect(made.statusCode, made.body).toBe(201);
    const pid = made.json().id as string;
    expect((await s.read(pid, s.member)).statusCode).toBe(404);
    await s.put(pid, s.owner);
    // The owner's likes decide, not the member's.
    expect(s.names(await s.read(pid, s.member))).toEqual(["one", "three"]);
    expect(s.names(await s.read(pid, s.owner))).toEqual(["one", "three"]);
  });

  it("deleting the playlist makes it 404", async () => {
    const s = await setup();
    await s.put(s.id, s.owner);
    expect((await s.api.delete(`/api/playlists/${s.id}`, { cookie: s.owner })).statusCode).toBe(
      204,
    );
    expect((await s.read(s.id, s.member)).statusCode).toBe(404);
    expect((await s.read(s.id, s.owner)).statusCode).toBe(404);
  });

  it("needs a session", async () => {
    const s = await setup();
    expect((await s.api.get(`/api/playlists/${s.id}/tag-play`)).statusCode).toBe(401);
    expect((await s.api.put(`/api/playlists/${s.id}/tag-play`, {})).statusCode).toBe(401);
    expect((await s.api.delete(`/api/playlists/${s.id}/tag-play`)).statusCode).toBe(401);
  });

  it("Liked Songs is not covered by this route", async () => {
    const s = await setup();
    expect((await s.read("liked", s.owner)).statusCode).toBe(404);
    expect((await s.put("liked", s.owner)).statusCode).toBe(404);
  });
});
