import assert from "node:assert/strict";
import { test } from "node:test";
import { as, destructive, FIXTURES, fakesSkip, now, poll, uuid } from "./_ctx.mjs";

const seeded = FIXTURES.albums.filter((a) => a.releaseGroup);
const comp = FIXTURES.albums.find((a) => a.compilation);
const multi = FIXTURES.albums.find((a) => a.discs === 2);
const bare = FIXTURES.albums.find((a) => a.bare);

async function album(api, title) {
  const { albums } = await api.get(`/api/albums?limit=200`);
  const a = albums.find((x) => x.title === title);
  assert.ok(a, `album ${title}`);
  return api.get(`/api/albums/${a.id}`);
}

test("albums, artists, genres, songs and search", async () => {
  const m = await as("member");
  const { albums, total } = await m.get("/api/albums?sort=title&order=asc");
  assert.ok(total >= seeded.length + 2);
  for (const f of seeded)
    assert.ok(
      albums.some((a) => a.title === f.title),
      f.title,
    );
  const c = albums.find((a) => a.title === comp.title);
  assert.equal(c.type, "compilation");
  assert.equal(c.albumArtist.name, "Various Artists");
  const md = await album(m, multi.title);
  assert.equal(md.discCount, 2);
  assert.deepEqual(
    md.tracks.map((t) => t.disc),
    [1, 1, 2, 2],
  );
  const first = await album(m, seeded[0].title);
  assert.ok(first.coverHash, "embedded cover");
  assert.ok((await album(m, seeded[1].title)).coverHash, "folder.jpg cover");
  const cover = await m.raw("GET", `/api/items/${first.id}/cover?size=thumb&v=${first.coverHash}`);
  assert.equal(cover.status, 200);
  assert.match(cover.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(cover.headers.get("content-type"), "image/jpeg");
  await cover.arrayBuffer();

  const { artists } = await m.get("/api/artists?limit=200");
  const artist = artists.find((a) => a.name === seeded[0].artist);
  const ad = await m.get(`/api/artists/${artist.id}`);
  assert.ok(ad.albums.some((a) => a.title === seeded[0].title));
  const va = artists.find((a) => a.name === seeded[0].artist);
  assert.ok(va);

  const { genres } = await m.get("/api/music/genres");
  assert.ok(genres.length >= 2);
  const g = await m.get(`/api/music/genres/${genres[0].id}`);
  assert.ok(g.tracks.length > 0);
  const ids = await m.get(`/api/music/genres/${genres[0].id}/track-ids`);
  assert.equal(ids.trackIds.length, ids.total);

  const songs = await m.get("/api/tracks?sort=title&limit=200");
  assert.ok(songs.total >= 10);
  const s = await m.get(`/api/music/search?q=${encodeURIComponent(seeded[0].title)}`);
  assert.ok(s.albums.some((a) => a.title === seeded[0].title));
  const bad = await m.json("GET", "/api/music/search?q=%20%21", { expect: 400 });
  assert.equal(bad.data.error.code, "invalid_request");
});

test("track streams (single and batch) and the download proxy", async () => {
  const m = await as("member");
  const a = await album(m, seeded[0].title);
  const one = await m.get(`/api/tracks/${a.tracks[0].id}/stream`);
  assert.equal(one.mime, "audio/mpeg");
  const r = await fetch(one.url, { headers: { range: "bytes=0-15" } });
  assert.equal(r.status, 206);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.ok(bytes.subarray(0, 3).toString() === "ID3" || bytes[0] === 0xff, "mp3 bytes");
  const batch = await m.post("/api/tracks/streams", {
    trackIds: [...a.tracks.map((t) => t.id), "00000000-0000-4000-8000-000000000000"],
  });
  assert.equal(batch.tracks.length, a.tracks.length);
  assert.equal(batch.unavailable.length, 1);
  const dl = await m.raw("GET", `/api/tracks/${a.tracks[0].id}/download`, {
    headers: { range: "bytes=0-9" },
  });
  assert.equal(dl.status, 206);
  await dl.arrayBuffer();
  // bob streams but may not download.
  const bob = await as("member2");
  await bob.get(`/api/tracks/${a.tracks[0].id}/stream`);
  const no = await bob.json("GET", `/api/tracks/${a.tracks[0].id}/download`, { expect: 403 });
  assert.equal(no.data.error.code, "download_forbidden");
});

test("likes: single, bulk, ids, list", destructive(), async () => {
  const m = await as("member");
  const a = await album(m, seeded[1].title);
  const [t1, t2] = a.tracks;
  const l = await m.put(`/api/tracks/${t1.id}/like`);
  assert.equal(l.liked, true);
  const bulk = await m.post("/api/likes", { trackIds: [t1.id, t2.id], liked: true });
  assert.ok(bulk.changed <= 1);
  const ids = await m.get("/api/likes/ids");
  assert.ok(ids.ids.includes(t1.id) && ids.ids.includes(t2.id));
  const list = await m.get("/api/likes");
  assert.ok(list.total >= 2);
  assert.deepEqual(await m.del(`/api/tracks/${t2.id}/like`), { liked: false });
  // Likes are private.
  const bobIds = await (await as("member2")).get("/api/likes/ids");
  assert.ok(!bobIds.ids.includes(t1.id));
  const sys = await m.get("/api/playlists?system=1");
  assert.equal(sys.playlists[0].id, "liked");
});

test(
  "playlists: create, add, reorder, cover, rename, delete; isolation",
  destructive(),
  async () => {
    const m = await as("member");
    const a = await album(m, seeded[0].title);
    const b = await album(m, seeded[2].title);
    const name = `API ${uuid().slice(0, 8)}`;
    const p = await m.post("/api/playlists", { name, albumId: a.id });
    assert.equal(p.kind, "manual");
    assert.equal(p.tracks.length, a.tracks.length);
    const dup = await m.json("POST", "/api/playlists", {
      body: { name: name.toLowerCase() },
      expect: 409,
    });
    assert.equal(dup.data.error.code, "name_taken");
    const add = await m.post(`/api/playlists/${p.id}/tracks`, {
      trackIds: [b.tracks[0].id, a.tracks[0].id],
    });
    assert.deepEqual(add, { added: 1, skipped: 1 });
    const cur = await m.get(`/api/playlists/${p.id}`);
    const reversed = cur.tracks.map((t) => t.id).reverse();
    const re = await m.put(`/api/playlists/${p.id}/order`, { trackIds: reversed });
    assert.deepEqual(
      re.tracks.map((t) => t.id),
      reversed,
    );
    const mism = await m.json("PUT", `/api/playlists/${p.id}/order`, {
      body: { trackIds: reversed.slice(1) },
      expect: 409,
    });
    assert.equal(mism.data.error.code, "order_mismatch");
    const withCover = await m.patch(`/api/playlists/${p.id}`, {
      coverAlbumId: a.id,
      name: `${name} renamed`,
    });
    assert.equal(withCover.coverAlbumId, a.id);
    assert.equal(withCover.coverHash, a.coverHash);
    const badCover = await m.json("PATCH", `/api/playlists/${p.id}`, {
      body: { coverAlbumId: "00000000-0000-4000-8000-000000000000" },
      expect: 400,
    });
    assert.equal(badCover.data.error.code, "invalid_cover");
    await m.json("DELETE", `/api/playlists/${p.id}/tracks/${b.tracks[0].id}`, { expect: 204 });
    // Another member cannot see it.
    const bob = await as("member2");
    assert.equal((await bob.json("GET", `/api/playlists/${p.id}`, { expect: 404 })).status, 404);
    await m.json("DELETE", `/api/playlists/${p.id}`, { expect: 204 });
    assert.equal((await m.json("GET", `/api/playlists/${p.id}`, { expect: 404 })).status, 404);
  },
);

test("smart playlists: preview, create, freeze, reshuffle", destructive(), async () => {
  const m = await as("member");
  const rules = {
    match: "any",
    rules: [{ field: "artist", op: "contains", value: seeded[0].artist }],
    sort: { field: "random", order: "asc" },
    limit: 50,
  };
  const prev = await m.post("/api/playlists/preview", { rules });
  assert.ok(prev.total >= seeded[0].tracks);
  const name = `Smart ${uuid().slice(0, 8)}`;
  const sp = await m.post("/api/playlists", { name, rules });
  assert.equal(sp.kind, "smart");
  assert.ok(sp.contentHash);
  const ro = await m.json("POST", `/api/playlists/${sp.id}/tracks`, {
    body: { trackIds: [sp.tracks[0].id] },
    expect: 409,
  });
  assert.equal(ro.data.error.code, "smart_playlist");
  const shuffled = await m.post(`/api/playlists/${sp.id}/reshuffle`, {});
  assert.equal(shuffled.tracks.length, sp.tracks.length);
  const frozen = await m.json("POST", `/api/playlists/${sp.id}/freeze`, { expect: 201 });
  assert.equal(frozen.data.kind, "manual");
  assert.equal(frozen.data.name, `${name} (saved)`);
  const invalid = await m.json("POST", "/api/playlists/preview", {
    body: { rules: { ...rules, rules: [{ field: "nope", op: "is", value: "x" }] } },
    expect: 400,
  });
  assert.equal(invalid.data.error.code, "invalid_request");
  await m.json("DELETE", `/api/playlists/${frozen.data.id}`, { expect: 204 });
  await m.json("DELETE", `/api/playlists/${sp.id}`, { expect: 204 });
});

test("plays feed Home shortcuts and music home; radio", destructive(), async () => {
  const m = await as("member");
  const a = await album(m, seeded[2].title);
  const t = a.tracks[0];
  const play = {
    clientId: uuid(),
    trackId: t.id,
    contextType: "album",
    contextId: a.id,
    startedAt: now() - t.durationMs,
    listenedMs: t.durationMs,
    deviceId: "testbed-api",
  };
  assert.deepEqual(await m.post("/api/plays", play), { recorded: true });
  assert.deepEqual(await m.post("/api/plays", play), { recorded: false });
  const short = await m.json("POST", "/api/plays", {
    body: { ...play, clientId: uuid(), listenedMs: 100 },
    expect: 400,
  });
  assert.equal(short.status, 400);
  const home = await m.get("/api/home");
  assert.ok(
    home.shortcuts.some((s) => s.kind === "album" && s.id === a.id),
    "album shortcut on Home",
  );
  assert.ok(home.recentlyAdded.some((x) => x.kind === "album"));
  const mh = await m.get("/api/music/home");
  assert.ok(mh.rows.some((r) => r.id === "added"));
  const radio = await m.post("/api/music/radio", { seed: { type: "album", id: a.id }, limit: 5 });
  assert.ok(radio.tracks.length > 0);
  assert.ok(radio.session);
  assert.ok(!radio.tracks.some((x) => x.id === t.id) || a.tracks.length === 1);
});

test("MusicBrainz enrichment fills the untagged album (year and genres)", async (t) => {
  const skip = (await fakesSkip()) || (!bare && "no bare album in the fixtures");
  if (skip) return t.skip(skip);
  const m = await as("member");
  // One enrichment pass a minute, ~1.1 s per MusicBrainz request.
  const a = await poll(
    "enriched album",
    async () => {
      const d = await album(m, bare.title);
      return d.year && d.genres?.length ? d : null;
    },
    { timeoutMs: 180_000, intervalMs: 3000 },
  );
  assert.equal(a.year, bare.year);
});
