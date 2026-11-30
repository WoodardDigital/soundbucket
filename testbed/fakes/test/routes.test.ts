import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getJson, KEY, post, type Running, startFakes, withKey } from "./helpers.ts";

let r: Running;
let base: string;
before(async () => {
  r = await startFakes();
  base = r.base;
});
after(() => r.stop());

const cat = () => r.fakes.catalog;
const seeded = () => cat().albums.filter((a) => a.state === "seeded");
const requestable = () => cat().albums.filter((a) => a.state === "requestable");

describe("catalog", () => {
  it("has the agreed content", () => {
    assert.equal(cat().artists.length, 3);
    assert.equal(seeded().length, 3);
    assert.equal(requestable().length, 4);
    assert.ok(requestable().some((a) => a.type === "EP"));
    assert.ok(requestable().some((a) => /[&']/.test(a.title)));
    assert.equal(cat().audiobooks.length, 2);
    assert.equal(cat().podcasts.length, 3);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    for (const a of cat().albums) {
      assert.match(a.mbid, uuid);
      assert.match(a.releaseMbid, uuid);
    }
  });
});

describe("health", () => {
  it("answers ok", async () => {
    assert.deepEqual(await getJson(`${base}/__health`), { status: 200, body: { ok: true } });
  });
  it("404s unknown paths", async () => {
    assert.equal((await fetch(`${base}/google/nope`)).status, 404);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});

describe("lidarr", () => {
  const api = (p: string) => `${base}/lidarr/api/v1${p}`;
  it("requires the API key", async () => {
    assert.equal((await fetch(api("/system/status"))).status, 401);
    assert.equal(
      (await fetch(api("/system/status"), { headers: { "x-api-key": "wrong" } })).status,
      401,
    );
    assert.equal((await fetch(api("/system/status"), { headers: withKey })).status, 200);
  });
  it("serves status, root folder and profiles", async () => {
    assert.match((await getJson(api("/system/status"), withKey)).body.version, /^\d+\./);
    assert.deepEqual((await getJson(api("/rootfolder"), withKey)).body, [
      { id: 1, path: "/music", accessible: true },
    ]);
    assert.equal((await getJson(api("/qualityprofile"), withKey)).body[0].name, "Any");
    assert.equal((await getJson(api("/metadataprofile"), withKey)).body[0].name, "Standard");
  });
  it("looks albums up by free text and by lidarr:<mbid>, with empty images", async () => {
    const all = (await getJson(api("/album/lookup?term=orchard"), withKey)).body;
    assert.ok(all.some((x: any) => x.title === "Neon Orchard"));
    const a = requestable()[0]!;
    const byId = (
      await getJson(api(`/album/lookup?term=${encodeURIComponent(`lidarr:${a.mbid}`)}`), withKey)
    ).body;
    assert.equal(byId.length, 1);
    assert.equal(byId[0].foreignAlbumId, a.mbid);
    assert.equal(byId[0].id, 0);
    assert.deepEqual(byId[0].images, []);
    assert.equal(byId[0].artist.foreignArtistId, a.artistMbid);
    assert.equal(byId[0].albumType, a.type);
    // every album, seeded and requestable, is in the catalogue
    const every = (await getJson(api("/album/lookup?term="), withKey)).body;
    assert.equal(every.length, cat().albums.length);
  });
  it("holds seeded albums as fully imported", async () => {
    const a = seeded()[0]!;
    const [h] = (await getJson(api(`/album?foreignAlbumId=${a.mbid}`), withKey)).body;
    assert.equal(h.statistics.trackFileCount, a.tracks.length);
    assert.equal(h.statistics.totalTrackCount, a.tracks.length);
    assert.deepEqual(
      (await getJson(api(`/album?foreignAlbumId=${requestable()[0]!.mbid}`), withKey)).body,
      [],
    );
  });
  it("adds, monitors and searches; queue and history are paged objects", async () => {
    const a = requestable()[0]!;
    const added = await fetch(api("/album"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({
        foreignAlbumId: a.mbid,
        title: a.title,
        addOptions: { searchForNewAlbum: true },
      }),
    });
    const body = (await added.json()) as any;
    assert.ok(body.id > 0);
    const [h] = (await getJson(api(`/album?foreignAlbumId=${a.mbid}`), withKey)).body;
    assert.equal(h.statistics.trackFileCount, 0);
    assert.equal(
      (
        await fetch(api("/album/monitor"), {
          method: "PUT",
          headers: { ...withKey, "content-type": "application/json" },
          body: JSON.stringify({ albumIds: [body.id], monitored: true }),
        })
      ).status,
      200,
    );
    const cmd = await fetch(api("/command"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ name: "AlbumSearch", albumIds: [body.id] }),
    });
    assert.equal(cmd.status, 200);
    const q = (await getJson(api("/queue?page=1&pageSize=200"), withKey)).body;
    assert.ok(Array.isArray(q.records));
    const hist = (await getJson(api(`/history?albumId=${body.id}&pageSize=20`), withKey)).body;
    assert.ok(Array.isArray(hist.records));
  });
  it("refuses to add an unknown album", async () => {
    const res = await fetch(api("/album"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ foreignAlbumId: "00000000-0000-4000-8000-000000000000" }),
    });
    assert.equal(res.status, 400);
  });
  it("grab needs a held album and records queue + history", async () => {
    const a = requestable()[1]!;
    assert.equal((await post(`${base}/__control/lidarr/grab/${a.mbid}`)).status, 409);
    assert.equal(
      (await post(`${base}/__control/lidarr/grab/00000000-0000-4000-8000-000000000000`)).status,
      404,
    );
    await fetch(api("/album"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ foreignAlbumId: a.mbid }),
    });
    const g = await post(`${base}/__control/lidarr/grab/${a.mbid}`);
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.webhook, { skipped: true });
    assert.equal(g.body.queue.status, "downloading");
    assert.equal(g.body.queue.trackedDownloadState, "downloading");
    assert.equal(g.body.queue.sizeleft, g.body.queue.size / 2);
    const q = (await getJson(api("/queue"), withKey)).body.records;
    assert.equal(q.length, 1);
    const id = (await getJson(api(`/album?foreignAlbumId=${a.mbid}`), withKey)).body[0].id;
    const hist = (await getJson(api(`/history?albumId=${id}`), withKey)).body.records;
    assert.equal(hist[0].eventType, "grabbed");
  });
  it("complete without S3 is a 503 and changes nothing; unheld is 409", async () => {
    const held = requestable()[1]!;
    assert.equal((await post(`${base}/__control/lidarr/complete/${held.mbid}`)).status, 503);
    assert.equal(
      (await post(`${base}/__control/lidarr/complete/${requestable()[3]!.mbid}`)).status,
      409,
    );
    assert.equal((await getJson(api("/queue"), withKey)).body.records.length, 1);
  });
});

describe("musicbrainz", () => {
  const mb = (p: string) => `${base}/musicbrainz/ws/2${p}`;
  it("release-group with genres", async () => {
    const a = seeded()[0]!;
    const { status, body } = await getJson(
      mb(`/release-group/${a.mbid}?inc=artist-credits+genres&fmt=json`),
    );
    assert.equal(status, 200);
    assert.equal(body.id, a.mbid);
    assert.equal(body["primary-type"], a.type);
    assert.match(body["first-release-date"], /^\d{4}/);
    assert.equal(body["artist-credit"][0].artist.id, a.artistMbid);
    assert.deepEqual(
      body.genres.map((g: any) => g.name),
      a.genres,
    );
    assert.ok(body.genres.every((g: any) => typeof g.count === "number" && g.count >= 1));
  });
  it("release by id", async () => {
    const a = seeded()[0]!;
    const { body } = await getJson(
      mb(`/release/${a.releaseMbid}?inc=release-groups+artist-credits&fmt=json`),
    );
    assert.equal(body["release-group"].id, a.mbid);
    assert.equal(body["release-group"]["primary-type"], "Album");
    assert.equal(body.date.slice(0, 4), String(a.year));
    assert.equal(body["track-count"], a.tracks.length);
  });
  it("artist with genres", async () => {
    const { body } = await getJson(mb(`/artist/${cat().artists[0]!.mbid}?inc=genres&fmt=json`));
    assert.ok(body.genres.length > 0);
    assert.equal(body.name, cat().artists[0]!.name);
  });
  it("404 for unknown ids", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const k of ["release", "release-group", "artist"]) {
      assert.equal((await fetch(mb(`/${k}/${id}`))).status, 404);
    }
  });
  it("search: exact normalised title+artist scores 100, otherwise empty", async () => {
    const a = requestable().find((x) => x.title.includes("&"))!;
    // The server builds this query with luceneEscape: & and ' are escaped.
    const esc = (s: string) => s.replace(/[+\-!(){}[\]^"~*?:\\/&|]/g, (c) => `\\${c}`);
    const artist = cat().artists.find((x) => x.mbid === a.artistMbid)!.name;
    const query = `release:"${esc(a.title)}" AND artist:"${esc(artist)}"`;
    const hit = (await getJson(mb(`/release?query=${encodeURIComponent(query)}&limit=5&fmt=json`)))
      .body;
    assert.equal(hit.releases.length, 1);
    assert.equal(hit.releases[0].score, 100);
    assert.equal(hit.releases[0].id, a.releaseMbid);
    assert.equal(hit.releases[0]["release-group"].id, a.mbid);
    const wrongArtist = `release:"${esc(a.title)}" AND artist:"Nobody"`;
    assert.deepEqual(
      (await getJson(mb(`/release?query=${encodeURIComponent(wrongArtist)}&fmt=json`))).body
        .releases,
      [],
    );
    assert.deepEqual(
      (
        await getJson(
          mb(`/release?query=${encodeURIComponent('release:"Unknown Thing"')}&fmt=json`),
        )
      ).body.releases,
      [],
    );
    // case and punctuation are normalised
    const loose = `release:"${esc(a.title.toUpperCase())}" AND artist:"${esc(artist.toLowerCase())}"`;
    assert.equal(
      (await getJson(mb(`/release?query=${encodeURIComponent(loose)}&fmt=json`))).body.releases
        .length,
      1,
    );
  });
});

describe("coverart", () => {
  it("serves real 500x500 JPEGs by release and release-group, no redirects", async () => {
    const a = seeded()[0]!;
    for (const p of [
      `/coverart/release/${a.releaseMbid}/front-500`,
      `/coverart/release-group/${a.mbid}/front-500`,
    ]) {
      const res = await fetch(`${base}${p}`, { redirect: "manual" });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/jpeg");
      const buf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual([...buf.subarray(0, 3)], [0xff, 0xd8, 0xff]);
      // SOF0/SOF2 marker carries the size
      const sof = buf.findIndex(
        (b, i) => b === 0xff && (buf[i + 1] === 0xc0 || buf[i + 1] === 0xc2),
      );
      assert.equal(buf.readUInt16BE(sof + 5), 500);
      assert.equal(buf.readUInt16BE(sof + 7), 500);
    }
  });
  it("differs per album and 404s unknown ids", async () => {
    const [a, b] = seeded();
    const get = async (x: typeof a) =>
      Buffer.from(
        await (await fetch(`${base}/coverart/release-group/${x!.mbid}/front-500`)).arrayBuffer(),
      );
    assert.notDeepEqual(await get(a), await get(b));
    assert.equal(
      (await fetch(`${base}/coverart/release/00000000-0000-4000-8000-000000000000/front-500`))
        .status,
      404,
    );
  });
});

describe("audnexus", () => {
  it("serves the fields the server reads", async () => {
    const b = cat().audiobooks[0]!;
    const { status, body } = await getJson(`${base}/audnexus/books/${b.asin}?region=us`);
    assert.equal(status, 200);
    assert.equal(body.asin, b.asin);
    assert.ok(body.summary.length > 0);
    assert.match(body.releaseDate, /^\d{4}-/);
    assert.deepEqual(body.narrators, [{ name: b.narrator }]);
    assert.equal(body.seriesPrimary.name, b.series!.name);
    assert.equal(body.seriesPrimary.position, b.series!.position);
    assert.equal(body.language, "english");
    assert.equal((await fetch(`${base}/audnexus/books/B0NOPE0000?region=us`)).status, 404);
  });
});

describe("itunes", () => {
  it("matches by case-insensitive substring of title or author", async () => {
    const p = cat().podcasts[0]!;
    const q = `${base}/itunes/search?media=podcast&entity=podcast&limit=5&country=US&term=`;
    const { body } = await getJson(q + encodeURIComponent(p.title.toUpperCase().slice(0, 8)));
    assert.equal(body.resultCount, body.results.length);
    const hit = body.results.find((x: any) => x.collectionId === p.itunesId);
    assert.ok(hit);
    assert.equal(hit.collectionName, p.title);
    assert.equal(hit.artistName, p.author);
    assert.equal(hit.feedUrl, `${base}/feeds/${p.id}.xml`);
    assert.equal(hit.trackCount, p.episodes.length);
    assert.match(hit.artworkUrl600, /cover\.jpg$/);
    const byAuthor = (await getJson(q + encodeURIComponent(p.author.toLowerCase()))).body;
    assert.ok(byAuthor.results.some((x: any) => x.collectionId === p.itunesId));
    assert.equal((await getJson(q + "zzzz-no-such")).body.resultCount, 0);
  });
});

describe("feeds and media", () => {
  const p = () => cat().podcasts[1]!;
  it("serves RSS with itunes namespace, newest first, no DOCTYPE", async () => {
    const res = await fetch(`${base}/feeds/${p().id}.xml`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /rss\+xml/);
    const xml = await res.text();
    assert.ok(!/<!DOCTYPE/i.test(xml));
    assert.match(xml, /xmlns:itunes=/);
    assert.match(xml, new RegExp(`<itunes:image href="${base}/feeds/${p().id}/cover.jpg"`));
    assert.match(xml, /<itunes:author>/);
    assert.match(xml, /<language>en<\/language>/);
    const guids = [...xml.matchAll(/<guid[^>]*>([^<]+)<\/guid>/g)].map((m) => m[1]);
    assert.equal(guids.length, p().episodes.length);
    assert.equal(guids[0], "gg-005");
    const dates = [...xml.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((m) => Date.parse(m[1]!));
    assert.deepEqual(
      dates,
      [...dates].sort((a, b) => b - a),
    );
    assert.match(
      xml,
      /<enclosure url="[^"]+\/media\/gadget-grumbles\/gg-005\.mp3" type="audio\/mpeg" length="\d+"\/>/,
    );
    assert.equal((await fetch(`${base}/feeds/nope.xml`)).status, 404);
  });
  it("enclosure length equals the real file size", async () => {
    const xml = await (await fetch(`${base}/feeds/${p().id}.xml`)).text();
    const [, url, len] = /<enclosure url="([^"]+)"[^>]*length="(\d+)"/.exec(xml)!;
    const head = await fetch(url!, { method: "HEAD" });
    assert.equal(head.headers.get("content-length"), len);
  });
  it("cover is a JPEG", async () => {
    const res = await fetch(`${base}/feeds/${p().id}/cover.jpg`);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.deepEqual([...Buffer.from(await res.arrayBuffer()).subarray(0, 2)], [0xff, 0xd8]);
  });
  it("answers 304 on ETag and on Last-Modified", async () => {
    const first = await fetch(`${base}/feeds/${p().id}.xml`);
    const etag = first.headers.get("etag")!;
    const lm = first.headers.get("last-modified")!;
    assert.ok(etag && lm);
    const a = await fetch(`${base}/feeds/${p().id}.xml`, { headers: { "if-none-match": etag } });
    assert.equal(a.status, 304);
    const b = await fetch(`${base}/feeds/${p().id}.xml`, { headers: { "if-modified-since": lm } });
    assert.equal(b.status, 304);
    const c = await fetch(`${base}/feeds/${p().id}.xml`, {
      headers: { "if-none-match": '"stale"' },
    });
    assert.equal(c.status, 200);
  });
  it("media supports Range (206), open and suffix ranges, HEAD, 416", async () => {
    const url = `${base}/media/${p().id}/gg-001.mp3`;
    const full = await fetch(url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-type"), "audio/mpeg");
    const all = Buffer.from(await full.arrayBuffer());
    assert.equal(Number(full.headers.get("content-length")), all.length);
    assert.ok(all.subarray(0, 3).toString() === "ID3" || all[0] === 0xff);

    const part = await fetch(url, { headers: { range: "bytes=10-19" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 10-19/${all.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), all.subarray(10, 20));

    const open = await fetch(url, { headers: { range: `bytes=${all.length - 5}-` } });
    assert.equal(open.status, 206);
    assert.deepEqual(Buffer.from(await open.arrayBuffer()), all.subarray(all.length - 5));

    const suffix = await fetch(url, { headers: { range: "bytes=-7" } });
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), all.subarray(all.length - 7));

    const clipped = await fetch(url, { headers: { range: `bytes=0-${all.length + 1000}` } });
    assert.equal(clipped.headers.get("content-range"), `bytes 0-${all.length - 1}/${all.length}`);
    await clipped.arrayBuffer();

    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(all.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    for (const bad of [
      `bytes=${all.length}-`,
      `bytes=${all.length + 50}-${all.length + 60}`,
      "bytes=20-10",
      "bytes=abc",
      "bytes=-",
    ]) {
      const res = await fetch(url, { headers: { range: bad } });
      assert.equal(res.status, 416, bad);
      assert.equal(res.headers.get("content-range"), `bytes */${all.length}`);
      await res.arrayBuffer();
    }
    assert.equal((await fetch(`${base}/media/${p().id}/nope.mp3`)).status, 404);
  });
});

describe("control", () => {
  const pid = () => cat().podcasts[2]!.id;
  it("new-episode prepends, bumps ETag and Last-Modified, and serves the file", async () => {
    const before = await fetch(`${base}/feeds/${pid()}.xml`);
    const etag = before.headers.get("etag")!;
    await before.text();
    const made = await post(`${base}/__control/podcast/${pid()}/new-episode`, {
      title: "Fresh One",
      seconds: 5,
    });
    assert.equal(made.status, 200);
    assert.equal(made.body.title, "Fresh One");
    assert.equal(made.body.seconds, 5);
    assert.match(made.body.guid, /^new-/);
    const stale = await fetch(`${base}/feeds/${pid()}.xml`, { headers: { "if-none-match": etag } });
    assert.equal(stale.status, 200);
    const xml = await stale.text();
    assert.notEqual(stale.headers.get("etag"), etag);
    const guids = [...xml.matchAll(/<guid[^>]*>([^<]+)<\/guid>/g)].map((m) => m[1]);
    assert.equal(guids[0], made.body.guid);
    assert.equal(guids.length, cat().podcasts[2]!.episodes.length + 1);
    assert.equal(
      (await fetch(`${base}/media/${pid()}/${made.body.guid}.mp3`, { method: "HEAD" })).status,
      200,
    );
    const again = await post(`${base}/__control/podcast/${pid()}/new-episode`);
    assert.equal(again.status, 200);
    assert.ok(again.body.title.length > 0);
    assert.equal((await post(`${base}/__control/podcast/nope/new-episode`)).status, 404);
  });
  it("state reports held albums, queue, calls, podcasts and config without secrets", async () => {
    const { body } = await getJson(`${base}/__control/state`);
    assert.ok(body.lidarr.held.length >= 3);
    assert.ok(Array.isArray(body.lidarr.queue));
    assert.ok(body.calls.length > 0);
    assert.deepEqual(Object.keys(body.calls[0]).sort(), ["at", "method", "path", "status"]);
    assert.ok(body.calls.length <= 200);
    assert.ok(body.podcasts.some((x: any) => x.id === pid() && x.episodes === 5));
    assert.equal(body.config.webhookConfigured, false);
    const text = JSON.stringify(body);
    assert.ok(!text.includes(KEY));
    assert.ok(
      !/secret|password/i.test(
        Object.keys(body.config)
          .join(" ")
          .replace(/webhookConfigured/, ""),
      ),
    );
  });
  it("reset restores lidarr state, queue, history, call log and episodes", async () => {
    const res = await post(`${base}/__control/reset`);
    assert.equal(res.status, 200);
    assert.match(res.body.minioObjects, /not deleted/);
    const { body } = await getJson(`${base}/__control/state`);
    assert.equal(body.lidarr.held.length, 3);
    assert.deepEqual(body.lidarr.queue, []);
    assert.equal(body.calls.length, 0);
    assert.ok(
      body.podcasts.every(
        (x: any) => x.episodes === cat().podcasts.find((p) => p.id === x.id)!.episodes.length,
      ),
    );
    assert.equal((await getJson(`${base}/lidarr/api/v1/queue`, withKey)).body.records.length, 0);
  });
  it("reset ?purge=1 without S3 is a 503", async () => {
    assert.equal((await post(`${base}/__control/reset?purge=1`)).status, 503);
  });
});
