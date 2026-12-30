import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BuildFn } from "../../src/shares/clip.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";
import { feedXml, makePodcastEnv, type PodcastEnv, Publisher } from "../helpers/podcast-env.js";

let env: PodcastEnv | undefined;
let pub: Publisher;
beforeAll(async () => {
  pub = await new Publisher().start();
});
afterAll(async () => {
  await pub.close();
});
afterEach(async () => {
  if (env) {
    await env.pods.idle().catch(() => undefined);
    await env.shares.idle();
    env.cleanup();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
  env = undefined;
});

/** A clip builder that writes a stub file (no ffmpeg in these tests). */
const build: BuildFn = async (_source, _startMs, _endMs, out) => {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.alloc(9000, 1));
  return { ok: true, bytes: 9000 };
};

/** A server admin, two members, and a sermon, a music and a book library with one item each. */
async function setup() {
  const e = makePodcastEnv({ shares: { build, waitMs: 3000 } });
  env = e;
  const admin = await e.addUser("admin", { admin: true });
  const alice = await e.addUser("alice");
  const bob = await e.addUser("bobby");
  const sermons = e.svc.libraries.create({ name: "Messages", kind: "sermon", prefix: "sermons/" });
  const music = e.svc.libraries.create({ name: "Tunes", kind: "music", prefix: "music/" });
  const books = e.svc.libraries.create({ name: "Shelf", kind: "book", prefix: "books/" });
  const pods = e.svc.libraries.create({ name: "Shows", kind: "podcast", prefix: "shows/" });
  for (const u of [alice, bob]) {
    for (const lib of [sermons, music, books, pods]) {
      e.svc.libraries.setGrant({ libraryId: lib.id, userId: u.id, role: "listener" });
    }
  }
  const sermon = e.seed({
    libraryId: sermons.id,
    sourceKey: "sermons/Pastor Example/Faith.mp3",
    title: "Faith",
    authors: ["Pastor Example"],
    files: [{ key: "sermons/Pastor Example/Faith.mp3", size: 10, durationMs: 600_000 }],
  });
  const book = e.seed({
    libraryId: books.id,
    sourceKey: "books/Austen/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/Austen/Emma/a.mp3", size: 10, durationMs: 600_000, etag: "e1" }],
  });
  const album = seedAlbum(e as unknown as MediaEnv, {
    libraryId: music.id,
    title: "Abbey Road",
    albumArtist: "The Beatles",
    tracks: [{ title: "Come Together", etag: "t1" }],
  });
  pub.feed("/hidden-feed.xml", () =>
    feedXml({
      title: "Show One",
      items: [
        {
          guid: "g1",
          title: "Pilot",
          pubDate: e.clock.t - 1000,
          url: pub.url("/long.mp3"),
          duration: "0:12",
        },
      ],
    }),
  );
  const adminAuth = { cookie: await e.cookieFor(admin) };
  const added = await e.api.post(
    "/api/podcasts",
    { libraryId: pods.id, feedUrl: pub.url("/hidden-feed.xml") },
    adminAuth,
  );
  const show = added.json().id as string;
  const eps = (await e.api.get(`/api/podcasts/${show}/episodes`, adminAuth)).json().episodes as {
    id: string;
  }[];
  const episode = eps[0]?.id as string;
  e.svc.libraries.setGrant({ libraryId: pods.id, userId: alice.id, role: "library_admin" });
  return {
    e,
    pods,
    show,
    episode,
    admin,
    alice,
    bob,
    sermons,
    music,
    books,
    sermon,
    book,
    album,
    adminAuth,
    aliceAuth: { cookie: await e.cookieFor(alice) },
    bobAuth: { cookie: await e.cookieFor(bob) },
  };
}
type S = Awaited<ReturnType<typeof setup>>;

const hide = (s: S, auth: { cookie: string }, ids: string[]) =>
  s.e.api.patch("/api/me/preferences", { hiddenLibraries: ids }, auth);
const meLibs = async (s: S, auth: { cookie: string }) => {
  const me = (await s.e.api.get("/api/me", auth)).json();
  return {
    shown: (me.libraries as { id: string }[]).map((l) => l.id).sort(),
    hidden: (me.hiddenLibraries as { id: string; name: string; kind: string }[]).map((l) => ({
      id: l.id,
      name: l.name,
      kind: l.kind,
    })),
  };
};

describe("hiding a library for one's own account", () => {
  it("moves it from /api/me libraries to hiddenLibraries, and restores it when un-hidden", async () => {
    const s = await setup();
    expect((await meLibs(s, s.aliceAuth)).hidden).toEqual([]);
    const r = await hide(s, s.aliceAuth, [s.sermons.id]);
    expect(r.statusCode).toBe(200);
    expect(r.json().preferences.hiddenLibraries).toEqual([s.sermons.id]);
    const after = await meLibs(s, s.aliceAuth);
    expect(after.shown).toEqual([s.music.id, s.books.id, s.pods.id].sort());
    expect(after.hidden).toEqual([{ id: s.sermons.id, name: "Messages", kind: "sermon" }]);
    await hide(s, s.aliceAuth, []);
    const back = await meLibs(s, s.aliceAuth);
    expect(back.shown).toEqual([s.sermons.id, s.music.id, s.books.id, s.pods.id].sort());
    expect(back.hidden).toEqual([]);
  });

  it("removes its items from browse, search, home, sermon lists and by-id reads and streams", async () => {
    const s = await setup();
    const { e, aliceAuth: a } = s;
    expect((await e.api.get("/api/sermons", a)).json().items).toHaveLength(1);
    expect((await e.api.get(`/api/sermons/${s.sermon.itemId}`, a)).statusCode).toBe(200);
    expect((await e.api.get(`/api/items/${s.sermon.itemId}/stream`, a)).statusCode).toBe(200);
    expect((await e.api.get("/api/music/search?q=Abbey", a)).json().albums).toHaveLength(1);
    const pl = await e.api.post(
      "/api/playlists",
      { name: "Mix", trackIds: [s.album.trackIds[0]] },
      a,
    );
    const plId = pl.json().id ?? pl.json().playlist?.id;
    expect((await e.api.get(`/api/playlists/${plId}`, a)).json().tracks).toHaveLength(1);
    await hide(s, a, [s.sermons.id, s.music.id]);

    // sermons
    expect((await e.api.get("/api/sermons", a)).json().items).toEqual([]);
    expect((await e.api.get(`/api/sermons/${s.sermon.itemId}`, a)).statusCode).toBe(404);
    expect((await e.api.get(`/api/items/${s.sermon.itemId}/stream`, a)).statusCode).toBe(404);
    // books stay
    expect((await e.api.get(`/api/items/${s.book.itemId}`, a)).statusCode).toBe(200);
    expect((await e.api.get("/api/items?q=Emma", a)).json().items).toHaveLength(1);
    expect((await e.api.get("/api/items?q=Faith", a)).json().items).toEqual([]);
    // music
    const trackId = s.album.trackIds[0] as string;
    expect((await e.api.get("/api/albums", a)).json().albums).toEqual([]);
    expect((await e.api.get(`/api/albums/${s.album.albumId}`, a)).statusCode).toBe(404);
    expect((await e.api.get(`/api/tracks/${trackId}`, a)).statusCode).toBe(404);
    expect((await e.api.get(`/api/tracks/${trackId}/stream`, a)).statusCode).toBe(404);
    const batch = await e.api.post("/api/tracks/streams", { trackIds: [trackId] }, a);
    expect(batch.json().tracks).toEqual([]);
    expect((await e.api.get("/api/music/search?q=Abbey", a)).json().albums).toEqual([]);
    // a playlist's track list drops the hidden library's tracks
    expect((await e.api.get(`/api/playlists/${plId}`, a)).json().tracks).toEqual([]);
    // home
    expect(JSON.stringify((await e.api.get("/api/home", a)).json())).not.toContain("Abbey Road");
  });

  it("changes nothing for another member", async () => {
    const s = await setup();
    await hide(s, s.aliceAuth, [s.sermons.id, s.music.id]);
    expect((await meLibs(s, s.bobAuth)).hidden).toEqual([]);
    expect((await s.e.api.get("/api/sermons", s.bobAuth)).json().items).toHaveLength(1);
    expect(
      (await s.e.api.get(`/api/tracks/${s.album.trackIds[0]}/stream`, s.bobAuth)).statusCode,
    ).toBe(200);
  });

  it("lets a server admin hide a library, while the management routes still work", async () => {
    const s = await setup();
    expect((await s.e.api.get("/api/sermons", s.adminAuth)).json().items).toHaveLength(1);
    const r = await hide(s, s.adminAuth, [s.sermons.id]);
    expect(r.statusCode).toBe(200);
    const mine = await meLibs(s, s.adminAuth);
    expect(mine.shown).not.toContain(s.sermons.id);
    expect(mine.hidden.map((l) => l.id)).toEqual([s.sermons.id]);
    expect((await s.e.api.get("/api/sermons", s.adminAuth)).json().items).toEqual([]);
    expect(
      (await s.e.api.get(`/api/items/${s.sermon.itemId}/stream`, s.adminAuth)).statusCode,
    ).toBe(404);
    // management: library settings, scans and the admin pages still see it
    const libs = (await s.e.api.get("/api/libraries", s.adminAuth)).json().libraries as {
      id: string;
    }[];
    expect(libs.map((l) => l.id)).toContain(s.sermons.id);
    const adminLibs = (await s.e.api.get("/api/admin/libraries", s.adminAuth)).json().libraries as {
      id: string;
    }[];
    expect(adminLibs.map((l) => l.id)).toContain(s.sermons.id);
    expect(
      (await s.e.api.get(`/api/libraries/${s.sermons.id}/scans`, s.adminAuth)).statusCode,
    ).toBe(200);
    expect((await s.e.api.get("/api/storage/summary", s.adminAuth)).statusCode).toBe(200);
  });

  it("keeps a hidden library visible in /api/libraries for a library admin", async () => {
    const s = await setup();
    s.e.svc.libraries.setGrant({
      libraryId: s.music.id,
      userId: s.alice.id,
      role: "library_admin",
    });
    await hide(s, s.aliceAuth, [s.music.id]);
    const libs = (await s.e.api.get("/api/libraries", s.aliceAuth)).json().libraries as {
      id: string;
    }[];
    expect(libs.map((l) => l.id)).toContain(s.music.id);
    expect((await s.e.api.get(`/api/libraries/${s.music.id}/scans`, s.aliceAuth)).statusCode).toBe(
      200,
    );
  });

  it("silently drops an id the caller cannot reach, and dedupes", async () => {
    const s = await setup();
    const other = s.e.svc.libraries.create({ name: "Else", kind: "book", prefix: "else/" });
    const r = await hide(s, s.aliceAuth, [s.sermons.id, other.id, "gone", s.sermons.id]);
    expect(r.statusCode).toBe(200);
    expect(r.json().preferences.hiddenLibraries).toEqual([s.sermons.id]);
    expect((await meLibs(s, s.aliceAuth)).hidden.map((l) => l.id)).toEqual([s.sermons.id]);
  });

  it("drops stale ids on read and reads a default pointing at a hidden library as null", async () => {
    const s = await setup();
    s.e.svc.users.setPreferences(
      s.alice.id,
      JSON.stringify({
        hiddenLibraries: [s.sermons.id, "gone-library"],
        musicLibrary: s.music.id,
      }),
    );
    let prefs = (await s.e.api.get("/api/me", s.aliceAuth)).json().preferences;
    expect(prefs.hiddenLibraries).toEqual([s.sermons.id]);
    expect(prefs.musicLibrary).toBe(s.music.id);
    // the grant is revoked: the hidden id is no longer reachable and drops out
    s.e.svc.libraries.removeGrant(s.sermons.id, s.alice.id);
    prefs = (await s.e.api.get("/api/me", s.aliceAuth)).json().preferences;
    expect(prefs.hiddenLibraries).toEqual([]);
    // a default pointing at a hidden library reads as null
    s.e.svc.users.setPreferences(
      s.alice.id,
      JSON.stringify({ hiddenLibraries: [s.music.id], musicLibrary: s.music.id }),
    );
    prefs = (await s.e.api.get("/api/me", s.aliceAuth)).json().preferences;
    expect(prefs.musicLibrary).toBeNull();
  });

  it("treats unreadable stored preferences as nothing hidden", async () => {
    const s = await setup();
    s.e.svc.users.setPreferences(s.alice.id, "{not json");
    expect((await meLibs(s, s.aliceAuth)).shown).toHaveLength(4);
    s.e.svc.users.setPreferences(s.alice.id, JSON.stringify({ hiddenLibraries: "x" }));
    expect((await meLibs(s, s.aliceAuth)).shown).toHaveLength(4);
  });

  it("hides podcasts: browse, episode reads, stream and fetch are 404, and so are the management routes", async () => {
    const s = await setup();
    const { e, aliceAuth: a } = s;
    const shows = () =>
      e.api.get("/api/podcasts", a) as Promise<{ json(): { podcasts: unknown[] } }>;
    expect((await shows()).json().podcasts).toHaveLength(1);
    expect((await e.api.get(`/api/episodes/${s.episode}/stream`, a)).statusCode).toBe(200);
    // alice is a library admin there: the management routes work until she hides the library
    const refresh = () => e.api.post(`/api/podcasts/${s.show}/refresh`, {}, a);
    expect((await refresh()).statusCode).not.toBe(404);
    await hide(s, a, [s.pods.id]);
    expect((await shows()).json().podcasts).toEqual([]);
    for (const url of [
      `/api/podcasts/${s.show}`,
      `/api/podcasts/${s.show}/episodes`,
      `/api/episodes/${s.episode}`,
      `/api/episodes/${s.episode}/stream`,
      `/api/episodes/${s.episode}/fetch`,
    ]) {
      expect((await e.api.get(url, a)).statusCode, url).toBe(404);
    }
    // documented decision: feed management goes through the listening scope, so it is 404 too
    expect((await refresh()).statusCode).toBe(404);
    expect((await e.api.patch(`/api/podcasts/${s.show}`, { keepVideo: true }, a)).statusCode).toBe(
      404,
    );
    expect((await e.api.delete(`/api/podcasts/${s.show}`, a)).statusCode).toBe(204); // unreachable id: documented no-op
    expect(
      (await e.api.put(`/api/episodes/${s.episode}/pin`, { pinned: true }, a)).statusCode,
    ).toBe(404);
    const add = await e.api.post(
      "/api/podcasts",
      { libraryId: s.pods.id, feedUrl: pub.url("/hidden-feed.xml") },
      a,
    );
    expect(add.statusCode).toBe(404);
    // another member still sees it
    expect((await e.api.get(`/api/podcasts/${s.show}`, s.bobAuth)).statusCode).toBe(200);
  });

  it("refuses a share of an item in a hidden library", async () => {
    const s = await setup();
    const { e, aliceAuth: a } = s;
    const track = { kind: "track", id: s.album.trackIds[0], startMs: 1000, endMs: 7000 };
    const episode = { kind: "episode", id: s.episode, startMs: 1000, endMs: 7000 };
    await e.api.get("/api/me", a);
    {
      const r0 = await e.api.post("/api/shares", track, a);
      expect(r0.statusCode, r0.body).toBe(201);
    }
    await hide(s, a, [s.music.id, s.pods.id]);
    expect((await e.api.post("/api/shares", track, a)).statusCode).toBe(404);
    expect((await e.api.post("/api/shares", episode, a)).statusCode).toBe(404);
    // and the member's playlist shares drop the hidden tracks' library
    expect((await e.api.post("/api/shares", track, s.bobAuth)).statusCode).toBe(201);
  });

  it("answers the batch stream call for a hidden track like an unreachable one", async () => {
    const s = await setup();
    const id = s.album.trackIds[0] as string;
    const call = async (auth: { cookie: string }) =>
      (await s.e.api.post("/api/tracks/streams", { trackIds: [id, "nope"] }, auth)).json();
    expect((await call(s.aliceAuth)).tracks.map((t: { trackId: string }) => t.trackId)).toEqual([
      id,
    ]);
    await hide(s, s.aliceAuth, [s.music.id]);
    const hidden = await call(s.aliceAuth);
    expect(hidden.tracks).toEqual([]);
    expect(hidden.unavailable).toEqual([id, "nope"]);
  });

  it("refuses a download by id", async () => {
    const s = await setup();
    const { e, aliceAuth: a } = s;
    const file = s.book.fileIds[0];
    e.store.objects.set("books/Austen/Emma/a.mp3", { body: Buffer.alloc(100, 1), etag: "e1" });
    for (const k of s.album.keys)
      e.store.objects.set(k, { body: Buffer.alloc(100, 1), etag: "t1" });
    const urls = [
      `/api/items/${s.book.itemId}/files/${file}/download`,
      `/api/tracks/${s.album.trackIds[0]}/download`,
    ];
    for (const u of urls) expect((await e.api.get(u, a)).statusCode, u).toBe(200);
    await hide(s, a, [s.books.id, s.music.id]);
    for (const u of urls) expect((await e.api.get(u, a)).statusCode, u).toBe(404);
  });

  it("keeps hidden-library rows out of /api/progress and /api/sync, and refuses writes", async () => {
    const s = await setup();
    const { e, aliceAuth: a } = s;
    const body = (over = {}) => ({
      positionMs: 1000,
      durationMs: 600_000,
      isFinished: false,
      clientUpdatedAt: Date.now(),
      deviceId: "dev-1",
      ...over,
    });
    for (const id of [s.sermon.itemId, s.book.itemId]) {
      expect((await e.api.put(`/api/progress/books/${id}`, body(), a)).statusCode).toBe(200);
    }
    const ids = async () =>
      ((await e.api.get("/api/progress", a)).json().progress as { targetId: string }[])
        .map((r) => r.targetId)
        .sort();
    expect(await ids()).toEqual([s.sermon.itemId, s.book.itemId].sort());
    await hide(s, a, [s.sermons.id]);
    expect(await ids()).toEqual([s.book.itemId]);
    expect((await e.api.put(`/api/progress/books/${s.sermon.itemId}`, body(), a)).statusCode).toBe(
      404,
    );
    const sync = await e.api.post(
      "/api/sync",
      { progress: [{ itemId: s.sermon.itemId, targetType: "book", ...body() }] },
      a,
    );
    expect(sync.json().progress[0]).toMatchObject({ applied: false, error: { code: "not_found" } });
    // the stored row survives for when it is shown again
    await hide(s, a, []);
    expect(await ids()).toEqual([s.sermon.itemId, s.book.itemId].sort());
  });

  it("gives an MFA-restricted session empty libraries and hiddenLibraries", async () => {
    const x = makeMediaEnv({ auth: { requireTotp: "admins" } });
    try {
      const admin = await x.addUser("root-admin", { admin: true });
      const lib = x.svc.libraries.create({ name: "Messages", kind: "sermon", prefix: "sermons/" });
      x.svc.users.setPreferences(admin.id, JSON.stringify({ hiddenLibraries: [lib.id] }));
      const { cookie } = await x.login(admin);
      const me = (await x.api.get("/api/me", { cookie })).json();
      expect(me.mfaSetupRequired).toBe(true);
      expect(me.libraries).toEqual([]);
      expect(me.hiddenLibraries).toEqual([]);
    } finally {
      await x.cleanup();
    }
  });

  it("gives a disabled user nothing, hidden or not", async () => {
    const s = await setup();
    s.e.svc.users.setPreferences(s.bob.id, JSON.stringify({ hiddenLibraries: [s.music.id] }));
    const libs = s.e.svc.libraries;
    expect(libs.canListen(s.bob.id, s.books.id)).toBe(true);
    expect(libs.canListen(s.bob.id, s.music.id)).toBe(false);
    s.e.svc.users.disable(s.bob.id);
    expect(libs.canListen(s.bob.id, s.books.id)).toBe(false);
    expect(libs.listVisible(s.bob.id)).toEqual([]);
    expect(libs.visibleLibraryIds(s.bob.id)).toEqual([]);
    expect(libs.listAccessible(s.bob.id)).toEqual([]);
  });
});
