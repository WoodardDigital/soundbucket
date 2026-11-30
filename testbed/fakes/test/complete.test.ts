import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { z } from "zod";
// The server's own pure path mapper (no imports of its own), so the check is against real code.
import { mapLidarrPaths } from "../../../apps/server/src/lidarr/paths.ts";
import { albumFolder, artistOf, trackFileName } from "../src/catalog.ts";
import { getJson, post, type Running, sleep, startFakes, withKey } from "./helpers.ts";

const run = promisify(execFile);
const MINIO_IMAGE = process.env.FAKES_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest";
const NAME = `sbfakes-test-minio-${randomBytes(3).toString("hex")}`;
const USER = "sbfakesuser";
const PASS = "sbfakes-test-pass-1234";
const BUCKET = "sbfakes-test";

// Mirror of the server's WebhookPayload (apps/server/src/lidarr/service.ts ~lines 91-104; not exported).
const WebhookAlbum = z.looseObject({ id: z.coerce.number().nullish(), mbId: z.string().nullish() });
const WebhookFile = z.looseObject({ path: z.string().nullish() });
const WebhookPayload = z.looseObject({
  eventType: z.string().optional(),
  artist: z.looseObject({ path: z.string().nullish() }).nullish(),
  albums: z.array(WebhookAlbum).nullish(),
  album: WebhookAlbum.nullish(),
  trackFiles: z.array(WebhookFile).nullish(),
  trackFile: WebhookFile.nullish(),
  renamedTrackFiles: z.array(WebhookFile).nullish(),
  isUpgrade: z.boolean().nullish(),
});

interface Hook {
  auth: string | undefined;
  contentType: string | undefined;
  body: any;
}
const hooks: Hook[] = [];
let hookServer: Server;
let hookUrl: string;
let minioPort = 0;
let s3: S3Client;
let r: Running;
let ready = false;
let skipReason = "";

async function podman(...args: string[]): Promise<string> {
  return (await run("podman", args)).stdout.trim();
}

before(async () => {
  try {
    await podman(
      "run",
      "-d",
      "--rm",
      "--name",
      NAME,
      "-p",
      "127.0.0.1::9000",
      "-e",
      `MINIO_ROOT_USER=${USER}`,
      "-e",
      `MINIO_ROOT_PASSWORD=${PASS}`,
      MINIO_IMAGE,
      "server",
      "/data",
    );
    minioPort = Number((await podman("port", NAME, "9000/tcp")).split(":").pop());
  } catch (err) {
    skipReason = `podman/MinIO unavailable: ${err instanceof Error ? err.message.split("\n")[0] : err}`;
    return;
  }
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${minioPort}/minio/health/live`)).ok) break;
    } catch {}
    await sleep(500);
  }
  s3 = new S3Client({
    endpoint: `http://127.0.0.1:${minioPort}`,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: USER, secretAccessKey: PASS },
  });
  await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));

  hookServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/api/hooks/lidarr" && req.method === "POST") {
        hooks.push({
          auth: req.headers.authorization,
          contentType: req.headers["content-type"],
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
        res.writeHead(202, { "content-type": "application/json" });
        return void res.end('{"ok":true}');
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((rs) => hookServer.listen(0, "127.0.0.1", rs));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}`;

  r = await startFakes({
    FAKES_S3_ENDPOINT: `http://127.0.0.1:${minioPort}`,
    FAKES_S3_BUCKET: BUCKET,
    FAKES_S3_ACCESS_KEY_ID: USER,
    FAKES_S3_SECRET_ACCESS_KEY: PASS,
    FAKES_LIDARR_LIBRARY_PREFIX: "music/",
    FAKES_SB_URL: hookUrl,
    FAKES_LIDARR_WEBHOOK_PASSWORD: "hook-pass",
    FAKES_LIDARR_AUTO_COMPLETE_SECONDS: "0",
  });
  ready = true;
});

after(async () => {
  await r?.stop();
  hookServer?.closeAllConnections();
  await new Promise<void>((rs) => (hookServer ? hookServer.close(() => rs()) : rs()));
  s3?.destroy();
  await run("podman", ["rm", "-f", NAME]).catch(() => undefined);
});

const keysUnder = async (prefix: string): Promise<string[]> => {
  const out = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
  return (out.Contents ?? []).map((o) => o.Key as string);
};

async function probe(key: string) {
  const dir = await mkdtemp(join(tmpdir(), "sbfakes-probe-"));
  try {
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const file = join(dir, "t.mp3");
    await writeFile(file, Buffer.from(await obj.Body!.transformToByteArray()));
    const out = execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-of",
      "json",
      file,
    ]);
    return JSON.parse(out.toString()) as {
      format: { tags: Record<string, string>; duration: string };
      streams: any[];
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The scanner's key normalisation (src/scan/music-tags.ts `tagKey`). */
const tagKey = (k: string) => k.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const api = (p: string) => `${r.base}/lidarr/api/v1${p}`;

describe("complete() against a real MinIO", { skip: false }, () => {
  it("uploads tagged MP3s, sets state, and posts a Download webhook", async (t) => {
    if (!ready) return t.skip(skipReason);
    const cat = r.fakes.catalog;
    const album = cat.albums.find((a) => a.state === "requestable" && a.title.includes("&"))!;
    const artist = artistOf(cat, album);
    const added = await fetch(api("/album"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ foreignAlbumId: album.mbid }),
    });
    const { id } = (await added.json()) as { id: number };

    const grab = await post(`${r.base}/__control/lidarr/grab/${album.mbid}`);
    assert.equal(grab.status, 200);
    assert.deepEqual(grab.body.webhook, { status: 202 });
    assert.equal((await getJson(api("/queue"), withKey)).body.records.length, 1);

    const done = await post(`${r.base}/__control/lidarr/complete/${album.mbid}`);
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.webhook, { status: 202 });
    const folder = albumFolder(cat, album);
    const expectedKeys = album.tracks.map((_, i) => `music/${folder}${trackFileName(album, i)}`);
    assert.deepEqual(done.body.uploaded, expectedKeys);
    assert.deepEqual((await keysUnder("music/")).sort(), [...expectedKeys].sort());

    // state: fully imported, queue cleared, history imported
    const [h] = (await getJson(api(`/album?foreignAlbumId=${album.mbid}`), withKey)).body;
    assert.equal(h.statistics.trackFileCount, album.tracks.length);
    assert.equal(h.statistics.totalTrackCount, album.tracks.length);
    assert.equal((await getJson(api("/queue"), withKey)).body.records.length, 0);
    const hist = (await getJson(api(`/history?albumId=${id}`), withKey)).body.records;
    assert.deepEqual(
      hist.map((x: any) => x.eventType),
      ["trackFileImported", "grabbed"],
    );

    // ffprobe: tags and cover on every track
    for (let i = 0; i < album.tracks.length; i++) {
      const p = await probe(expectedKeys[i]!);
      const tags = Object.fromEntries(
        Object.entries(p.format.tags).map(([k, v]) => [tagKey(k), v]),
      );
      assert.equal(tags.title, album.tracks[i]!.title);
      assert.equal(tags.artist, artist.name);
      assert.equal(tags.albumartist, artist.name);
      assert.equal(tags.album, album.title);
      assert.equal(tags.track, `${i + 1}/${album.tracks.length}`);
      assert.equal(tags.date, String(album.year));
      assert.equal(tags.musicbrainzreleasegroupid, album.mbid);
      assert.equal(tags.musicbrainzalbumid, album.releaseMbid);
      assert.equal(tags.musicbrainzartistid, artist.mbid);
      assert.equal(tags.musicbrainzalbumartistid, artist.mbid);
      assert.equal(tags.genre, undefined, "no genre tag, so MusicBrainz genres can apply");
      assert.ok(
        p.streams.some((s) => s.codec_type === "video" && s.disposition?.attached_pic === 1),
        "embedded cover",
      );
      assert.ok(Math.abs(Number(p.format.duration) - album.tracks[i]!.seconds) < 0.5);
      // raw spelling in the file
      assert.equal(p.format.tags["MusicBrainz Release Group Id"], album.mbid);
    }

    // webhooks
    assert.equal(hooks.length, 2);
    const [g, d] = hooks as [Hook, Hook];
    for (const x of hooks) {
      assert.equal(x.auth, `Basic ${Buffer.from("lidarr:hook-pass").toString("base64")}`);
      assert.match(x.contentType ?? "", /application\/json/);
      assert.equal(WebhookPayload.safeParse(x.body).success, true);
      assert.equal(x.body.instanceName, "Lidarr");
      assert.equal(x.body.artist.mbId, artist.mbid);
      assert.equal(x.body.albums[0].mbId, album.mbid);
      assert.equal(x.body.albums[0].id, id);
      assert.equal(x.body.albums[0].title, album.title);
      assert.ok(x.body.albums[0].releaseDate);
      assert.ok(x.body.downloadClient);
      assert.ok(x.body.downloadId);
    }
    assert.equal(g.body.eventType, "Grab");
    assert.equal(d.body.eventType, "Download");
    assert.equal(d.body.isUpgrade, false);
    assert.equal(d.body.artist.path, `/music/${artist.name}`);
    assert.equal(d.body.trackFiles.length, album.tracks.length);
    for (const f of d.body.trackFiles) {
      assert.equal(typeof f.id, "number");
      assert.ok(f.quality);
      assert.ok(f.size > 0);
    }
    assert.deepEqual(
      d.body.trackFiles.map((f: any) => f.path),
      album.tracks.map((_, i) => `/music/${folder}${trackFileName(album, i)}`),
    );

    // The server's own mapper turns the payload into the folder the files were uploaded to.
    const mapped = mapLidarrPaths(
      "/music",
      d.body.trackFiles.map((f: any) => ({ path: f.path, kind: "file" as const })),
      "",
    );
    assert.deepEqual(mapped.folders, [folder]);
    assert.deepEqual(mapped.ignored, []);
    const viaArtist = mapLidarrPaths("/music", [{ path: d.body.artist.path, kind: "folder" }], "");
    assert.deepEqual(viaArtist.folders, [`${artist.name}/`]);
  });

  it("reset ?purge=1 deletes only objects the fakes created", async (t) => {
    if (!ready) return t.skip(skipReason);
    await s3.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: "music/Someone Else/keep.mp3", Body: "x" }),
    );
    const before = await keysUnder("music/");
    assert.ok(before.length > 1);
    const res = await post(`${r.base}/__control/reset?purge=1`);
    assert.equal(res.status, 200);
    assert.match(res.body.minioObjects, /purged \d+/);
    assert.deepEqual(await keysUnder("music/"), ["music/Someone Else/keep.mp3"]);
  });

  it("plain reset leaves MinIO objects alone and says so", async (t) => {
    if (!ready) return t.skip(skipReason);
    const album = r.fakes.catalog.albums.find((a) => a.state === "seeded")!;
    const done = await post(`${r.base}/__control/lidarr/complete/${album.mbid}`);
    assert.equal(done.status, 200);
    const n = (await keysUnder("music/")).length;
    const res = await post(`${r.base}/__control/reset`);
    assert.match(res.body.minioObjects, /not deleted/);
    assert.equal((await keysUnder("music/")).length, n);
    await post(`${r.base}/__control/reset?purge=1`);
  });

  it("auto mode: AlbumSearch drives grab then complete with no control calls", async (t) => {
    if (!ready) return t.skip(skipReason);
    r.config.autoCompleteSeconds = 2;
    hooks.length = 0;
    const album = r.fakes.catalog.albums.find((a) => a.state === "requestable" && a.type === "EP")!;
    const added = await fetch(api("/album"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ foreignAlbumId: album.mbid, addOptions: { searchForNewAlbum: true } }),
    });
    const { id } = (await added.json()) as { id: number };
    await fetch(api("/command"), {
      method: "POST",
      headers: { ...withKey, "content-type": "application/json" },
      body: JSON.stringify({ name: "AlbumSearch", albumIds: [id] }),
    });
    await sleep(1500);
    assert.equal(
      (await getJson(api("/queue"), withKey)).body.records.length,
      1,
      "grabbed after ~1s",
    );
    assert.deepEqual(
      hooks.map((h) => h.body.eventType),
      ["Grab"],
    );
    for (let i = 0; i < 40 && hooks.length < 2; i++) await sleep(250);
    assert.deepEqual(
      hooks.map((h) => h.body.eventType),
      ["Grab", "Download"],
      "one search, one lifecycle",
    );
    const [h] = (await getJson(api(`/album?foreignAlbumId=${album.mbid}`), withKey)).body;
    assert.equal(h.statistics.trackFileCount, album.tracks.length);
    r.config.autoCompleteSeconds = 0;
    await post(`${r.base}/__control/reset?purge=1`);
  });
});
