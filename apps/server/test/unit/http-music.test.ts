import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AlbumDetail,
  AlbumsResponse,
  ArtistDetail,
  ArtistsResponse,
  GENRE_TRACK_IDS_MAX,
  GenreDetail,
  GenresResponse,
  GenreTrackIds,
  HomeResponse,
  LibrariesResponse,
  MusicSearchResponse,
  PlaylistAddResponse,
  PlaylistCreateResponse,
  PlaylistDetail,
  PlaylistsResponse,
  SyncResponse,
  TrackStreamResponse,
  TrackStreamsResponse,
  TrackSummary,
  TracksResponse,
} from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { type MediaEnv, type MediaEnvOptions, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const e = () => env as MediaEnv;
const COVER = "cd".repeat(32);
const DEVICE = "dev-a";

const writeCover = () => {
  const dir = join(e().artDir, COVER.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${COVER}-thumb.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
};

/** The standard fixture: two music libraries, a book library, four albums (one hidden) and users. */
async function setup(opts: MediaEnvOptions = {}) {
  env = makeMediaEnv(opts);
  const x = env;
  const admin = await x.addUser("admin", { admin: true });
  const m1 = x.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  const m2 = x.svc.libraries.create({ name: "Other Music", kind: "music", prefix: "tunes/" });
  const b1 = x.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
  const listener = await x.addUser("listener");
  const friend = await x.addUser("friend");
  const outsider = await x.addUser("outsider");
  x.svc.libraries.setGrant({ libraryId: m1.id, userId: listener.id, role: "listener" });
  x.svc.libraries.setGrant({ libraryId: b1.id, userId: listener.id, role: "listener" });
  x.svc.libraries.setGrant({ libraryId: m1.id, userId: friend.id, role: "listener" });

  const abbey = seedAlbum(x, {
    libraryId: m1.id,
    title: "Abbey Road",
    albumArtist: "The Beatles",
    year: 1969,
    addedAt: 1000,
    coverHash: COVER,
    sortNames: { "The Beatles": "beatles, the" },
    tracks: [
      { title: "Come Together", genres: ["Rock"] },
      { title: "Something", genres: ["Rock", "Pop"] },
      { title: "Octopus's Garden", genres: ["Pop"] },
      { title: "Her Majesty", missing: true, genres: ["Rock", "Skiffle"] },
    ],
  });
  // Inserted out of play order on purpose.
  const dbl = seedAlbum(x, {
    libraryId: m1.id,
    title: "Double Album",
    albumArtist: "Solo Person",
    year: 2001,
    addedAt: 2000,
    tracks: [
      { title: "Delta Song", disc: 2, number: 2 },
      { title: "Gamma Song", disc: 2, number: 1 },
      { title: "Beta Song", disc: 1, number: 2 },
      { title: "Alpha Song", disc: 1, number: 1, genres: ["Jazz"] },
    ],
  });
  const mix = seedAlbum(x, {
    libraryId: m1.id,
    title: "Mixtape",
    albumArtist: "Various Artists",
    compilation: true,
    year: 2010,
    addedAt: 3000,
    tracks: [
      { title: "Zebra Bonus", number: null, artists: ["Alpha Group"], durationMs: 20_000 },
      { title: "Opening Act", artists: ["Alpha Group"] },
      { title: "Duet", artists: ["Beta Singer", "Gamma Singer"] },
      { title: "Solo Cameo", artists: ["Solo Person"] },
    ],
  });
  const ghost = seedAlbum(x, {
    libraryId: m1.id,
    title: "Ghost Album",
    albumArtist: "Ghost Artist",
    addedAt: 3500,
    tracks: [
      { title: "Boo", missing: true },
      { title: "Bah", status: "failed" },
    ],
  });
  const secret = seedAlbum(x, {
    libraryId: m2.id,
    title: "Secret Album",
    albumArtist: "Hidden Band",
    addedAt: 4000,
    prefix: "tunes/",
    tracks: [
      { title: "Classified One", genres: ["Rock", "Forbidden"] },
      { title: "Classified Two" },
    ],
  });
  const emma = x.seed({
    libraryId: b1.id,
    sourceKey: "books/Austen/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/Austen/Emma/a.mp3", size: 10 }],
    addedAt: 2500,
  });
  writeCover();
  const cookie = await x.cookieFor(listener);
  const friendCookie = await x.cookieFor(friend);
  const outsiderCookie = await x.cookieFor(outsider);
  const adminCookie = await x.cookieFor(admin);
  /** Genre ids by name, in the first music library (`Forbidden` and a second `Rock` are in M2). */
  const genreIds: Record<string, string> = {};
  for (const r of x.opened.sqlite.prepare("SELECT id, name, library_id FROM genres").all() as {
    id: string;
    name: string;
    library_id: string;
  }[]) {
    genreIds[r.library_id === m1.id ? r.name : `m2:${r.name}`] = r.id;
  }
  return {
    genreIds,
    admin,
    listener,
    friend,
    outsider,
    m1,
    m2,
    b1,
    abbey,
    dbl,
    mix,
    ghost,
    secret,
    emma,
    cookie,
    friendCookie,
    outsiderCookie,
    adminCookie,
  };
}
type World = Awaited<ReturnType<typeof setup>>;

const get = (url: string, cookie: string) => e().api.get(url, { cookie });
const count = (table: string): number =>
  (e().opened.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const T = () => e().clock.t;

const playBody = (trackId: string, over: Record<string, unknown> = {}) => ({
  clientId: randomUUID(),
  trackId,
  contextType: null,
  contextId: null,
  startedAt: T() - 1000,
  listenedMs: 45_000,
  deviceId: DEVICE,
  ...over,
});

async function sample(prefix: string): Promise<number | undefined> {
  const text = await e().metrics.registry.metrics();
  const line = text.split("\n").find((l) => l.startsWith(prefix));
  return line ? Number(line.slice(line.lastIndexOf(" ") + 1)) : undefined;
}

async function vi_waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const createPlaylist = async (
  s: World,
  name: string,
  trackIds?: string[],
  cookie: string = s.cookie,
) => {
  const res = await e().api.post("/api/playlists", { name, trackIds }, { cookie });
  expect(res.statusCode, res.body).toBe(201);
  return PlaylistCreateResponse.parse(res.json());
};

const titles = (r: { title: string }[]) => r.map((x) => x.title);

describe("music browse", () => {
  it("lists albums with sort, filter, search and paging", async () => {
    const s = await setup();
    const list = AlbumsResponse.parse((await get("/api/albums", s.cookie)).json());
    expect(list.total).toBe(3);
    // Default: added desc. The all-missing album and the other library's album never show.
    expect(titles(list.albums)).toEqual(["Mixtape", "Double Album", "Abbey Road"]);
    const abbey = list.albums.find((a) => a.title === "Abbey Road");
    expect(abbey).toMatchObject({
      kind: "album",
      id: s.abbey.albumId,
      libraryId: s.m1.id,
      year: 1969,
      type: "album",
      trackCount: 3,
      durationMs: 180_000,
      coverHash: COVER,
      addedAt: 1000,
      albumArtist: { name: "The Beatles" },
    });
    expect(list.albums.find((a) => a.title === "Mixtape")?.type).toBe("compilation");
    expect(list.albums.find((a) => a.title === "Mixtape")?.coverHash).toBeNull();

    const order = async (qs: string) =>
      titles(AlbumsResponse.parse((await get(`/api/albums?${qs}`, s.cookie)).json()).albums);
    expect(await order("sort=title&order=asc")).toEqual(["Abbey Road", "Double Album", "Mixtape"]);
    expect(await order("sort=title&order=desc")).toEqual(["Mixtape", "Double Album", "Abbey Road"]);
    expect(await order("sort=artist")).toEqual(["Abbey Road", "Double Album", "Mixtape"]);
    expect(await order("sort=year")).toEqual(["Mixtape", "Double Album", "Abbey Road"]);
    expect(await order("sort=year&order=asc")).toEqual(["Abbey Road", "Double Album", "Mixtape"]);
    expect(await order("sort=added&order=asc")).toEqual(["Abbey Road", "Double Album", "Mixtape"]);

    // artist= filters on the album artist, so a track artist does not match.
    const solo = s.dbl.artistIds.get("Solo Person") as string;
    expect(await order(`artist=${solo}`)).toEqual(["Double Album"]);
    expect(await order(`library=${s.m1.id}`)).toHaveLength(3);
    expect(await order("q=abbey")).toEqual(["Abbey Road"]);
    expect(await order("q=beatles")).toEqual(["Abbey Road"]);
    expect(await order("q=secret")).toEqual([]);
    expect(await order("q=ghost")).toEqual([]);
    const page = AlbumsResponse.parse((await get("/api/albums?limit=1&offset=1", s.cookie)).json());
    expect(page.total).toBe(3);
    expect(titles(page.albums)).toEqual(["Double Album"]);
    expect((await get("/api/albums?q=%22*%22", s.cookie)).statusCode).toBe(400);
    expect((await get("/api/albums?limit=201", s.cookie)).statusCode).toBe(400);
    expect((await get("/api/albums?sort=bogus", s.cookie)).statusCode).toBe(400);
  });

  it("returns album detail in play order with discs and hides unavailable tracks", async () => {
    const s = await setup();
    const dbl = AlbumDetail.parse((await get(`/api/albums/${s.dbl.albumId}`, s.cookie)).json());
    expect(titles(dbl.tracks)).toEqual(["Alpha Song", "Beta Song", "Gamma Song", "Delta Song"]);
    expect(dbl.tracks.map((t) => [t.disc, t.number])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ]);
    expect(dbl).toMatchObject({
      discCount: 2,
      sizeBytes: 400,
      canDownload: true,
      trackCount: 4,
      albumArtist: { name: "Solo Person" },
    });
    expect(dbl.tracks[0]).toMatchObject({
      albumId: s.dbl.albumId,
      albumTitle: "Double Album",
      mime: "audio/mpeg",
      canDownload: true,
      artists: [{ name: "Solo Person" }],
    });

    const abbey = AlbumDetail.parse((await get(`/api/albums/${s.abbey.albumId}`, s.cookie)).json());
    expect(titles(abbey.tracks)).toEqual(["Come Together", "Something", "Octopus's Garden"]);
    expect(abbey.tracks[0]?.coverHash).toBe(COVER);

    // Unnumbered tracks sort last; multiple track artists keep their order.
    const mix = AlbumDetail.parse((await get(`/api/albums/${s.mix.albumId}`, s.cookie)).json());
    expect(titles(mix.tracks)).toEqual(["Opening Act", "Duet", "Solo Cameo", "Zebra Bonus"]);
    expect(mix.tracks[1]?.artists.map((a) => a.name)).toEqual(["Beta Singer", "Gamma Singer"]);
    expect(mix.tracks[3]?.number).toBeNull();

    expect((await get(`/api/albums/${s.ghost.albumId}`, s.cookie)).statusCode).toBe(404);
    expect((await get("/api/albums/nope", s.cookie)).statusCode).toBe(404);
  });

  it("gives artists the cover of their best visible album (newest dated, art only, appears-on fallback)", async () => {
    const s = await setup();
    const L = s.m1.id;
    const h = (c: string) => c.repeat(64);
    const old = seedAlbum(e(), {
      libraryId: L,
      title: "Old",
      albumArtist: "Painter",
      year: 1990,
      coverHash: h("a"),
      tracks: [{ title: "o" }],
    });
    const newest = seedAlbum(e(), {
      libraryId: L,
      title: "Newest",
      albumArtist: "Painter",
      year: 2020,
      coverHash: h("b"),
      tracks: [{ title: "n" }],
    });
    seedAlbum(e(), {
      libraryId: L,
      title: "Newer No Art",
      albumArtist: "Painter",
      year: 2024,
      tracks: [{ title: "x" }],
    });
    seedAlbum(e(), {
      libraryId: L,
      title: "Undated",
      albumArtist: "Painter",
      year: null,
      coverHash: h("c"),
      tracks: [{ title: "u" }],
    });
    // Appears-on only: no own album with art.
    const guestOn = seedAlbum(e(), {
      libraryId: L,
      title: "Guest Spot",
      albumArtist: "Host",
      year: 2000,
      coverHash: h("d"),
      tracks: [{ title: "g", artists: ["Guest"] }],
    });
    seedAlbum(e(), {
      libraryId: L,
      title: "Guest Own",
      albumArtist: "Guest",
      year: 2010,
      tracks: [{ title: "go" }],
    });
    // Own album with art beats an appears-on album.
    seedAlbum(e(), {
      libraryId: L,
      title: "Other Spot",
      albumArtist: "Host",
      year: 2030,
      coverHash: h("e"),
      tracks: [{ title: "os", artists: ["Painter"] }],
    });
    // Out-of-scope album the artist appears on (Solo Person has no art of its own).
    const hidden = seedAlbum(e(), {
      libraryId: s.m2.id,
      title: "Out Of Scope",
      albumArtist: "Hidden Band",
      coverHash: h("f"),
      prefix: "tunes/",
      tracks: [{ title: "oos" }],
    });
    const soloId = s.dbl.artistIds.get("Solo Person") as string;
    const hiddenTrack = hidden.trackIds[0] as string;
    e()
      .opened.sqlite.prepare(
        "INSERT INTO track_artists (track_id, artist_id, idx) VALUES (?, ?, 5)",
      )
      .run(hiddenTrack, soloId);

    const list = ArtistsResponse.parse((await get("/api/artists", s.cookie)).json());
    const by = (n: string) => list.artists.find((a) => a.name === n);
    expect(by("Painter")).toMatchObject({ coverAlbumId: newest.albumId, coverHash: h("b") });
    expect(old.albumId).not.toBe(by("Painter")?.coverAlbumId);
    expect(by("Guest")).toMatchObject({ coverAlbumId: guestOn.albumId, coverHash: h("d") });
    expect(by("Solo Person")).toMatchObject({ coverAlbumId: null, coverHash: null });
    expect(by("Alpha Group")).toMatchObject({ coverAlbumId: null, coverHash: null });
    // Abbey Road has art.
    expect(by("The Beatles")).toMatchObject({ coverAlbumId: s.abbey.albumId, coverHash: COVER });

    const one = ArtistDetail.parse(
      (await get(`/api/artists/${by("Painter")?.id}`, s.cookie)).json(),
    );
    expect(one.artist.coverAlbumId).toBe(newest.albumId);
    const found = ArtistsResponse.parse((await get("/api/artists?q=painter", s.cookie)).json());
    expect(found.artists[0]?.coverHash).toBe(h("b"));
    const search = MusicSearchResponse.parse(
      (await get("/api/music/search?q=guest", s.cookie)).json(),
    );
    expect(search.artists.find((a) => a.name === "Guest")?.coverAlbumId).toBe(guestOn.albumId);

    // The page is filled by one extra statement, not one per artist.
    const sqlite = e().opened.sqlite as unknown as { prepare: (q: string) => unknown };
    const seen: string[] = [];
    const orig = sqlite.prepare.bind(sqlite);
    sqlite.prepare = (q: string) => {
      seen.push(q);
      return orig(q);
    };
    await get("/api/artists", s.cookie);
    sqlite.prepare = orig;
    expect(seen.filter((q) => q.includes("PARTITION BY c.artist_id"))).toHaveLength(1);
  });

  it("lists artists (Various Artists included) and shows albums and appearsOn", async () => {
    const s = await setup();
    const list = ArtistsResponse.parse((await get("/api/artists", s.cookie)).json());
    expect(list.artists.map((a) => a.name)).toEqual([
      "Alpha Group",
      "The Beatles",
      "Beta Singer",
      "Gamma Singer",
      "Solo Person",
      "Various Artists",
    ]);
    expect(list.total).toBe(6);
    const by = (n: string) => list.artists.find((a) => a.name === n);
    expect(by("Solo Person")).toMatchObject({ albumCount: 1, trackCount: 5, libraryId: s.m1.id });
    expect(by("The Beatles")).toMatchObject({ albumCount: 1, trackCount: 3 });
    expect(by("Various Artists")).toMatchObject({ albumCount: 1, trackCount: 0 });
    expect(by("Alpha Group")).toMatchObject({ albumCount: 0, trackCount: 2 });
    // Only artists of hidden albums or of libraries the caller cannot reach are absent.
    expect(by("Ghost Artist")).toBeUndefined();
    expect(by("Hidden Band")).toBeUndefined();

    const q = ArtistsResponse.parse((await get("/api/artists?q=gamma", s.cookie)).json());
    expect(q.artists.map((a) => a.name)).toEqual(["Gamma Singer"]);
    const paged = ArtistsResponse.parse(
      (await get("/api/artists?limit=2&offset=1", s.cookie)).json(),
    );
    expect(paged.artists.map((a) => a.name)).toEqual(["The Beatles", "Beta Singer"]);
    expect(paged.total).toBe(6);
    expect((await get("/api/artists?q=%22*%22", s.cookie)).statusCode).toBe(400);

    const solo = ArtistDetail.parse(
      (await get(`/api/artists/${s.dbl.artistIds.get("Solo Person")}`, s.cookie)).json(),
    );
    expect(titles(solo.albums)).toEqual(["Double Album"]);
    expect(titles(solo.appearsOn)).toEqual(["Mixtape"]);
    const va = ArtistDetail.parse(
      (await get(`/api/artists/${s.mix.artistIds.get("Various Artists")}`, s.cookie)).json(),
    );
    expect(titles(va.albums)).toEqual(["Mixtape"]);
    expect(va.appearsOn).toEqual([]);
    const alpha = ArtistDetail.parse(
      (await get(`/api/artists/${s.mix.artistIds.get("Alpha Group")}`, s.cookie)).json(),
    );
    expect(alpha.albums).toEqual([]);
    expect(titles(alpha.appearsOn)).toEqual(["Mixtape"]);

    expect(
      (await get(`/api/artists/${s.ghost.artistIds.get("Ghost Artist")}`, s.cookie)).statusCode,
    ).toBe(404);
  });

  it("lists and searches tracks for the Songs tab", async () => {
    const s = await setup();
    const all = TracksResponse.parse((await get("/api/tracks", s.cookie)).json());
    expect(all.total).toBe(11);
    expect(titles(all.tracks)).toEqual([
      "Alpha Song",
      "Beta Song",
      "Come Together",
      "Delta Song",
      "Duet",
      "Gamma Song",
      "Octopus's Garden",
      "Opening Act",
      "Solo Cameo",
      "Something",
      "Zebra Bonus",
    ]);
    const desc = TracksResponse.parse(
      (await get("/api/tracks?order=desc&limit=1", s.cookie)).json(),
    );
    expect(titles(desc.tracks)).toEqual(["Zebra Bonus"]);
    const byAlbum = TracksResponse.parse((await get("/api/tracks?sort=album", s.cookie)).json());
    expect(byAlbum.tracks[0]?.albumTitle).toBe("Abbey Road");
    expect(byAlbum.tracks[0]?.title).toBe("Come Together");
    const byAdded = TracksResponse.parse((await get("/api/tracks?sort=added", s.cookie)).json());
    expect(byAdded.tracks[0]?.albumTitle).toBe("Mixtape");
    expect(
      TracksResponse.parse((await get("/api/tracks?sort=artist", s.cookie)).json()).total,
    ).toBe(11);

    // Search matches the title, the artists and the album.
    const q = TracksResponse.parse((await get("/api/tracks?q=gamma", s.cookie)).json());
    expect(titles(q.tracks).sort()).toEqual(["Duet", "Gamma Song"]);
    expect(q.total).toBe(2);
    const byAlbumText = TracksResponse.parse((await get("/api/tracks?q=abbey", s.cookie)).json());
    expect(byAlbumText.total).toBe(3);
    expect(
      TracksResponse.parse((await get("/api/tracks?q=classified", s.cookie)).json()).total,
    ).toBe(0);
    expect((await get("/api/tracks?q=%22*%22", s.cookie)).statusCode).toBe(400);
    expect((await get(`/api/tracks?library=${s.m2.id}`, s.cookie)).statusCode).toBe(404);
  });

  it("returns one track exactly as the Songs list does, and nothing the list would not show", async () => {
    const s = await setup();
    const list = TracksResponse.parse((await get("/api/tracks?limit=200", s.cookie)).json());
    const row = list.tracks.find((t) => t.title === "Duet");
    expect(row).toBeDefined();
    const one = await get(`/api/tracks/${row?.id}`, s.cookie);
    expect(one.statusCode).toBe(200);
    expect(TrackSummary.parse(one.json())).toEqual(row);
    // Every row the list has is served the same way.
    for (const t of list.tracks) {
      expect((await get(`/api/tracks/${t.id}`, s.cookie)).json()).toEqual(t);
    }
    expect((await get("/api/tracks/no-such-track", s.cookie)).statusCode).toBe(404);
    // A library the member has no grant for looks like a missing track.
    expect((await get(`/api/tracks/${s.secret.trackIds[0]}`, s.cookie)).statusCode).toBe(404);
    expect((await get(`/api/tracks/${s.abbey.trackIds[0]}`, s.outsiderCookie)).statusCode).toBe(
      404,
    );
    // Missing and failed files are left out of the list, so they are not served either.
    for (const id of s.ghost.trackIds)
      expect((await get(`/api/tracks/${id}`, s.cookie)).statusCode).toBe(404);
    expect((await get(`/api/tracks/${s.abbey.trackIds[3]}`, s.cookie)).statusCode).toBe(404);
    expect((await e().api.get(`/api/tracks/${row?.id}`)).statusCode).toBe(401);
  });

  it("keeps the track routes apart", async () => {
    const s = await setup();
    const id = s.abbey.trackIds[0];
    expect((await get(`/api/tracks/${id}/stream`, s.cookie)).statusCode).toBe(200);
    expect(
      (await e().api.post("/api/tracks/streams", { trackIds: [id] }, { cookie: s.cookie }))
        .statusCode,
    ).toBe(200);
  });

  it("searches everything at once and rejects empty text", async () => {
    const s = await setup();
    await createPlaylist(s, "Solo Mix", [s.dbl.trackIds[0] as string]);
    await createPlaylist(s, "Other");
    const r = MusicSearchResponse.parse((await get("/api/music/search?q=solo", s.cookie)).json());
    expect(titles(r.albums)).toEqual(["Double Album"]);
    expect(r.artists.map((a) => a.name)).toEqual(["Solo Person"]);
    expect(r.tracks).toHaveLength(5);
    expect(r.playlists.map((p) => p.name)).toEqual(["Solo Mix"]);
    const limited = MusicSearchResponse.parse(
      (await get("/api/music/search?q=solo&limit=2", s.cookie)).json(),
    );
    expect(limited.tracks).toHaveLength(2);

    for (const bad of ["", "?q=", "?q=%22*%22", "?q=%20%20"]) {
      const res = await get(`/api/music/search${bad}`, s.cookie);
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    }
    expect((await get("/api/music/search?q=a&limit=0", s.cookie)).statusCode).toBe(400);
    expect((await get("/api/music/search?q=a&limit=21", s.cookie)).statusCode).toBe(400);
    expect((await e().api.get("/api/music/search?q=solo")).statusCode).toBe(401);
  });

  it("answers 404 for a library filter the caller cannot use or that does not exist", async () => {
    const s = await setup();
    for (const lib of [s.m2.id, "nope", s.b1.id]) {
      for (const path of ["albums", "artists", "tracks"]) {
        expect(
          (await get(`/api/${path}?library=${lib}`, s.cookie)).statusCode,
          `${path} ${lib}`,
        ).toBe(404);
      }
    }
    // Admins reach every music library; a book library is still not a music library.
    const m2 = AlbumsResponse.parse(
      (await get(`/api/albums?library=${s.m2.id}`, s.adminCookie)).json(),
    );
    expect(titles(m2.albums)).toEqual(["Secret Album"]);
    expect((await get(`/api/albums?library=${s.b1.id}`, s.adminCookie)).statusCode).toBe(404);
  });
});

describe("music authorization", () => {
  it("answers 404 for everything in a library the caller has no grant on", async () => {
    const s = await setup();
    const hidden = [
      [`/api/albums/${s.secret.albumId}`],
      [`/api/artists/${s.secret.artistIds.get("Hidden Band")}`],
      [`/api/tracks/${s.secret.trackIds[0]}/stream`],
      [`/api/tracks/${s.secret.trackIds[0]}/download`],
      [`/api/items/${s.secret.albumId}/cover`],
    ];
    // The listener lacks M2; the outsider lacks everything. Both get the same 404 for M2 and the
    // outsider for M1 too.
    for (const [url] of hidden) {
      expect((await get(url as string, s.cookie)).statusCode, url).toBe(404);
      expect((await get(url as string, s.outsiderCookie)).statusCode, url).toBe(404);
    }
    const m1 = [
      `/api/albums/${s.abbey.albumId}`,
      `/api/artists/${s.abbey.artistIds.get("The Beatles")}`,
      `/api/tracks/${s.abbey.trackIds[0]}/stream`,
      `/api/tracks/${s.abbey.trackIds[0]}/download`,
      `/api/items/${s.abbey.albumId}/cover`,
    ];
    for (const url of m1) {
      expect((await get(url, s.outsiderCookie)).statusCode, url).toBe(404);
      expect((await get(url, s.cookie)).statusCode, url).not.toBe(404);
    }

    // Lists and search hits.
    const none = AlbumsResponse.parse((await get("/api/albums", s.outsiderCookie)).json());
    expect(none).toEqual({ albums: [], total: 0 });
    expect(TracksResponse.parse((await get("/api/tracks", s.outsiderCookie)).json()).total).toBe(0);
    expect(ArtistsResponse.parse((await get("/api/artists", s.outsiderCookie)).json()).total).toBe(
      0,
    );
    for (const q of ["abbey", "secret", "classified", "hidden", "beatles"]) {
      const r = MusicSearchResponse.parse((await get(`/api/music/search?q=${q}`, s.cookie)).json());
      expect(r.albums.map((a) => a.title).filter((t) => t === "Secret Album")).toEqual([]);
      expect(r.artists.map((a) => a.name)).not.toContain("Hidden Band");
      expect(titles(r.tracks).filter((t) => t.startsWith("Classified"))).toEqual([]);
      const o = MusicSearchResponse.parse(
        (await get(`/api/music/search?q=${q}`, s.outsiderCookie)).json(),
      );
      expect(o).toEqual({ albums: [], artists: [], tracks: [], playlists: [], genres: [] });
    }
    // The batch call reports them as unavailable instead of failing.
    const batch = TrackStreamsResponse.parse(
      (
        await e().api.post(
          "/api/tracks/streams",
          { trackIds: [s.secret.trackIds[0], s.abbey.trackIds[0]] },
          { cookie: s.outsiderCookie },
        )
      ).json(),
    );
    expect(batch.tracks).toEqual([]);
    expect(batch.unavailable).toHaveLength(2);
    // Playlists skip what the caller cannot reach.
    const created = await createPlaylist(s, "Mine", [s.secret.trackIds[0] as string]);
    expect(created.skipped).toBe(1);
    expect(created.tracks).toEqual([]);
  });

  it("keeps playlists private to their owner", async () => {
    const s = await setup();
    const p = await createPlaylist(s, "Private", [s.abbey.trackIds[0] as string]);
    const url = `/api/playlists/${p.id}`;
    const other = { cookie: s.friendCookie };
    expect((await e().api.get(url, other)).statusCode).toBe(404);
    expect((await e().api.patch(url, { name: "Mine now" }, other)).statusCode).toBe(404);
    expect(
      (await e().api.post(`${url}/tracks`, { trackIds: [s.abbey.trackIds[1]] }, other)).statusCode,
    ).toBe(404);
    expect(
      (await e().api.put(`${url}/order`, { trackIds: [s.abbey.trackIds[0]] }, other)).statusCode,
    ).toBe(404);
    expect((await e().api.delete(`${url}/tracks/${s.abbey.trackIds[0]}`, other)).statusCode).toBe(
      404,
    );
    // Deleting is idempotent (204) but must not remove somebody else's playlist.
    expect((await e().api.delete(url, other)).statusCode).toBe(204);
    const still = PlaylistDetail.parse((await get(url, s.cookie)).json());
    expect(still).toMatchObject({ name: "Private", trackCount: 1 });
    expect(PlaylistsResponse.parse((await get("/api/playlists", s.friendCookie)).json())).toEqual({
      playlists: [],
    });
    // The same name is free for another user.
    expect((await createPlaylist(s, "Private", [], s.friendCookie)).name).toBe("Private");
  });

  it("omits and counts playlist tracks of a library the caller later loses", async () => {
    const s = await setup();
    e().svc.libraries.setGrant({ libraryId: s.m2.id, userId: s.listener.id, role: "listener" });
    const p = await createPlaylist(s, "Both", [
      s.abbey.trackIds[0] as string,
      s.secret.trackIds[0] as string,
      s.abbey.trackIds[1] as string,
    ]);
    expect(p.skipped).toBe(0);
    expect(p.trackCount).toBe(3);
    e().svc.libraries.removeGrant(s.m2.id, s.listener.id);

    const detail = PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json());
    expect(titles(detail.tracks)).toEqual(["Come Together", "Something"]);
    expect(detail.trackCount).toBe(2);
    expect(detail.durationMs).toBe(120_000);
    expect(detail.unavailableCount).toBe(1);
    expect(detail.unavailableIds).toEqual([s.secret.trackIds[0]]);
    const list = PlaylistsResponse.parse((await get("/api/playlists", s.cookie)).json());
    expect(list.playlists[0]?.trackCount).toBe(2);
    // The entry is still there: restoring the grant brings it back.
    e().svc.libraries.setGrant({ libraryId: s.m2.id, userId: s.listener.id, role: "listener" });
    expect(
      PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json()).unavailableCount,
    ).toBe(0);
  });

  it("refuses downloads without can_download but still streams", async () => {
    const s = await setup();
    e().svc.libraries.setGrant({
      libraryId: s.m1.id,
      userId: s.listener.id,
      role: "listener",
      canDownload: false,
    });
    const id = s.abbey.trackIds[0] as string;
    const dl = await get(`/api/tracks/${id}/download`, s.cookie);
    expect(dl.statusCode).toBe(403);
    expect(dl.json().error.code).toBe("download_forbidden");
    expect((await get(`/api/tracks/${id}/download?bg=1`, s.cookie)).statusCode).toBe(403);
    expect((await get(`/api/tracks/${id}/stream`, s.cookie)).statusCode).toBe(200);
    const batch = await e().api.post(
      "/api/tracks/streams",
      { trackIds: [id] },
      { cookie: s.cookie },
    );
    expect(TrackStreamsResponse.parse(batch.json()).tracks).toHaveLength(1);
    const album = AlbumDetail.parse((await get(`/api/albums/${s.abbey.albumId}`, s.cookie)).json());
    expect(album.canDownload).toBe(false);
    expect(album.tracks.every((t) => !t.canDownload)).toBe(true);
    expect(e().store.gets).toEqual([]);
  });

  it("never exposes key, bucket, etag or prefix, and never a presigned URL outside stream calls", async () => {
    const s = await setup();
    const p = await createPlaylist(s, "Leak check", [s.abbey.trackIds[0] as string]);
    const urls = [
      "/api/albums",
      `/api/albums/${s.abbey.albumId}`,
      `/api/albums/${s.dbl.albumId}`,
      "/api/artists",
      `/api/artists/${s.dbl.artistIds.get("Solo Person")}`,
      "/api/tracks",
      "/api/music/search?q=abbey",
      "/api/playlists",
      `/api/playlists/${p.id}`,
      "/api/home",
      "/api/libraries",
    ];
    for (const url of urls) {
      const body = (await get(url, s.cookie)).body;
      const lower = body.toLowerCase();
      for (const word of [
        '"key"',
        "bucket",
        "etag",
        "prefix",
        "source_key",
        "sourcekey",
        "music/",
      ]) {
        expect(lower, `${url} leaks ${word}`).not.toContain(word);
      }
      expect(body, url).not.toContain("X-Amz");
    }
    const created = await e().api.post(
      "/api/playlists",
      { name: "Another", trackIds: [s.abbey.trackIds[0]] },
      { cookie: s.cookie },
    );
    expect(created.body).not.toContain("X-Amz");
    expect(created.body.toLowerCase()).not.toContain("etag");
  });
});

describe("track playback", () => {
  it("issues one presigned URL without touching the bucket and counts it", async () => {
    const s = await setup();
    const id = s.abbey.trackIds[0] as string;
    const res = await get(`/api/tracks/${id}/stream`, s.cookie);
    expect(res.statusCode).toBe(200);
    const body = TrackStreamResponse.parse(res.json());
    expect(body.url).toContain("X-Amz-Signature=");
    expect(body.url).toContain(encodeURIComponent(s.abbey.keys[0] as string));
    expect(body).toMatchObject({
      expiresAt: T() + 21600 * 1000,
      mime: "audio/mpeg",
      durationMs: 60_000,
    });
    expect(e().store.gets).toEqual([]);
    expect(await sample("sb_stream_urls_issued_total")).toBe(1);
    // Hidden, missing and unknown tracks are 404.
    expect((await get(`/api/tracks/${s.abbey.trackIds[3]}/stream`, s.cookie)).statusCode).toBe(404);
    expect((await get(`/api/tracks/${s.ghost.trackIds[1]}/stream`, s.cookie)).statusCode).toBe(404);
    expect((await get("/api/tracks/nope/stream", s.cookie)).statusCode).toBe(404);
    expect((await e().api.get(`/api/tracks/${id}/stream`)).statusCode).toBe(401);
    expect(await sample("sb_stream_urls_issued_total")).toBe(1);
  });

  it("serves a batch, with unavailable ids reported instead of failing the call", async () => {
    const s = await setup();
    const ids = [
      s.abbey.trackIds[0] as string,
      s.abbey.trackIds[3] as string, // file missing
      s.secret.trackIds[0] as string, // other library
      "unknown",
      s.dbl.trackIds[0] as string,
    ];
    const res = await e().api.post("/api/tracks/streams", { trackIds: ids }, { cookie: s.cookie });
    expect(res.statusCode).toBe(200);
    const body = TrackStreamsResponse.parse(res.json());
    expect(body.tracks.map((t) => t.trackId)).toEqual([ids[0], ids[4]]);
    expect(body.unavailable).toEqual([ids[1], ids[2], ids[3]]);
    expect(body.expiresAt).toBe(T() + 21600 * 1000);
    expect(body.tracks[0]).toMatchObject({ mime: "audio/mpeg", durationMs: 60_000 });
    expect(body.tracks.every((t) => t.url.includes("X-Amz-Signature="))).toBe(true);
    expect(await sample("sb_stream_urls_issued_total")).toBe(2);
    expect(e().store.gets).toEqual([]);

    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`);
    const tooMany = await e().api.post(
      "/api/tracks/streams",
      { trackIds: eleven },
      { cookie: s.cookie },
    );
    expect(tooMany.statusCode).toBe(400);
    const ten = await e().api.post(
      "/api/tracks/streams",
      { trackIds: eleven.slice(0, 10) },
      { cookie: s.cookie },
    );
    expect(ten.statusCode).toBe(200);
    expect(TrackStreamsResponse.parse(ten.json()).unavailable).toHaveLength(10);
    expect(
      (await e().api.post("/api/tracks/streams", { trackIds: [] }, { cookie: s.cookie }))
        .statusCode,
    ).toBe(400);
    expect((await e().api.post("/api/tracks/streams", {}, { cookie: s.cookie })).statusCode).toBe(
      400,
    );
    expect((await e().api.post("/api/tracks/streams", { trackIds: ["a"] })).statusCode).toBe(401);
  });

  it("keeps presigned URLs out of the logs", async () => {
    const s = await setup();
    const id = s.abbey.trackIds[0] as string;
    await get(`/api/tracks/${id}/stream`, s.cookie);
    await e().api.post("/api/tracks/streams", { trackIds: [id] }, { cookie: s.cookie });
    await get(`/api/tracks/${id}/download`, s.cookie);
    const logged = JSON.stringify(e().logs);
    expect(logged).not.toContain("X-Amz");
    expect(logged).not.toContain("bucket.test");
    expect(logged).not.toContain("deadbeef");
  });
});

describe("track download", () => {
  const payload = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

  async function withTrack(opts: MediaEnvOptions = {}) {
    const s = await setup(opts);
    const d = seedAlbum(e(), {
      libraryId: s.m1.id,
      title: "Downloads",
      albumArtist: "Dee",
      tracks: [{ title: "ü track", size: payload.length, etag: "abc123" }],
    });
    const key = d.keys[0] as string;
    e().store.objects.set(key, payload);
    return { s, key, url: `/api/tracks/${d.trackIds[0]}/download` };
  }

  it("sends the whole object with the right headers", async () => {
    const { s, url } = await withTrack();
    const res = await get(url, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers.etag).toBe('"abc123"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(res.headers["content-disposition"]).toBe(
      "attachment; filename*=UTF-8''1-01%20%C3%BC%20track.mp3",
    );
    expect(e().store.gets.at(-1)?.ifMatch).toBe("abc123");
    expect(e().store.gets.at(-1)?.range).toBeUndefined();
  });

  it("serves single ranges as 206 and refuses unsatisfiable ones with 416", async () => {
    const { s, url } = await withTrack();
    const r = (range: string) => e().api.get(url, { cookie: s.cookie, headers: { range } });
    const r1 = await r("bytes=10-19");
    expect(r1.statusCode).toBe(206);
    expect(r1.headers["content-range"]).toBe("bytes 10-19/1000");
    expect(r1.rawPayload.equals(payload.subarray(10, 20))).toBe(true);
    expect((await r("bytes=990-")).rawPayload.equals(payload.subarray(990))).toBe(true);
    expect((await r("bytes=-5")).rawPayload.equals(payload.subarray(995))).toBe(true);
    const bad = await r("bytes=5000-");
    expect(bad.statusCode).toBe(416);
    expect(bad.headers["content-range"]).toBe("bytes */1000");
    expect((await r("bytes=0-1,5-6")).statusCode).toBe(200);
    expect((await r("garbage")).statusCode).toBe(200);
  });

  it("honours If-Range", async () => {
    const { s, url } = await withTrack();
    const match = await e().api.get(url, {
      cookie: s.cookie,
      headers: { range: "bytes=0-9", "if-range": '"abc123"' },
    });
    expect(match.statusCode).toBe(206);
    const miss = await e().api.get(url, {
      cookie: s.cookie,
      headers: { range: "bytes=0-9", "if-range": '"other"' },
    });
    expect(miss.statusCode).toBe(200);
    expect(miss.rawPayload.length).toBe(1000);
  });

  it("answers 409 stale_item when the object changed, and frees the slot", async () => {
    const { s, key, url } = await withTrack();
    e().store.etags.set(key, "changed");
    const res = await e().api.get(url, { cookie: s.cookie, headers: { range: "bytes=0-9" } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("stale_item");
    expect(res.rawPayload.length).toBeLessThan(300);
    expect(res.headers["content-range"]).toBeUndefined();
    e().store.etags.set(key, "abc123");
    for (let i = 0; i < 3; i++) expect((await get(url, s.cookie)).statusCode).toBe(200);
  });

  it("404s hidden, foreign and unknown tracks and needs a session", async () => {
    const { s, url } = await withTrack();
    expect((await get(`/api/tracks/${s.abbey.trackIds[3]}/download`, s.cookie)).statusCode).toBe(
      404,
    );
    expect((await get("/api/tracks/nope/download", s.cookie)).statusCode).toBe(404);
    expect((await e().api.get(url)).statusCode).toBe(401);
    expect((await e().api.get(`${url}?bg=1`, { cookie: s.cookie })).statusCode).toBe(200);
  });

  it("caps concurrent downloads per user, with a separate budget for ?bg=1", async () => {
    const { s, url } = await withTrack();
    e().store.hold = { first: 100 };
    const held = [e().api.get(url, { cookie: s.cookie }), e().api.get(url, { cookie: s.cookie })];
    await vi_waitFor(() => e().store.gets.length === 2);
    const third = await e().api.get(url, { cookie: s.cookie });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe("too_many_downloads");
    expect(third.headers["retry-after"]).toBe("5");
    const bg = e().api.get(`${url}?bg=1`, { cookie: s.cookie });
    await vi_waitFor(() => e().store.gets.length === 3);
    e().store.release();
    const all = await Promise.all([...held, bg]);
    expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    e().store.hold = null;
    expect((await get(url, s.cookie)).statusCode).toBe(200);
  });

  it("applies the ?bg=1 cap on its own", async () => {
    const { s, url } = await withTrack({ downloads: { maxPerUser: 2, maxBgPerUser: 1 } });
    e().store.hold = { first: 100 };
    const first = e().api.get(`${url}?bg=1`, { cookie: s.cookie });
    await vi_waitFor(() => e().store.gets.length === 1);
    const second = await e().api.get(`${url}?bg=1`, { cookie: s.cookie });
    expect(second.statusCode).toBe(429);
    e().store.release();
    expect((await first).statusCode).toBe(200);
  });
});

describe("no progress for music", () => {
  it("writes no progress row for streaming, downloading or plays and keeps albums out of the books APIs", async () => {
    const s = await setup();
    const id = s.abbey.trackIds[0] as string;
    const before = (await get("/api/progress", s.cookie)).json();
    await get(`/api/tracks/${id}/stream`, s.cookie);
    await get(`/api/tracks/${id}/download`, s.cookie);
    const play = await e().api.post(
      "/api/plays",
      playBody(id, { contextType: "album", contextId: s.abbey.albumId }),
      {
        cookie: s.cookie,
      },
    );
    expect(play.statusCode).toBe(200);
    expect(count("progress")).toBe(0);
    expect((await get("/api/progress", s.cookie)).json()).toEqual(before);
    expect(before).toEqual({ progress: [] });

    const put = await e().api.put(
      `/api/progress/books/${s.abbey.albumId}`,
      {
        positionMs: 1000,
        durationMs: 60_000,
        isFinished: false,
        clientUpdatedAt: T() - 1000,
        deviceId: DEVICE,
      },
      { cookie: s.cookie },
    );
    expect(put.statusCode).toBe(404);
    for (const track of s.abbey.trackIds.slice(0, 2)) {
      const t = await e().api.put(
        `/api/progress/books/${track}`,
        {
          positionMs: 1,
          durationMs: 60_000,
          isFinished: false,
          clientUpdatedAt: T() - 1000,
          deviceId: DEVICE,
        },
        { cookie: s.cookie },
      );
      expect(t.statusCode).toBe(404);
    }
    const bm = await e().api.put(
      "/api/bookmarks/b1",
      { itemId: s.abbey.albumId, positionMs: 1, note: "n", clientUpdatedAt: T() - 1000 },
      { cookie: s.cookie },
    );
    expect(bm.statusCode).toBe(404);
    const sync = SyncResponse.parse(
      (
        await e().api.post(
          "/api/sync",
          {
            progress: [
              {
                itemId: s.abbey.albumId,
                positionMs: 1,
                durationMs: 60_000,
                isFinished: false,
                clientUpdatedAt: T() - 1000,
                deviceId: DEVICE,
              },
            ],
          },
          { cookie: s.cookie },
        )
      ).json(),
    );
    expect(sync.progress[0]?.error?.code).toBe("not_found");
    expect(count("progress")).toBe(0);
    expect(count("bookmarks")).toBe(0);
  });

  it("never lists an album under continueListening", async () => {
    const s = await setup();
    await e().api.put(
      `/api/progress/books/${s.emma.itemId}`,
      {
        positionMs: 1000,
        durationMs: 60_000,
        isFinished: false,
        clientUpdatedAt: T() - 1000,
        deviceId: DEVICE,
      },
      { cookie: s.cookie },
    );
    for (const track of s.abbey.trackIds.slice(0, 3)) {
      await e().api.post("/api/plays", playBody(track as string), { cookie: s.cookie });
    }
    const home = HomeResponse.parse((await get("/api/home", s.cookie)).json());
    expect(home.continueListening.map((i) => i.title)).toEqual(["Emma"]);
    expect(home.continueListening.every((i) => i.kind === "book")).toBe(true);
    expect(count("progress")).toBe(1);
  });
});

describe("plays", () => {
  const row = (clientId: string) =>
    e()
      .opened.sqlite.prepare(
        "SELECT target_type, target_id, started_at, listened_ms, device_id, context_type, context_id FROM play_history WHERE client_id = ?",
      )
      .get(clientId) as
      | {
          target_type: string;
          target_id: string;
          started_at: number;
          listened_ms: number;
          device_id: string;
          context_type: string | null;
          context_id: string | null;
        }
      | undefined;

  it("enforces the play threshold: min(30 s, half of the track)", async () => {
    const s = await setup();
    const post = (body: unknown) => e().api.post("/api/plays", body, { cookie: s.cookie });
    const long = s.abbey.trackIds[0] as string; // 60 s: threshold 30 s
    const below = await post(playBody(long, { listenedMs: 29_999 }));
    expect(below.statusCode).toBe(400);
    expect(below.json().error.code).toBe("invalid_request");
    expect(count("play_history")).toBe(0);
    const ok = playBody(long, { listenedMs: 30_000 });
    const res = await post(ok);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ recorded: true });
    expect(row(ok.clientId)).toMatchObject({
      target_type: "track",
      target_id: long,
      listened_ms: 30_000,
      device_id: DEVICE,
      context_type: null,
      context_id: null,
    });
    // A 20 s track counts after 10 s (half of it).
    const short = s.mix.trackIds[0] as string;
    expect((await post(playBody(short, { listenedMs: 9_999 }))).statusCode).toBe(400);
    expect((await post(playBody(short, { listenedMs: 10_000 }))).json()).toEqual({
      recorded: true,
    });
    expect(count("play_history")).toBe(2);
    // Body validation.
    expect((await post({ ...playBody(long), clientId: "" })).statusCode).toBe(400);
    expect((await post({ ...playBody(long), listenedMs: -1 })).statusCode).toBe(400);
    expect((await post({ ...playBody(long), contextType: "bogus" })).statusCode).toBe(400);
    expect((await e().api.post("/api/plays", playBody(long))).statusCode).toBe(401);
  });

  it("is idempotent per clientId and counts only recorded plays", async () => {
    const s = await setup();
    const body = playBody(s.abbey.trackIds[0] as string);
    const post = () => e().api.post("/api/plays", body, { cookie: s.cookie });
    expect((await post()).json()).toEqual({ recorded: true });
    expect((await post()).json()).toEqual({ recorded: false });
    expect(count("play_history")).toBe(1);
    expect(await sample("sb_plays_total")).toBe(1);
    // The same clientId from another user is a different play.
    const other = await e().api.post("/api/plays", body, { cookie: s.friendCookie });
    expect(other.json()).toEqual({ recorded: true });
    expect(count("play_history")).toBe(2);
    expect(await sample("sb_plays_total")).toBe(2);
  });

  it("404s tracks the caller cannot see", async () => {
    const s = await setup();
    for (const id of [s.abbey.trackIds[3], s.ghost.trackIds[0], s.secret.trackIds[0], "nope"]) {
      const res = await e().api.post("/api/plays", playBody(id as string), { cookie: s.cookie });
      expect(res.statusCode, String(id)).toBe(404);
    }
    const res = await e().api.post("/api/plays", playBody(s.abbey.trackIds[0] as string), {
      cookie: s.outsiderCookie,
    });
    expect(res.statusCode).toBe(404);
    expect(count("play_history")).toBe(0);
  });

  it("stores a context the caller cannot see as null", async () => {
    const s = await setup();
    const track = s.abbey.trackIds[0] as string;
    const friendsList = await createPlaylist(s, "Friend list", [], s.friendCookie);
    const mine = await createPlaylist(s, "Mine");
    const cases: [string, Record<string, unknown>, [string | null, string | null]][] = [
      [
        "visible album",
        { contextType: "album", contextId: s.abbey.albumId },
        ["album", s.abbey.albumId],
      ],
      ["other library album", { contextType: "album", contextId: s.secret.albumId }, [null, null]],
      ["hidden album", { contextType: "album", contextId: s.ghost.albumId }, [null, null]],
      ["unknown album", { contextType: "album", contextId: "nope" }, [null, null]],
      ["own playlist", { contextType: "playlist", contextId: mine.id }, ["playlist", mine.id]],
      [
        "someone else's playlist",
        { contextType: "playlist", contextId: friendsList.id },
        [null, null],
      ],
      ["type without id", { contextType: "album", contextId: null }, [null, null]],
    ];
    for (const [label, ctx, expected] of cases) {
      const body = playBody(track, ctx);
      const res = await e().api.post("/api/plays", body, { cookie: s.cookie });
      expect(res.statusCode, label).toBe(200);
      expect(res.json(), label).toEqual({ recorded: true });
      const r = row(body.clientId);
      expect([r?.context_type, r?.context_id], label).toEqual(expected);
    }
  });

  it("clamps listened time and the start time like progress timestamps", async () => {
    const s = await setup();
    const track = s.abbey.trackIds[0] as string;
    const post = (over: Record<string, unknown>) => {
      const body = playBody(track, over);
      return e()
        .api.post("/api/plays", body, { cookie: s.cookie })
        .then((res) => ({ res, body }));
    };
    const big = await post({ listenedMs: 10 * 3_600_000 });
    expect(big.res.statusCode).toBe(200);
    expect(row(big.body.clientId)?.listened_ms).toBe(6 * 3_600_000);
    const future = await post({ startedAt: T() + 10 * 60_000 });
    expect(future.res.statusCode).toBe(200);
    expect(row(future.body.clientId)?.started_at).toBe(T());
    const near = await post({ startedAt: T() + 60_000 });
    expect(row(near.body.clientId)?.started_at).toBe(T() + 60_000);
    const old = await post({ startedAt: T() - 366 * 86_400_000 });
    expect(old.res.statusCode).toBe(400);
    expect(row(old.body.clientId)).toBeUndefined();
  });

  it("syncs a batch of plays with per-entry results and writes only play_history", async () => {
    const s = await setup();
    const good = playBody(s.abbey.trackIds[0] as string, {
      contextType: "album",
      contextId: s.abbey.albumId,
    });
    const good2 = playBody(s.dbl.trackIds[0] as string);
    const body = {
      plays: [
        good,
        playBody(s.abbey.trackIds[1] as string, { listenedMs: 100 }),
        playBody(s.secret.trackIds[0] as string),
        good2,
        good,
      ],
    };
    const tables = [
      "progress",
      "bookmarks",
      "playlists",
      "playlist_tracks",
      "items",
      "tracks",
      "files",
    ];
    const before = tables.map(count);
    const res = await e().api.post("/api/sync", body, { cookie: s.cookie });
    expect(res.statusCode).toBe(200);
    const parsed = SyncResponse.parse(res.json());
    expect(parsed.progress).toEqual([]);
    expect(parsed.bookmarks).toEqual([]);
    expect(parsed.plays).toEqual([
      { clientId: good.clientId, recorded: true, error: null },
      { clientId: body.plays[1]?.clientId, recorded: false, error: { code: "invalid_request" } },
      { clientId: body.plays[2]?.clientId, recorded: false, error: { code: "not_found" } },
      { clientId: good2.clientId, recorded: true, error: null },
      { clientId: good.clientId, recorded: false, error: null },
    ]);
    expect(tables.map(count)).toEqual(before);
    expect(count("play_history")).toBe(2);
    expect(row(good.clientId)?.context_id).toBe(s.abbey.albumId);
    expect(await sample("sb_plays_total")).toBe(2);
    // A replay of the whole batch records nothing new.
    const again = SyncResponse.parse(
      (await e().api.post("/api/sync", body, { cookie: s.cookie })).json(),
    );
    expect(again.plays.map((p) => p.recorded)).toEqual([false, false, false, false, false]);
    expect(count("play_history")).toBe(2);

    const tooMany = {
      plays: Array.from({ length: 201 }, () => playBody(s.abbey.trackIds[0] as string)),
    };
    expect((await e().api.post("/api/sync", tooMany, { cookie: s.cookie })).statusCode).toBe(400);
  });

  it("adds plays: [] to every sync response", async () => {
    const s = await setup();
    const res = await e().api.post("/api/sync", {}, { cookie: s.cookie });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ progress: [], bookmarks: [], plays: [] });
    const withProgress = SyncResponse.parse(
      (
        await e().api.post(
          "/api/sync",
          {
            progress: [
              {
                itemId: s.emma.itemId,
                positionMs: 1,
                durationMs: 60_000,
                isFinished: false,
                clientUpdatedAt: T() - 1000,
                deviceId: DEVICE,
              },
            ],
          },
          { cookie: s.cookie },
        )
      ).json(),
    );
    expect(withProgress.plays).toEqual([]);
    expect(withProgress.progress[0]?.applied).toBe(true);
  });
});

describe("home", () => {
  it("merges recently added books and albums newest first and skips hidden things", async () => {
    const s = await setup();
    const home = HomeResponse.parse((await get("/api/home", s.cookie)).json());
    expect(home.recentlyAdded.map((i) => `${i.kind}:${i.title}`)).toEqual([
      "album:Mixtape",
      "book:Emma",
      "album:Double Album",
      "album:Abbey Road",
    ]);
    expect(home.continueListening).toEqual([]);
    expect(home.shortcuts).toEqual([]);
    // The other library and the all-missing album never appear, not even for the admin's peers.
    const outsider = HomeResponse.parse((await get("/api/home", s.outsiderCookie)).json());
    const { rows, ...legacy } = outsider;
    expect(legacy).toEqual({
      continueListening: [],
      newEpisodes: [],
      recentlyAdded: [],
      shortcuts: [],
    });
    // The default rows are there and empty.
    expect(rows?.map((r) => [r.kind, r.items.length])).toEqual([
      ["shortcuts", 0],
      ["continue", 0],
      ["new_episodes", 0],
      ["recently_added", 0],
    ]);
    const admin = HomeResponse.parse((await get("/api/home", s.adminCookie)).json());
    expect(admin.recentlyAdded.map((i) => i.title)).toEqual([
      "Secret Album",
      "Mixtape",
      "Emma",
      "Double Album",
      "Abbey Road",
    ]);
    // Hiding an album's tracks removes it.
    for (const f of s.mix.fileIds) {
      e().opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE id = ?").run(f);
    }
    const after = HomeResponse.parse((await get("/api/home", s.cookie)).json());
    expect(titles(after.recentlyAdded)).toEqual(["Emma", "Double Album", "Abbey Road"]);
  });

  it("orders shortcuts by recency across books, albums and playlists, at most four", async () => {
    const s = await setup();
    const t = T();
    const mine = await createPlaylist(s, "Road trip", [s.dbl.trackIds[0] as string]);
    const post = (track: string, ctx: Record<string, unknown>, at: number) =>
      e().api.post("/api/plays", playBody(track, { ...ctx, startedAt: at }), { cookie: s.cookie });
    await e().api.put(
      `/api/progress/books/${s.emma.itemId}`,
      {
        positionMs: 1000,
        durationMs: 60_000,
        isFinished: false,
        clientUpdatedAt: t - 4000,
        deviceId: DEVICE,
      },
      { cookie: s.cookie },
    );
    await post(
      s.mix.trackIds[1] as string,
      { contextType: "album", contextId: s.mix.albumId },
      t - 6000,
    );
    await post(
      s.abbey.trackIds[0] as string,
      { contextType: "album", contextId: s.abbey.albumId },
      t - 3000,
    );
    await post(
      s.dbl.trackIds[0] as string,
      { contextType: "playlist", contextId: mine.id },
      t - 2000,
    );
    await post(
      s.dbl.trackIds[1] as string,
      { contextType: "album", contextId: s.dbl.albumId },
      t - 1000,
    );
    // A play without a context creates no tile.
    await post(s.mix.trackIds[2] as string, {}, t - 500);

    const tiles = async () =>
      HomeResponse.parse((await get("/api/home", s.cookie)).json()).shortcuts;
    const first = await tiles();
    expect(first).toEqual([
      { kind: "album", id: s.dbl.albumId, title: "Double Album", coverHash: null },
      { kind: "playlist", id: mine.id, title: "Road trip", coverHash: null, coverAlbumId: null },
      { kind: "album", id: s.abbey.albumId, title: "Abbey Road", coverHash: COVER },
      { kind: "book", id: s.emma.itemId, title: "Emma", coverHash: null },
    ]);

    // One shortcuts query feeds both: a longer row shows the same order, the legacy field keeps four.
    expect(
      (
        await e().api.put(
          "/api/home/layout",
          { layout: { version: 1, rows: [{ id: "s", kind: "shortcuts", limit: 6 }] } },
          { cookie: s.cookie },
        )
      ).statusCode,
    ).toBe(200);
    const home = HomeResponse.parse((await get("/api/home", s.cookie)).json());
    expect(home.shortcuts).toEqual(first);
    expect(home.rows?.[0]?.items.map((x) => x.id)).toEqual([
      ...first.map((x) => (x.kind === "liked" ? null : x.id)),
      s.mix.albumId,
    ]);

    // A playlist with a chosen cover album shows that album's art.
    expect(
      (
        await e().api.patch(
          `/api/playlists/${mine.id}`,
          { coverAlbumId: s.abbey.albumId },
          { cookie: s.cookie },
        )
      ).statusCode,
    ).toBe(200);
    expect((await tiles()).find((x) => x.kind === "playlist")).toEqual({
      kind: "playlist",
      id: mine.id,
      title: "Road trip",
      coverHash: COVER,
      coverAlbumId: s.abbey.albumId,
    });

    // Items that became invisible are skipped and the next most recent one fills the slot.
    for (const f of s.dbl.fileIds) {
      e().opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE id = ?").run(f);
    }
    expect((await tiles()).map((x) => x.title)).toEqual([
      "Road trip",
      "Abbey Road",
      "Emma",
      "Mixtape",
    ]);
    expect(
      (await e().api.delete(`/api/playlists/${mine.id}`, { cookie: s.cookie })).statusCode,
    ).toBe(204);
    expect((await tiles()).map((x) => x.title)).toEqual(["Abbey Road", "Emma", "Mixtape"]);
    // Losing the library hides the album tiles; the book remains.
    e().svc.libraries.removeGrant(s.m1.id, s.listener.id);
    expect((await tiles()).map((x) => x.title)).toEqual(["Emma"]);
  });
});

describe("playlists", () => {
  const post = (url: string, body: unknown, s: World) =>
    e().api.post(url, body, { cookie: s.cookie });

  it("creates with track ids, skipping what it cannot add", async () => {
    const s = await setup();
    const [a, b] = s.abbey.trackIds as [string, string];
    const res = await post(
      "/api/playlists",
      {
        name: "  Mix one  ",
        trackIds: [a, a, s.abbey.trackIds[3], s.secret.trackIds[0], "unknown", b],
      },
      s,
    );
    expect(res.statusCode).toBe(201);
    const p = PlaylistCreateResponse.parse(res.json());
    expect(p.name).toBe("Mix one");
    expect(p.skipped).toBe(4);
    expect(p.tracks.map((t) => t.id)).toEqual([a, b]);
    expect(p).toMatchObject({
      trackCount: 2,
      durationMs: 120_000,
      unavailableCount: 0,
      unavailableIds: [],
      createdAt: T(),
      updatedAt: T(),
    });
    const empty = await createPlaylist(s, "Empty");
    expect(empty).toMatchObject({ trackCount: 0, skipped: 0, tracks: [] });
  });

  it("creates from an album in play order", async () => {
    const s = await setup();
    const res = await post("/api/playlists", { name: "Whole album", albumId: s.dbl.albumId }, s);
    expect(res.statusCode).toBe(201);
    const p = PlaylistCreateResponse.parse(res.json());
    expect(titles(p.tracks)).toEqual(["Alpha Song", "Beta Song", "Gamma Song", "Delta Song"]);
    expect(p.skipped).toBe(0);
    // Hidden tracks of the album are not added.
    const abbey = PlaylistCreateResponse.parse(
      (await post("/api/playlists", { name: "Abbey", albumId: s.abbey.albumId }, s)).json(),
    );
    expect(abbey.trackCount).toBe(3);
    // Albums the caller cannot see are 404; both inputs at once is 400.
    expect(
      (await post("/api/playlists", { name: "X", albumId: s.secret.albumId }, s)).statusCode,
    ).toBe(404);
    expect(
      (await post("/api/playlists", { name: "X", albumId: s.ghost.albumId }, s)).statusCode,
    ).toBe(404);
    const both = await post(
      "/api/playlists",
      { name: "X", albumId: s.dbl.albumId, trackIds: [] },
      s,
    );
    expect(both.statusCode).toBe(400);
    expect(count("playlists")).toBe(2);
  });

  it("adds several albums at once, in order, and validates the body", async () => {
    const s = await setup();
    const p = await createPlaylist(s, "Bulk");
    const res = await post(
      `/api/playlists/${p.id}/tracks`,
      { albumIds: [s.dbl.albumId, s.abbey.albumId, s.dbl.albumId] },
      s,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ added: 7, skipped: 4 });
    const detail = await get(`/api/playlists/${p.id}`, s.cookie);
    expect(titles(detail.json().tracks).slice(0, 4)).toEqual([
      "Alpha Song",
      "Beta Song",
      "Gamma Song",
      "Delta Song",
    ]);
    // One album the caller cannot see fails the request; two selectors at once is 400.
    expect(
      (await post(`/api/playlists/${p.id}/tracks`, { albumIds: [s.secret.albumId] }, s)).statusCode,
    ).toBe(404);
    expect(
      (
        await post(
          `/api/playlists/${p.id}/tracks`,
          { albumIds: [s.dbl.albumId], albumId: s.dbl.albumId },
          s,
        )
      ).statusCode,
    ).toBe(400);
    expect((await post(`/api/playlists/${p.id}/tracks`, { albumIds: [] }, s)).statusCode).toBe(200);
  });

  it("validates names and enforces case-insensitive uniqueness per user", async () => {
    const s = await setup();
    await createPlaylist(s, "Chill");
    const dup = await post("/api/playlists", { name: "cHILL" }, s);
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("name_taken");
    expect((await post("/api/playlists", { name: " chill " }, s)).statusCode).toBe(409);
    for (const name of ["", "   ", "x".repeat(101)]) {
      expect((await post("/api/playlists", { name }, s)).statusCode, name).toBe(400);
    }
    expect((await post("/api/playlists", { name: "x".repeat(100) }, s)).statusCode).toBe(201);
    expect((await post("/api/playlists", {}, s)).statusCode).toBe(400);

    const other = await createPlaylist(s, "Loud");
    const clash = await e().api.patch(
      `/api/playlists/${other.id}`,
      { name: "CHILL" },
      { cookie: s.cookie },
    );
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("name_taken");
    // Renaming to a different case of its own name is allowed.
    const own = await e().api.patch(
      `/api/playlists/${other.id}`,
      { name: "LOUD" },
      { cookie: s.cookie },
    );
    expect(own.statusCode).toBe(200);
    expect(own.json().name).toBe("LOUD");
    expect(
      (await e().api.patch(`/api/playlists/${other.id}`, { name: "" }, { cookie: s.cookie }))
        .statusCode,
    ).toBe(400);
    expect(
      (await e().api.patch("/api/playlists/nope", { name: "Z" }, { cookie: s.cookie })).statusCode,
    ).toBe(404);
  });

  it("renames, lists most recently updated first and flags containsTrack", async () => {
    const s = await setup();
    const [a, b] = s.abbey.trackIds as [string, string];
    const one = await createPlaylist(s, "One", [a]);
    e().clock.t += 1000;
    const two = await createPlaylist(s, "Two", [b]);
    e().clock.t += 1000;
    const three = await createPlaylist(s, "Three");
    const list = PlaylistsResponse.parse((await get("/api/playlists", s.cookie)).json());
    expect(list.playlists.map((p) => p.name)).toEqual(["Three", "Two", "One"]);
    expect(list.playlists.every((p) => !("containsTrack" in p))).toBe(true);
    expect(list.playlists.map((p) => p.trackCount)).toEqual([0, 1, 1]);

    const flagged = PlaylistsResponse.parse(
      (await get(`/api/playlists?trackId=${a}`, s.cookie)).json(),
    );
    expect(flagged.playlists.map((p) => [p.name, p.containsTrack])).toEqual([
      ["Three", false],
      ["Two", false],
      ["One", true],
    ]);
    // Renaming moves the playlist to the top and returns the summary.
    e().clock.t += 1000;
    const renamed = await e().api.patch(
      `/api/playlists/${one.id}`,
      { name: "Uno" },
      { cookie: s.cookie },
    );
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({
      id: one.id,
      name: "Uno",
      trackCount: 1,
      updatedAt: T(),
    });
    expect(
      PlaylistsResponse.parse((await get("/api/playlists", s.cookie)).json()).playlists[0]?.id,
    ).toBe(one.id);
    void two;
    void three;
  });

  it("adds tracks and albums, skipping duplicates, and moves updated_at only when something was added", async () => {
    const s = await setup();
    const [a, b, c] = s.abbey.trackIds as [string, string, string];
    const p = await createPlaylist(s, "Adds", [a]);
    const at = p.updatedAt;
    const url = `/api/playlists/${p.id}/tracks`;

    e().clock.t += 1000;
    const noop = await post(url, { trackIds: [a, s.secret.trackIds[0], "unknown"] }, s);
    expect(noop.statusCode).toBe(200);
    expect(PlaylistAddResponse.parse(noop.json())).toEqual({ added: 0, skipped: 3 });
    expect(
      PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json()).updatedAt,
    ).toBe(at);

    const album = await post(url, { albumId: s.abbey.albumId }, s);
    expect(PlaylistAddResponse.parse(album.json())).toEqual({ added: 2, skipped: 1 });
    const detail = PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json());
    expect(detail.tracks.map((t) => t.id)).toEqual([a, b, c]);
    expect(detail.updatedAt).toBe(T());
    const positions = e()
      .opened.sqlite.prepare(
        "SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
      )
      .all(p.id);
    expect(positions).toEqual([
      { track_id: a, position: 0 },
      { track_id: b, position: 1 },
      { track_id: c, position: 2 },
    ]);

    const again = await post(url, { albumId: s.abbey.albumId }, s);
    expect(PlaylistAddResponse.parse(again.json())).toEqual({ added: 0, skipped: 3 });
    // Exactly one of trackIds and albumId; the album must be reachable.
    expect((await post(url, {}, s)).statusCode).toBe(400);
    expect((await post(url, { trackIds: [a], albumId: s.abbey.albumId }, s)).statusCode).toBe(400);
    expect((await post(url, { albumId: s.secret.albumId }, s)).statusCode).toBe(404);
    expect((await post("/api/playlists/nope/tracks", { trackIds: [a] }, s)).statusCode).toBe(404);
    expect(
      (await post(url, { trackIds: Array.from({ length: 501 }, (_, i) => `t${i}`) }, s)).statusCode,
    ).toBe(400);
    // Added in the given order.
    const q = await createPlaylist(s, "Order");
    await post(`/api/playlists/${q.id}/tracks`, { trackIds: [c, a, b] }, s);
    expect(
      PlaylistDetail.parse((await get(`/api/playlists/${q.id}`, s.cookie)).json()).tracks.map(
        (t) => t.id,
      ),
    ).toEqual([c, a, b]);
  });

  it("applies the per-user and per-playlist caps", async () => {
    const s = await setup({ playlistLimits: { maxPerUser: 2, maxTracks: 3 } });
    const ids = [...s.abbey.trackIds.slice(0, 3), ...s.dbl.trackIds] as string[];
    const full = await post("/api/playlists", { name: "Too big", trackIds: ids.slice(0, 4) }, s);
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("playlist_full");
    expect(count("playlists")).toBe(0);
    const a = await createPlaylist(s, "A", ids.slice(0, 3));
    const over = await post(`/api/playlists/${a.id}/tracks`, { trackIds: [ids[3]] }, s);
    expect(over.statusCode).toBe(409);
    expect(over.json().error.code).toBe("playlist_full");
    // Duplicates add nothing, so they fit even in a full playlist.
    expect(
      PlaylistAddResponse.parse(
        (await post(`/api/playlists/${a.id}/tracks`, { trackIds: [ids[0]] }, s)).json(),
      ),
    ).toEqual({ added: 0, skipped: 1 });
    expect(count("playlist_tracks")).toBe(3);
    await createPlaylist(s, "B");
    const limit = await post("/api/playlists", { name: "C" }, s);
    expect(limit.statusCode).toBe(409);
    expect(limit.json().error.code).toBe("playlist_limit");
    // Another user has their own budget.
    await createPlaylist(s, "C", [], s.friendCookie);
  });

  it("removes a track, compacting positions, and answers 204 for a missing entry", async () => {
    const s = await setup();
    const [a, b, c] = s.abbey.trackIds as [string, string, string];
    const p = await createPlaylist(s, "Trim", [a, b, c]);
    e().clock.t += 1000;
    const del = (trackId: string, id = p.id) =>
      e().api.delete(`/api/playlists/${id}/tracks/${trackId}`, { cookie: s.cookie });
    expect((await del(b)).statusCode).toBe(204);
    const rows = () =>
      e()
        .opened.sqlite.prepare(
          "SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
        )
        .all(p.id);
    expect(rows()).toEqual([
      { track_id: a, position: 0 },
      { track_id: c, position: 1 },
    ]);
    expect(
      PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json()).updatedAt,
    ).toBe(T());
    expect((await del(b)).statusCode).toBe(204);
    expect((await del("unknown")).statusCode).toBe(204);
    expect(rows()).toHaveLength(2);
    expect((await del(a, "nope")).statusCode).toBe(404);
    expect((await del(a)).statusCode).toBe(204);
    expect(rows()).toEqual([{ track_id: c, position: 0 }]);
  });

  it("deletes playlists, and deleting a missing one is 204", async () => {
    const s = await setup();
    const p = await createPlaylist(s, "Bye", [s.abbey.trackIds[0] as string]);
    expect((await e().api.delete(`/api/playlists/${p.id}`, { cookie: s.cookie })).statusCode).toBe(
      204,
    );
    expect((await get(`/api/playlists/${p.id}`, s.cookie)).statusCode).toBe(404);
    expect((await e().api.delete(`/api/playlists/${p.id}`, { cookie: s.cookie })).statusCode).toBe(
      204,
    );
    expect((await e().api.delete("/api/playlists/never", { cookie: s.cookie })).statusCode).toBe(
      204,
    );
    expect(count("playlist_tracks")).toBe(0);
    expect((await e().api.delete(`/api/playlists/${p.id}`)).statusCode).toBe(401);
  });

  it("reorders only with the exact set of entries, unavailable ones included", async () => {
    const s = await setup();
    e().svc.libraries.setGrant({ libraryId: s.m2.id, userId: s.listener.id, role: "listener" });
    const [a, b] = s.abbey.trackIds as [string, string];
    const hidden = s.secret.trackIds[0] as string;
    const p = await createPlaylist(s, "Sort me", [a, hidden, b]);
    e().svc.libraries.removeGrant(s.m2.id, s.listener.id);
    const url = `/api/playlists/${p.id}/order`;
    const put = (trackIds: string[]) => e().api.put(url, { trackIds }, { cookie: s.cookie });

    for (const wrong of [[a, b], [a, hidden], [a, hidden, b, b], [a, hidden, "unknown"], []]) {
      const res = await put(wrong);
      expect(res.statusCode, wrong.join()).toBe(409);
      expect(res.json().error.code).toBe("order_mismatch");
    }
    const unchanged = PlaylistDetail.parse((await get(`/api/playlists/${p.id}`, s.cookie)).json());
    expect(unchanged.tracks.map((t) => t.id)).toEqual([a, b]);
    expect(unchanged.unavailableIds).toEqual([hidden]);
    expect(unchanged.updatedAt).toBe(p.updatedAt);

    e().clock.t += 1000;
    const ok = await put([b, hidden, a]);
    expect(ok.statusCode).toBe(200);
    const detail = PlaylistDetail.parse(ok.json());
    expect(detail.tracks.map((t) => t.id)).toEqual([b, a]);
    expect(detail.unavailableIds).toEqual([hidden]);
    expect(detail.updatedAt).toBe(T());
    const order = e()
      .opened.sqlite.prepare(
        "SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
      )
      .all(p.id)
      .map((r) => (r as { track_id: string }).track_id);
    expect(order).toEqual([b, hidden, a]);
    expect(
      (await e().api.put("/api/playlists/nope/order", { trackIds: [] }, { cookie: s.cookie }))
        .statusCode,
    ).toBe(404);
    expect((await e().api.put(url, {}, { cookie: s.cookie })).statusCode).toBe(400);
  });

  it("limits writes with the per-session write limiter", async () => {
    const s = await setup();
    let last = 0;
    for (let i = 0; i < 121; i++) {
      last = (await e().api.delete("/api/playlists/never", { cookie: s.cookie })).statusCode;
    }
    expect(last).toBe(429);
    // The limit is per session: another session is unaffected, and reads are not limited.
    expect((await get("/api/playlists", s.cookie)).statusCode).toBe(200);
    expect((await post("/api/playlists", { name: "Blocked" }, s)).statusCode).toBe(429);
    expect(
      (await e().api.post("/api/playlists", { name: "Free" }, { cookie: s.friendCookie }))
        .statusCode,
    ).toBe(201);
  });
});

describe("libraries and metrics", () => {
  it("reports the visible album count as itemCount for a music library", async () => {
    const s = await setup();
    const mine = LibrariesResponse.parse((await get("/api/libraries", s.cookie)).json());
    expect(mine.libraries.map((l) => [l.name, l.kind, l.itemCount])).toEqual([
      ["Books", "book", 1],
      ["Music", "music", 3],
    ]);
    const admin = LibrariesResponse.parse((await get("/api/libraries", s.adminCookie)).json());
    const counts = Object.fromEntries(admin.libraries.map((l) => [l.name, l.itemCount]));
    expect(counts).toEqual({ Books: 1, Music: 3, "Other Music": 1 });
    e()
      .opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE id = ?")
      .run(s.dbl.fileIds[0]);
    expect(
      LibrariesResponse.parse((await get("/api/libraries", s.cookie)).json()).libraries.find(
        (l) => l.name === "Music",
      )?.itemCount,
    ).toBe(3);
    for (const f of s.dbl.fileIds) {
      e().opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE id = ?").run(f);
    }
    expect(
      LibrariesResponse.parse((await get("/api/libraries", s.cookie)).json()).libraries.find(
        (l) => l.name === "Music",
      )?.itemCount,
    ).toBe(2);
  });

  it("exposes sb_plays_total, sb_playlists and sb_tracks", async () => {
    const s = await setup();
    expect(await sample("sb_plays_total")).toBe(0);
    expect(await sample("sb_playlists")).toBe(0);
    expect(await sample(`sb_tracks{library="${s.m1.id}"}`)).toBe(11);
    expect(await sample(`sb_tracks{library="${s.m2.id}"}`)).toBe(2);
    await createPlaylist(s, "Metric");
    await createPlaylist(s, "Metric 2", [], s.friendCookie);
    await e().api.post("/api/plays", playBody(s.abbey.trackIds[0] as string), { cookie: s.cookie });
    expect(await sample("sb_plays_total")).toBe(1);
    expect(await sample("sb_playlists")).toBe(2);
    const text = await e().metrics.registry.metrics();
    expect(text).toContain("sb_musicbrainz_pending");
    expect(text).toMatch(/sb_items\{[^}]*kind="album"[^}]*\} 3/);
    // No label carries a title, a name or a user.
    for (const word of ["Abbey", "Beatles", "listener", "Metric"]) expect(text).not.toContain(word);
  });
});

describe("caching of the music routes", () => {
  it("serves album covers like book covers, 404s the rest, and everything else is no-store", async () => {
    const s = await setup();
    writeCover();
    const cover = await get(`/api/items/${s.abbey.albumId}/cover?size=thumb&v=${COVER}`, s.cookie);
    expect(cover.statusCode).toBe(200);
    expect(cover.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(cover.headers["content-type"]).toBe("image/jpeg");
    const etag = cover.headers.etag as string;
    expect(etag).toContain(COVER);
    const again = await e().api.get(`/api/items/${s.abbey.albumId}/cover`, {
      cookie: s.cookie,
      headers: { "if-none-match": etag },
    });
    expect(again.statusCode).toBe(304);
    for (const id of [s.dbl.albumId, s.secret.albumId, s.ghost.albumId, "nope"]) {
      const res = await get(`/api/items/${id}/cover`, s.cookie);
      expect(res.statusCode, id).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
    }

    // Every music route answers no-store, on success and on failure.
    const p = await createPlaylist(s, "Sweep", [s.abbey.trackIds[0] as string]);
    const track = s.abbey.trackIds[0] as string;
    const play = playBody(track);
    const covered: [string, string, string, unknown?][] = [
      ["GET", "/api/albums", "/api/albums"],
      ["GET", "/api/albums/:id", `/api/albums/${s.abbey.albumId}`],
      ["GET", "/api/artists", "/api/artists"],
      ["GET", "/api/artists/:id", `/api/artists/${s.dbl.artistIds.get("Solo Person")}`],
      ["GET", "/api/tracks", "/api/tracks"],
      ["GET", "/api/tracks/:id", `/api/tracks/${s.abbey.trackIds[0]}`],
      ["GET", "/api/music/genres", "/api/music/genres"],
      ["GET", "/api/music/genres/:id", `/api/music/genres/${s.genreIds.Rock}`],
      ["GET", "/api/music/genres/:id/track-ids", `/api/music/genres/${s.genreIds.Rock}/track-ids`],
      ["GET", "/api/music/search", "/api/music/search?q=abbey"],
      ["GET", "/api/tracks/:id/stream", `/api/tracks/${track}/stream`],
      ["POST", "/api/tracks/streams", "/api/tracks/streams", { trackIds: [track] }],
      ["GET", "/api/tracks/:id/download", `/api/tracks/${track}/download`],
      ["GET", "/api/playlists", "/api/playlists"],
      ["POST", "/api/playlists", "/api/playlists", { name: "Swept" }],
      ["GET", "/api/playlists/:id", `/api/playlists/${p.id}`],
      ["PATCH", "/api/playlists/:id", `/api/playlists/${p.id}`, { name: "Swept 2" }],
      ["GET", "/api/playlists/:id/tag-play", `/api/playlists/${p.id}/tag-play`],
      ["PUT", "/api/playlists/:id/tag-play", `/api/playlists/${p.id}/tag-play`, {}],
      ["DELETE", "/api/playlists/:id/tag-play", `/api/playlists/${p.id}/tag-play`],
      [
        "POST",
        "/api/playlists/:id/tracks",
        `/api/playlists/${p.id}/tracks`,
        { trackIds: [s.abbey.trackIds[1]] },
      ],
      [
        "PUT",
        "/api/playlists/:id/order",
        `/api/playlists/${p.id}/order`,
        { trackIds: [track, s.abbey.trackIds[1]] },
      ],
      ["DELETE", "/api/playlists/:id/tracks/:trackId", `/api/playlists/${p.id}/tracks/${track}`],
      ["DELETE", "/api/playlists/:id", `/api/playlists/${p.id}`],
      ["POST", "/api/plays", "/api/plays", play],
      ["GET", "/api/home", "/api/home"],
      // Phase 8: likes, home rows, radio, smart playlists.
      ["PUT", "/api/tracks/:id/like", `/api/tracks/${track}/like`, {}],
      ["DELETE", "/api/tracks/:id/like", `/api/tracks/${track}/like`],
      ["POST", "/api/likes", "/api/likes", { trackIds: [track], liked: true }],
      ["GET", "/api/likes", "/api/likes"],
      ["GET", "/api/likes/ids", "/api/likes/ids"],
      ["GET", "/api/music/home", "/api/music/home"],
      ["POST", "/api/music/radio", "/api/music/radio", { seed: { type: "track", id: track } }],
      [
        "POST",
        "/api/playlists/preview",
        "/api/playlists/preview",
        {
          rules: {
            match: "all",
            rules: [{ field: "title", op: "contains", value: "a" }],
            sort: { field: "title", order: "asc" },
            limit: 10,
          },
        },
      ],
      ["POST", "/api/playlists/:id/freeze", `/api/playlists/${p.id}/freeze`, {}],
      ["POST", "/api/playlists/:id/reshuffle", `/api/playlists/${p.id}/reshuffle`, {}],
      ["POST", "/api/sync", "/api/sync", { plays: [playBody(track)] }],
      ["GET", "/api/libraries", "/api/libraries"],
    ];
    // Guard: a new music route cannot slip past this sweep.
    const known = new Set(covered.map(([m, pattern]) => `${m} ${pattern}`));
    const music = /^\/api\/(albums|artists|tracks|music|playlists|plays)(\/|$)/;
    for (const r of e().app.routeTable) {
      if (music.test(r.url))
        expect(known.has(`${r.method} ${r.url}`), `${r.method} ${r.url}`).toBe(true);
    }
    const call = (method: string, url: string, body: unknown, cookie: string) =>
      e().api[method.toLowerCase() as "get"](
        url,
        ...((method === "GET" || method === "DELETE" ? [{ cookie }] : [body ?? {}, { cookie }]) as [
          never,
        ]),
      ) as ReturnType<typeof get>;
    for (const [method, , url, body] of covered) {
      const res = await call(method, url, body, s.cookie);
      expect(res.headers["cache-control"], `${method} ${url} -> ${res.statusCode}`).toBe(
        "no-store",
      );
    }
    // The same routes with unknown ids, an outsider and no session.
    for (const [method, pattern, , body] of covered) {
      const url = pattern.replace(/:[A-Za-z]+/g, "x");
      for (const cookie of [s.outsiderCookie, s.cookie]) {
        const res = await call(method, url, body, cookie);
        expect(res.headers["cache-control"], `${method} ${url} -> ${res.statusCode}`).toBe(
          "no-store",
        );
      }
      const anon = await e().api[method.toLowerCase() as "get"](
        url,
        ...((method === "GET" || method === "DELETE" ? [] : [body ?? {}]) as [never]),
      );
      expect(anon.statusCode, `${method} ${url}`).toBe(401);
      expect(anon.headers["cache-control"]).toBe("no-store");
    }
  });
});

describe("genres", () => {
  it("lists genres with visible album and track counts, by name", async () => {
    const s = await setup();
    const res = await get("/api/music/genres", s.cookie);
    expect(res.statusCode).toBe(200);
    const { genres } = GenresResponse.parse(res.json());
    // The missing track's `Skiffle` does not count; `Rock` counts only its visible tracks.
    expect(genres.map((g) => [g.name, g.albumCount, g.trackCount])).toEqual([
      ["Jazz", 1, 1],
      ["Pop", 1, 2],
      ["Rock", 1, 2],
    ]);
    expect(genres.every((g) => g.libraryId === s.m1.id)).toBe(true);
  });

  it("shows nothing from a library the caller has no grant on", async () => {
    const s = await setup();
    const listed = GenresResponse.parse((await get("/api/music/genres", s.cookie)).json());
    expect(listed.genres.map((g) => g.name)).not.toContain("Forbidden");
    expect(GenresResponse.parse((await get("/api/music/genres", s.outsiderCookie)).json())).toEqual(
      { genres: [] },
    );
    // Narrowing to a library the caller cannot reach is a 404, like albums.
    expect((await get(`/api/music/genres?library=${s.m2.id}`, s.cookie)).statusCode).toBe(404);
    const admin = GenresResponse.parse((await get("/api/music/genres", s.adminCookie)).json());
    expect(admin.genres.map((g) => g.name)).toContain("Forbidden");
    // Genre ids of another library answer 404 for detail and ids, not an empty list.
    const forbidden = s.genreIds["m2:Forbidden"];
    for (const url of [
      `/api/music/genres/${forbidden}`,
      `/api/music/genres/${forbidden}/track-ids`,
    ]) {
      expect((await get(url, s.cookie)).statusCode, url).toBe(404);
      expect((await get(url, s.outsiderCookie)).statusCode, url).toBe(404);
      expect((await get(url, s.adminCookie)).statusCode, url).toBe(200);
    }
    // The same name in two libraries is two genres; the listener's Rock holds none of M2's tracks.
    const rock = GenreDetail.parse(
      (await get(`/api/music/genres/${s.genreIds.Rock}`, s.cookie)).json(),
    );
    expect(titles(rock.tracks)).toEqual(["Come Together", "Something"]);
    const r = MusicSearchResponse.parse((await get("/api/music/search?q=forbid", s.cookie)).json());
    expect(r.genres).toEqual([]);
  });

  it("returns the genre with its albums and a page of tracks", async () => {
    const s = await setup();
    const res = await get(`/api/music/genres/${s.genreIds.Pop}`, s.cookie);
    const d = GenreDetail.parse(res.json());
    expect(d.genre).toMatchObject({ name: "Pop", albumCount: 1, trackCount: 2 });
    expect(d.albums.map((a) => a.title)).toEqual(["Abbey Road"]);
    expect(d.total).toBe(2);
    expect(titles(d.tracks)).toEqual(["Something", "Octopus's Garden"]);
    expect(d.tracks[0]?.genres?.map((g) => g.name)).toEqual(["Rock", "Pop"]);

    const page = GenreDetail.parse(
      (await get(`/api/music/genres/${s.genreIds.Pop}?limit=1&offset=1`, s.cookie)).json(),
    );
    expect(titles(page.tracks)).toEqual(["Octopus's Garden"]);
    expect(page.total).toBe(2);
    expect(page.albums).toHaveLength(1);
    expect((await get("/api/music/genres/nope", s.cookie)).statusCode).toBe(404);
    expect((await get(`/api/music/genres/${s.genreIds.Pop}?limit=0`, s.cookie)).statusCode).toBe(
      400,
    );
  });

  it("gives track ids for play all, capped, with the real total", async () => {
    const s = await setup();
    const ids = GenreTrackIds.parse(
      (await get(`/api/music/genres/${s.genreIds.Rock}/track-ids`, s.cookie)).json(),
    );
    expect(ids).toEqual({ trackIds: [s.abbey.trackIds[0], s.abbey.trackIds[1]], total: 2 });
    // Over the cap: 600 tracks in one genre give 500 ids and total 600.
    seedAlbum(e(), {
      libraryId: s.m1.id,
      title: "Big",
      albumArtist: "Big Band",
      tracks: Array.from({ length: 600 }, (_, i) => ({ title: `T${i}`, genres: ["Huge"] })),
    });
    const all = GenresResponse.parse((await get("/api/music/genres", s.cookie)).json());
    const id = all.genres.find((g) => g.name === "Huge")?.id;
    const capped = GenreTrackIds.parse(
      (await get(`/api/music/genres/${id}/track-ids`, s.cookie)).json(),
    );
    expect(capped.trackIds).toHaveLength(GENRE_TRACK_IDS_MAX);
    expect(capped.total).toBe(600);
    expect(new Set(capped.trackIds).size).toBe(GENRE_TRACK_IDS_MAX);
  });

  it("puts genres on album detail and track summaries", async () => {
    const s = await setup();
    const album = AlbumDetail.parse((await get(`/api/albums/${s.abbey.albumId}`, s.cookie)).json());
    // Rock and Pop both have two visible tracks (the hidden track's Skiffle is not listed).
    expect(album.genres.map((g) => g.name)).toEqual(["Pop", "Rock"]);
    expect(album.tracks.map((t) => t.genres?.map((g) => g.name))).toEqual([
      ["Rock"],
      ["Rock", "Pop"],
      ["Pop"],
    ]);
    const none = AlbumDetail.parse((await get(`/api/albums/${s.mix.albumId}`, s.cookie)).json());
    expect(none.genres).toEqual([]);
    expect(none.tracks.every((t) => t.genres?.length === 0)).toBe(true);
  });

  it("finds genres by name in music search", async () => {
    const s = await setup();
    const hit = MusicSearchResponse.parse((await get("/api/music/search?q=ro", s.cookie)).json());
    expect(hit.genres?.map((g) => g.name)).toEqual(["Rock"]);
    expect((await get("/api/music/search?q=100%25", s.cookie)).statusCode).toBeLessThan(500);
  });
});
