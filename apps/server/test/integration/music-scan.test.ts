import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { AlbumsResponse, ArtistsResponse, TracksResponse } from "@soundbucket/api";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { restoreBackup } from "../../src/backup/restore.js";
import { BackupService } from "../../src/backup/service.js";
import { LocalBackupStore } from "../../src/backup/store.js";
import { openDatabase } from "../../src/db/client.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { artPath } from "../../src/scan/covers.js";
import { probeUrl } from "../../src/scan/probe.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";
import { createS3Client, ObjectStore } from "../../src/storage/s3.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { type MusicFixtures, makeMusicFixtures } from "../helpers/music-fixtures.js";

const HOUR = 3_600_000;
let container: StartedMinioContainer | undefined;
let admin: S3Client;
let fx: MusicFixtures;
const dirs: string[] = [];
const envs: MediaEnv[] = [];

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  admin = new S3Client({
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: container.getUsername(), secretAccessKey: container.getPassword() },
  });
  await admin.send(new CreateBucketCommand({ Bucket: "media" }));
  const d = mkdtempSync(join(tmpdir(), "sb-mfx-"));
  dirs.push(d);
  fx = makeMusicFixtures(d);
}, 300_000);

afterAll(async () => {
  for (const e of envs) await e.cleanup().catch(() => undefined);
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const put = (key: string, body: Buffer) =>
  admin.send(new PutObjectCommand({ Bucket: "media", Key: key, Body: body }));
const del = (key: string) => admin.send(new DeleteObjectCommand({ Bucket: "media", Key: key }));
const move = async (from: string, to: string) => {
  await admin.send(
    new CopyObjectCommand({
      Bucket: "media",
      CopySource: `media/${encodeURIComponent(from).replace(/%2F/g, "/")}`,
      Key: to,
    }),
  );
  await del(from);
};

async function upload(p: string, only?: (rel: string) => boolean) {
  for (const [rel, body] of Object.entries(fx.files)) {
    if (!only || only(rel)) await put(p + rel, body);
  }
}

async function musicEnv(prefix: string, opts: { missingGraceMs?: number } = {}) {
  const commands: string[] = [];
  const probeKeys: string[] = [];
  const client = createS3Client(
    {
      endpoint: (container as StartedMinioContainer).getConnectionUrl(),
      region: "us-east-1",
      bucket: "media",
      accessKeyId: container?.getUsername() ?? "",
      secretAccessKey: container?.getPassword() ?? "",
      forcePathStyle: true,
      readOnly: true,
    },
    { label: "media" },
  );
  client.middlewareStack.add(
    (next, ctx) => async (args) => {
      commands.push(ctx.commandName ?? "");
      return next(args);
    },
    { step: "initialize", priority: "high", name: "spy" },
  );
  const store = new ObjectStore(client, "media", true);
  /** Tests flip these to simulate a flaky ffprobe / ffmpeg. */
  const chaos = { failProbe: (_key: string): boolean => false, ffmpegPath: "ffmpeg" };
  const env = makeMediaEnv({
    store,
    makeMusicScanner: (e, { artDir, metrics }) =>
      new MusicScanner({
        db: e.opened.db,
        store,
        settings: {
          probeConcurrency: 3,
          probeTimeoutMs: 60_000,
          missingGraceMs: opts.missingGraceMs ?? 72 * HOUR,
          ffprobePath: "ffprobe",
          get ffmpegPath() {
            return chaos.ffmpegPath;
          },
          artDir,
          version: "test",
        },
        logger: createSilentLogger(),
        metrics,
        now: () => e.clock.t,
        probeFile: async (key) => {
          probeKeys.push(key);
          if (chaos.failProbe(key)) return { ok: false, error: "simulated ffprobe timeout" };
          return probeUrl(await store.presignGet(key, 900), {
            ffprobePath: "ffprobe",
            timeoutMs: 60_000,
            userAgent: "SoundBucket/test",
          });
        },
      }),
  });
  envs.push(env);
  const adminUser = await env.addUser("admin", { admin: true });
  const lib = env.svc.libraries.create({ name: "Music", kind: "music", prefix });
  const listener = await env.addUser("listener");
  const outsider = await env.addUser("outsider");
  env.svc.libraries.setGrant({ libraryId: lib.id, userId: listener.id, role: "listener" });
  const cookie = await env.cookieFor(adminUser);
  const outsiderCookie = await env.cookieFor(outsider);
  async function scan(body: Record<string, unknown> = {}) {
    const res = await env.api.post(`/api/libraries/${lib.id}/scan`, body, { cookie });
    expect(res.statusCode).toBe(202);
    await env.scans.idle();
    const run = (
      await env.api.get(`/api/libraries/${lib.id}/scans/${res.json().run.id}`, { cookie })
    ).json();
    return run as {
      status: string;
      error: string | null;
      warnings: string[];
      counts: Record<string, number>;
    };
  }
  const rows = <T>(sql: string, ...args: unknown[]) =>
    env.opened.sqlite.prepare(sql).all(...args) as T[];
  const albums = async (q = "", who = cookie) =>
    AlbumsResponse.parse((await env.api.get(`/api/albums${q}`, { cookie: who })).json());
  const albumId = (title: string) =>
    rows<{ id: string }>("SELECT id FROM items WHERE kind = 'album' AND title = ?", title)[0]?.id;
  const trackId = (title: string) =>
    rows<{ id: string }>("SELECT id FROM tracks WHERE title = ?", title)[0]?.id;
  return {
    env,
    lib,
    cookie,
    outsiderCookie,
    listener,
    scan,
    rows,
    albums,
    albumId,
    trackId,
    commands,
    probeKeys,
    chaos,
  };
}

describe("music full scan (read-only bucket client)", () => {
  it("builds albums, tracks, artists, covers and search rows; browse APIs see them", async () => {
    const t = await musicEnv("m1/");
    await upload("m1/");
    const run = await t.scan();
    expect(run.status, run.error ?? "").toBe("ok");
    expect(JSON.stringify(run)).not.toContain("X-Amz-Signature");
    expect(run.warnings.some((w) => w.includes("unsupported codec alac"))).toBe(true);
    expect(run.warnings.some((w) => w.includes("Broken/Corrupt/bad.mp3"))).toBe(true);
    expect(run.counts.probeFailed).toBe(2);
    expect(run.counts.items).toBe(9);

    const titles = t
      .rows<{ title: string }>("SELECT title FROM items WHERE kind = 'album' ORDER BY title")
      .map((r) => r.title);
    expect(titles).toEqual([
      "Corrupt",
      "Feat Album",
      "Loose Album",
      "Mix Tape",
      "OK Computer",
      "Opus Album",
      "Plain Album",
      "The Dark Side of the Moon",
      "Two Discs",
    ]);
    expect(t.rows("SELECT 1 FROM tracks")).toHaveLength(18);

    // Every bucket command was a read.
    for (const c of new Set(t.commands))
      expect(["ListObjectsV2Command", "GetObjectCommand"], c).toContain(c);

    // Album artists and compilation handling.
    const aa = (title: string) =>
      t.rows<{ name: string; compilation: number; year: number | null; disc_count: number }>(
        "SELECT ar.name, al.compilation, al.year, al.disc_count FROM items i JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id WHERE i.title = ?",
        title,
      )[0];
    expect(aa("The Dark Side of the Moon")).toMatchObject({ name: "Pink Floyd", year: 1973 });
    expect(aa("Mix Tape")).toMatchObject({ name: "Various Artists", compilation: 1 });
    expect(aa("Feat Album")?.name).toBe("Miles Davis");
    expect(aa("Two Discs")?.disc_count).toBe(2);
    expect(aa("Plain Album")).toMatchObject({ name: "Untagged Artist", year: 2001 });
    expect(aa("Loose Album")?.name).toBe("Loose Artist");

    // Track details: disc and number, fallbacks, track artists.
    const tr = (title: string) =>
      t.rows<{ disc: number; number: number | null; id: string }>(
        "SELECT disc, number, id FROM tracks WHERE title = ?",
        title,
      )[0];
    expect(tr("Three")).toMatchObject({ disc: 2, number: 1 });
    expect(tr("First")).toMatchObject({ disc: 1, number: 1 });
    const blueArtists = t.rows<{ name: string }>(
      "SELECT a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = ? ORDER BY ta.idx",
      tr("Blue")?.id,
    );
    expect(blueArtists.map((r) => r.name)).toEqual(["Miles Davis feat. John Coltrane"]);

    // Covers: embedded (mp3), sidecar (flac), none for the rest; two sizes on disk.
    const cover = (title: string) =>
      t.rows<{ hash: string | null; source: string | null }>(
        "SELECT a.hash, a.source FROM items i LEFT JOIN art a ON a.id = i.cover_art_id WHERE i.title = ?",
        title,
      )[0];
    expect(cover("The Dark Side of the Moon")?.source).toBe("embedded");
    expect(cover("OK Computer")?.source).toBe("folder");
    expect(cover("Mix Tape")?.hash).toBeNull();
    for (const title of ["The Dark Side of the Moon", "OK Computer"]) {
      const hash = cover(title)?.hash as string;
      expect(existsSync(artPath(t.env.artDir, hash, "full")), title).toBe(true);
      expect(existsSync(artPath(t.env.artDir, hash, "thumb")), title).toBe(true);
    }

    // Search rows.
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM music_search WHERE entity_type = 'track'")[0]
        ?.n,
    ).toBe(18);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM music_search WHERE entity_type = 'album'")[0]
        ?.n,
    ).toBe(9);

    // Browse APIs.
    const all = await t.albums("?limit=200");
    expect(all.total).toBe(9);
    const dark = all.albums.find((a) => a.title === "The Dark Side of the Moon");
    expect(dark).toMatchObject({ trackCount: 3, year: 1973, type: "album" });
    expect(dark?.coverHash).toBeTruthy();
    const searched = await t.albums("?q=moon");
    expect(searched.albums.map((a) => a.title)).toEqual(["The Dark Side of the Moon"]);
    const detail = (
      await t.env.api.get(`/api/albums/${t.albumId("Two Discs")}`, { cookie: t.cookie })
    ).json();
    expect(detail.discCount).toBe(2);
    expect(detail.tracks.map((x: { title: string }) => x.title)).toEqual(["One", "Two", "Three"]);
    const artists = ArtistsResponse.parse(
      (await t.env.api.get("/api/artists?limit=200", { cookie: t.cookie })).json(),
    );
    expect(artists.artists.map((a) => a.name)).toContain("Various Artists");
    const songs = TracksResponse.parse(
      (await t.env.api.get("/api/tracks?limit=200&sort=title", { cookie: t.cookie })).json(),
    );
    expect(songs.total).toBe(18);
    const body = JSON.stringify([all, detail, artists, songs]);
    for (const k of ['"key"', '"bucket"', '"etag"', '"prefix"']) expect(body).not.toContain(k);
    // The Opus album (tags on the stream) and the root file came through the tag path.
    expect(t.albumId("Opus Album")).toBeTruthy();
    expect(t.rows("SELECT 1 FROM items WHERE source_key = '#loose album'")).toHaveLength(1);

    // Authorization: the outsider sees nothing.
    expect((await t.albums("", t.outsiderCookie)).total).toBe(0);
    const hidden = await t.env.api.get(`/api/albums/${t.albumId("Mix Tape")}`, {
      cookie: t.outsiderCookie,
    });
    expect(hidden.statusCode).toBe(404);
    const metrics = await t.env.metrics.registry.metrics();
    expect(metrics).toContain("sb_tracks{");
    expect(metrics).toContain('sb_items{library="');
    expect(metrics).toContain('sb_scan_files_total{outcome="new"}');
  }, 240_000);
});

describe("music incremental scans", () => {
  it("a second scan probes nothing; a changed track probes only its album", async () => {
    const t = await musicEnv("m2/");
    await upload("m2/", (r) => r.startsWith("Pink Floyd") || r.startsWith("Beck"));
    expect((await t.scan()).status).toBe("ok");
    const before = t.rows("SELECT updated_at FROM items");
    t.probeKeys.length = 0;
    t.env.clock.t += HOUR;
    const second = await t.scan();
    expect(second.counts).toMatchObject({ new: 0, changed: 0, missing: 0, probed: 0 });
    expect(t.probeKeys).toHaveLength(0);
    expect(t.rows("SELECT updated_at FROM items")).toEqual(before);

    await put("m2/Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak to Me.mp3", fx.reencoded);
    const third = await t.scan();
    expect(third.counts).toMatchObject({ changed: 1, probed: 3 });
    expect(t.probeKeys.every((k) => k.includes("Pink Floyd"))).toBe(true);
    expect(t.rows("SELECT 1 FROM tracks")).toHaveLength(6);
  }, 240_000);

  it("hides a missing track only, keeps the playlist entry, restores it, then purges", async () => {
    const t = await musicEnv("m3/");
    await upload("m3/", (r) => r.startsWith("Pink Floyd"));
    await t.scan();
    const albumId = t.albumId("The Dark Side of the Moon") as string;
    const breatheId = t.trackId("Breathe") as string;
    const pl = await t.env.api.post(
      "/api/playlists",
      { name: "Mine", albumId },
      { cookie: t.cookie },
    );
    expect(pl.statusCode).toBe(201);
    const plId = pl.json().id as string;

    const key = "m3/Pink Floyd/1973 - The Dark Side of the Moon/02 - Breathe.mp3";
    await del(key);
    t.env.clock.t += HOUR;
    const run = await t.scan();
    expect(run.counts.missing).toBe(1);
    const detail = (await t.env.api.get(`/api/albums/${albumId}`, { cookie: t.cookie })).json();
    expect(detail.tracks).toHaveLength(2);
    const p = (await t.env.api.get(`/api/playlists/${plId}`, { cookie: t.cookie })).json();
    expect(p.tracks).toHaveLength(2);
    expect(p.unavailableCount).toBe(1);
    expect(p.unavailableIds).toEqual([breatheId]);

    await put(
      key,
      fx.files["Pink Floyd/1973 - The Dark Side of the Moon/02 - Breathe.mp3"] as Buffer,
    );
    t.env.clock.t += HOUR;
    await t.scan();
    const back = (await t.env.api.get(`/api/playlists/${plId}`, { cookie: t.cookie })).json();
    expect(back.unavailableCount).toBe(0);
    expect(back.tracks).toHaveLength(3);
    expect(t.trackId("Breathe")).toBe(breatheId);

    // Every track gone: the album hides. After the grace period everything is purged but the playlist rows stay.
    for (const rel of Object.keys(fx.files).filter((r) => r.startsWith("Pink Floyd")))
      await del(`m3/${rel}`);
    t.env.clock.t += HOUR;
    const gone = await t.scan({ force: true });
    expect(gone.status).toBe("ok");
    expect((await t.albums()).total).toBe(0);
    expect(t.rows("SELECT 1 FROM playlist_tracks")).toHaveLength(3);
    t.env.clock.t += 100 * HOUR;
    const purge = await t.scan({ force: true });
    expect(purge.counts.purged).toBe(3);
    expect(t.rows("SELECT 1 FROM tracks")).toHaveLength(0);
    expect(t.rows("SELECT 1 FROM items WHERE kind = 'album'")).toHaveLength(0);
    expect(t.rows("SELECT 1 FROM artists")).toHaveLength(0);
    expect(t.rows("SELECT 1 FROM music_search")).toHaveLength(0);
    expect(t.rows("SELECT 1 FROM playlist_tracks")).toHaveLength(3);
    const emptied = (await t.env.api.get(`/api/playlists/${plId}`, { cookie: t.cookie })).json();
    expect(emptied.unavailableCount).toBe(3);
  }, 300_000);

  it("refuses a mass-missing run and force overrides it", async () => {
    const t = await musicEnv("m4/");
    const files = Array.from({ length: 24 }, (_, i) => ({
      rel: `Bulk/Album${i % 4}/0${i}.mp3`,
      body: fx.tone(
        `b${i}`,
        { title: `Bulk ${i}`, artist: "Bulk", album: `Album${i % 4}` },
        1 + (i % 5) / 10,
      ),
    }));
    for (const f of files) await put(`m4/${f.rel}`, f.body);
    expect((await t.scan()).counts.items).toBe(4);
    for (const f of files.slice(0, 22)) await del(`m4/${f.rel}`);
    t.env.clock.t += HOUR;
    const refused = await t.scan();
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("refusing");
    expect(t.rows("SELECT 1 FROM tracks")).toHaveLength(24);
    expect((await t.scan({ force: true })).status).toBe("ok");
  }, 300_000);
});

describe("music artist splitting rule", () => {
  const trackArtistNames = (t: Awaited<ReturnType<typeof musicEnv>>, title: string) =>
    t
      .rows<{ name: string }>(
        "SELECT a.name FROM tracks tr JOIN track_artists ta ON ta.track_id = tr.id JOIN artists a ON a.id = ta.artist_id WHERE tr.title = ? ORDER BY ta.idx",
        title,
      )
      .map((r) => r.name);
  const artistNames = (t: Awaited<ReturnType<typeof musicEnv>>) =>
    t.rows<{ name: string }>("SELECT name FROM artists ORDER BY name").map((r) => r.name);

  it("splits '/' around known artists, keeps AC/DC whole", async () => {
    const t = await musicEnv("m13/");
    const tags = (title: string, artist: string, albumArtist: string, album: string) => ({
      title,
      artist,
      album_artist: albumArtist,
      album,
    });
    const files: [string, Record<string, string>][] = [
      [
        "Thomas Bergersen/Illusions/01 Duet.mp3",
        tags("Duet", "Thomas Bergersen/Merethe Soltvedt", "Thomas Bergersen", "Illusions"),
      ],
      [
        "Thomas Bergersen/Illusions/02 Trio.mp3",
        tags(
          "Trio",
          "Thomas Bergersen/Two Steps from Hell/Merethe Soltvedt",
          "Thomas Bergersen",
          "Illusions",
        ),
      ],
      [
        "AC-DC/Back in Black/01 Hells Bells.mp3",
        tags("Hells Bells", "AC/DC", "AC/DC", "Back in Black"),
      ],
    ];
    for (const [i, [rel, tg]] of files.entries())
      await put(`m13/${rel}`, fx.tone(`s${i}`, tg, 1 + i / 10));
    const run = await t.scan();
    expect(run.status, run.error ?? "").toBe("ok");
    expect(trackArtistNames(t, "Duet")).toEqual(["Thomas Bergersen", "Merethe Soltvedt"]);
    expect(trackArtistNames(t, "Trio")).toEqual([
      "Thomas Bergersen",
      "Two Steps from Hell",
      "Merethe Soltvedt",
    ]);
    expect(trackArtistNames(t, "Hells Bells")).toEqual(["AC/DC"]);
    expect(artistNames(t)).toEqual([
      "AC/DC",
      "Merethe Soltvedt",
      "Thomas Bergersen",
      "Two Steps from Hell",
    ]);
    expect(
      t
        .rows<{ merge_version: number }>("SELECT merge_version FROM albums")
        .every((r) => r.merge_version === 2),
    ).toBe(true);
  }, 240_000);

  it("an unchanged library merged with the old rule is re-split on the next normal rescan", async () => {
    const t = await musicEnv("m14/");
    const base = { artist: "x", album_artist: "Thomas Bergersen", album: "Illusions" };
    await put(
      "m14/Thomas Bergersen/Illusions/01 Duet.mp3",
      fx.tone("o1", { ...base, title: "Duet", artist: "Thomas Bergersen/Merethe Soltvedt" }, 1),
    );
    await put(
      "m14/Thomas Bergersen/Illusions/02 Solo.mp3",
      fx.tone("o2", { ...base, title: "Solo", artist: "Thomas Bergersen" }, 1.1),
    );
    expect((await t.scan()).status).toBe("ok");

    // Rewind the DB to what the old ';'-only rule stored: one combined artist, version 1.
    const combined = "Thomas Bergersen/Merethe Soltvedt";
    t.env.opened.sqlite.exec(`
      INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at)
        SELECT 'old-combined', library_id, '${combined}', lower('${combined}'), lower('${combined}'), created_at
        FROM artists WHERE name = 'Thomas Bergersen';
      DELETE FROM track_artists WHERE track_id = (SELECT id FROM tracks WHERE title = 'Duet');
      INSERT INTO track_artists (track_id, artist_id, idx)
        SELECT id, 'old-combined', 0 FROM tracks WHERE title = 'Duet';
      DELETE FROM artists WHERE name = 'Merethe Soltvedt';
      UPDATE albums SET merge_version = 1;
    `);
    expect(trackArtistNames(t, "Duet")).toEqual([combined]);
    expect(artistNames(t)).toEqual(["Thomas Bergersen", combined]);

    // Same bytes, normal (non-forced, non-full) rescan: the album is re-merged.
    t.probeKeys.length = 0;
    t.env.clock.t += HOUR;
    const run = await t.scan();
    expect(run.status, run.error ?? "").toBe("ok");
    expect(run.counts).toMatchObject({ new: 0, changed: 0, unchanged: 2 });
    expect(t.probeKeys).toHaveLength(2);
    expect(trackArtistNames(t, "Duet")).toEqual(["Thomas Bergersen", "Merethe Soltvedt"]);
    expect(trackArtistNames(t, "Solo")).toEqual(["Thomas Bergersen"]);
    // The orphaned combined artist (and its search row) went through the normal cleanup.
    expect(artistNames(t)).toEqual(["Merethe Soltvedt", "Thomas Bergersen"]);
    expect(
      t.rows("SELECT 1 FROM music_search WHERE entity_type = 'artist' AND title = ?", combined),
    ).toHaveLength(0);
    expect(t.rows("SELECT 1 FROM albums WHERE merge_version <> 2")).toHaveLength(0);

    // Once is enough: the next rescan probes nothing.
    t.probeKeys.length = 0;
    t.env.clock.t += HOUR;
    await t.scan();
    expect(t.probeKeys).toHaveLength(0);
  }, 240_000);

  it("reads genres from real tags, and re-reads them once for a library scanned before genres existed", async () => {
    const t = await musicEnv("m14g/");
    const base = { artist: "Band", album_artist: "Band", album: "Mixed" };
    await put(
      "m14g/Band/Mixed/01 A.mp3",
      fx.tone("g1", { ...base, title: "A", genre: "Rock;Drum & Bass" }, 1),
    );
    await put(
      "m14g/Band/Mixed/02 B.mp3",
      fx.tone("g2", { ...base, title: "B", genre: "(17)" }, 1.1),
    );
    await put("m14g/Band/Mixed/03 C.mp3", fx.tone("g3", { ...base, title: "C" }, 1.2));
    expect((await t.scan()).status).toBe("ok");
    const genresOf = (title: string) =>
      t
        .rows<{ name: string }>(
          "SELECT g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id JOIN tracks tr ON tr.id = tg.track_id WHERE tr.title = ? ORDER BY tg.idx",
          title,
        )
        .map((r) => r.name);
    expect(genresOf("A")).toEqual(["Rock", "Drum & Bass"]);
    expect(genresOf("B")).toEqual(["Rock"]);
    expect(genresOf("C")).toEqual([]);

    // Rewind to what the previous version stored: no genres, tracks on tags version 1.
    const before = t.rows("SELECT id, album_item_id, file_id, title FROM tracks ORDER BY id");
    t.env.opened.sqlite.exec(
      "DELETE FROM track_genres; DELETE FROM genres; UPDATE tracks SET tags_version = 1",
    );
    t.probeKeys.length = 0;
    t.commands.length = 0;
    t.env.clock.t += HOUR;
    const run = await t.scan();
    expect(run.status, run.error ?? "").toBe("ok");
    expect(run.counts).toMatchObject({ new: 0, changed: 0, unchanged: 3 });
    expect(t.probeKeys).toHaveLength(3);
    expect(genresOf("A")).toEqual(["Rock", "Drum & Bass"]);
    expect(genresOf("B")).toEqual(["Rock"]);
    expect(t.rows("SELECT id, album_item_id, file_id, title FROM tracks ORDER BY id")).toEqual(
      before,
    );
    // The bucket was only read.
    expect(t.commands.filter((c) => /^(Put|Delete|Copy)/.test(c))).toEqual([]);

    t.probeKeys.length = 0;
    t.env.clock.t += HOUR;
    await t.scan();
    expect(t.probeKeys).toHaveLength(0);
  }, 240_000);

  it("a '/' value splits on a whole artist that exists elsewhere in the library", async () => {
    const t = await musicEnv("m15/");
    await put(
      "m15/Beck/Odelay/01 Devil.mp3",
      fx.tone("k1", { title: "Devil", artist: "Beck", album: "Odelay", album_artist: "Beck" }, 1),
    );
    await put(
      "m15/Mix/Collab/01 Together.mp3",
      fx.tone("k2", { title: "Together", artist: "Beck/Nobody Known", album: "Collab" }, 1.1),
    );
    expect((await t.scan()).status).toBe("ok");
    expect(trackArtistNames(t, "Together")).toEqual(["Beck", "Nobody Known"]);
  }, 240_000);
});

describe("music re-link", () => {
  it("renaming an album folder keeps ids, added_at and cover", async () => {
    const t = await musicEnv("m5/");
    await upload("m5/", (r) => r.startsWith("Pink Floyd"));
    await t.scan();
    const albumId = t.albumId("The Dark Side of the Moon");
    const tracksBefore = t.rows<{ id: string }>("SELECT id FROM tracks ORDER BY id");
    const meta = t.rows<{ added_at: number; cover_art_id: string }>(
      "SELECT added_at, cover_art_id FROM items WHERE id = ?",
      albumId,
    )[0];
    t.env.clock.t += HOUR;
    for (const rel of Object.keys(fx.files).filter((r) => r.startsWith("Pink Floyd"))) {
      await move(
        `m5/${rel}`,
        `m5/${rel.replace("1973 - The Dark Side of the Moon", "Dark Side (Remaster)")}`,
      );
    }
    const run = await t.scan();
    expect(run.counts).toMatchObject({ relinked: 1, new: 0, missing: 0 });
    expect(t.albumId("The Dark Side of the Moon")).toBe(albumId);
    expect(t.rows("SELECT id FROM tracks ORDER BY id")).toEqual(tracksBefore);
    expect(
      t.rows<{ source_key: string; added_at: number; cover_art_id: string }>(
        "SELECT source_key, added_at, cover_art_id FROM items WHERE id = ?",
        albumId,
      )[0],
    ).toMatchObject({ source_key: "m5/Pink Floyd/Dark Side (Remaster)/", ...meta });
  }, 240_000);

  it("renaming or moving one file keeps its track id and playlist membership", async () => {
    const t = await musicEnv("m6/");
    await upload("m6/", (r) => r.startsWith("Pink Floyd") || r.startsWith("Beck"));
    await t.scan();
    const albumId = t.albumId("The Dark Side of the Moon") as string;
    const breathe = t.trackId("Breathe") as string;
    const run1 = await t.env.api.post(
      "/api/playlists",
      { name: "P", trackIds: [breathe] },
      { cookie: t.cookie },
    );
    expect(run1.statusCode).toBe(201);
    t.env.clock.t += HOUR;
    const dir = "m6/Pink Floyd/1973 - The Dark Side of the Moon";
    await move(`${dir}/02 - Breathe.mp3`, `${dir}/02 - Breathe (renamed).mp3`);
    const a = await t.scan();
    expect(a.counts).toMatchObject({ filesRelinked: 1, new: 0, missing: 0 });
    expect(t.trackId("Breathe")).toBe(breathe);
    const pl = (
      await t.env.api.get(`/api/playlists/${run1.json().id}`, { cookie: t.cookie })
    ).json();
    expect(pl.unavailableCount).toBe(0);
    expect(pl.tracks).toHaveLength(1);

    // Move it into another album's folder: the track follows its file.
    t.env.clock.t += HOUR;
    await move(`${dir}/02 - Breathe (renamed).mp3`, "m6/Beck/Two Discs/CD1/03 Breathe.mp3");
    const b = await t.scan();
    expect(b.counts).toMatchObject({ filesRelinked: 1, new: 0 });
    expect(t.trackId("Breathe")).toBe(breathe);
    expect(
      t.rows<{ album_item_id: string }>("SELECT album_item_id FROM tracks WHERE id = ?", breathe)[0]
        ?.album_item_id,
    ).not.toBe(albumId);
  }, 300_000);

  it("a re-encoded file (new ETag) is a new track", async () => {
    const t = await musicEnv("m7/");
    await upload("m7/", (r) => r.startsWith("Pink Floyd"));
    await t.scan();
    const speak = t.trackId("Speak to Me");
    await put("m7/Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak to Me.mp3", fx.reencoded);
    t.env.clock.t += HOUR;
    await t.scan();
    // Same key, new bytes: the file row (and the track) is updated in place.
    expect(t.trackId("Speak to Me")).toBe(speak);
    // Renamed AND re-encoded: no signature match, so a new track appears and the old one hides.
    t.env.clock.t += HOUR;
    await move(
      "m7/Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak to Me.mp3",
      "m7/Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak.mp3",
    );
    await put(
      "m7/Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak.mp3",
      fx.files["Pink Floyd/1973 - The Dark Side of the Moon/01 - Speak to Me.mp3"] as Buffer,
    );
    const run = await t.scan();
    expect(run.counts.filesRelinked ?? 0).toBe(0);
    expect(t.rows("SELECT 1 FROM tracks WHERE title = 'Speak to Me'")).toHaveLength(2);
  }, 240_000);

  it("an ambiguous file match re-links nothing and warns", async () => {
    const t = await musicEnv("m8/");
    const same = fx.tone("dup", { title: "Dup", artist: "A", album: "Dup Album" }, 2);
    await put("m8/A/Dup Album/01 One.mp3", same);
    await put("m8/A/Dup Album/02 Two.mp3", same);
    await t.scan();
    t.env.clock.t += HOUR;
    await move("m8/A/Dup Album/01 One.mp3", "m8/A/Dup Album/01 Uno.mp3");
    await move("m8/A/Dup Album/02 Two.mp3", "m8/A/Dup Album/02 Dos.mp3");
    const run = await t.scan();
    expect(run.counts.filesRelinked ?? 0).toBe(0);
    expect(run.warnings.some((w) => w.includes("relink ambiguous"))).toBe(true);
  }, 240_000);
});

describe("music backup and restore", () => {
  it("keeps playlists, and a following scan keeps track ids", async () => {
    const t = await musicEnv("m11/");
    await upload("m11/", (r) => r.startsWith("Pink Floyd"));
    await t.scan();
    const albumId = t.albumId("The Dark Side of the Moon") as string;
    const pl = await t.env.api.post(
      "/api/playlists",
      { name: "Keep", albumId },
      { cookie: t.cookie },
    );
    expect(pl.statusCode).toBe(201);
    const trackIds = t.rows<{ id: string }>("SELECT id FROM tracks ORDER BY id").map((r) => r.id);

    const dir = mkdtempSync(join(tmpdir(), "sb-mbk-"));
    dirs.push(dir);
    const store = new LocalBackupStore(join(dir, "backups"));
    const metrics = createMetrics({ version: "test", dbPath: join(dir, "x.db") });
    const service = new BackupService({
      sqlite: t.env.opened.sqlite,
      store,
      logger: createSilentLogger(),
      metrics,
      now: () => new Date(),
      tmpDir: join(dir, "tmp"),
      appVersion: "test",
      retention: { recent: 5, weekly: 1, monthly: 1 },
    });
    await service.create("test");
    const target = join(dir, "restored", "soundbucket.db");
    await restoreBackup({
      store,
      dbPath: target,
      tmpDir: join(dir, "tmp2"),
      force: false,
      logger: createSilentLogger(),
    });
    const restored = openDatabase(target);
    const count = (table: string) =>
      (restored.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
    expect(count("playlists")).toBe(1);
    expect(count("playlist_tracks")).toBe(3);
    expect(count("tracks")).toBe(3);

    const freshArt = mkdtempSync(join(tmpdir(), "sb-mart-"));
    dirs.push(freshArt);
    const store2 = new ObjectStore(
      createS3Client(
        {
          endpoint: (container as StartedMinioContainer).getConnectionUrl(),
          region: "us-east-1",
          bucket: "media",
          accessKeyId: container?.getUsername() ?? "",
          secretAccessKey: container?.getPassword() ?? "",
          forcePathStyle: true,
          readOnly: true,
        },
        { label: "media" },
      ),
      "media",
      true,
    );
    const scanner = new MusicScanner({
      db: restored.db,
      store: store2,
      settings: {
        probeConcurrency: 2,
        probeTimeoutMs: 60_000,
        missingGraceMs: 72 * HOUR,
        ffprobePath: "ffprobe",
        ffmpegPath: "ffmpeg",
        artDir: freshArt,
        version: "test",
      },
      logger: createSilentLogger(),
      metrics,
      now: () => t.env.clock.t,
    });
    const res = await scanner.scan(t.lib, { runId: "r", full: false, force: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.counts).toMatchObject({ new: 0, changed: 0 });
    expect(
      (restored.sqlite.prepare("SELECT id FROM tracks ORDER BY id").all() as { id: string }[]).map(
        (r) => r.id,
      ),
    ).toEqual(trackIds);
    expect(count("playlist_tracks")).toBe(3);
    restored.close();
  }, 240_000);
});

describe("music scan robustness", () => {
  it("a corrupt file is a warning and other tracks still import; a deleted art file is regenerated", async () => {
    const t = await musicEnv("m9/");
    await upload("m9/", (r) => r.startsWith("Broken") || r.startsWith("Radiohead"));
    const run = await t.scan();
    expect(run.counts.probeFailed).toBe(1);
    expect(t.rows("SELECT 1 FROM tracks WHERE title = 'Survivor'")).toHaveLength(1);
    const hash = t.rows<{ hash: string }>(
      "SELECT a.hash FROM items i JOIN art a ON a.id = i.cover_art_id WHERE i.title = 'OK Computer'",
    )[0]?.hash as string;
    rmSync(artPath(t.env.artDir, hash, "thumb"));
    t.env.clock.t += HOUR;
    await t.scan();
    expect(existsSync(artPath(t.env.artDir, hash, "thumb"))).toBe(true);
  }, 240_000);

  it("a transient probe failure keeps previously good tracks visible; a mass failure is refused unless forced", async () => {
    const t = await musicEnv("m11/");
    await upload("m11/", (r) => r.startsWith("Pink Floyd") || r.startsWith("Beck"));
    expect((await t.scan()).status).toBe("ok");
    const tracks = t.rows("SELECT 1 FROM tracks").length;
    const visible = (await t.albums()).total;
    expect(tracks).toBe(6);

    // One flaky probe among six on a full scan: the file keeps its good probe.
    t.chaos.failProbe = (k) => k.includes("Breathe");
    t.env.clock.t += HOUR;
    const one = await t.scan({ full: true });
    expect(one.status).toBe("ok");
    expect(one.counts.probeFailed).toBe(1);
    expect(
      t.rows<{ probe_status: string; probe_error: string | null }>(
        "SELECT probe_status, probe_error FROM files WHERE key LIKE '%Breathe%'",
      )[0],
    ).toMatchObject({ probe_status: "ok", probe_error: "simulated ffprobe timeout" });
    expect((await t.albums()).total).toBe(visible);
    expect(t.rows("SELECT 1 FROM tracks")).toHaveLength(tracks);

    // Every probe fails (>= 5 probes): the write phase is refused, scan_runs says so.
    t.chaos.failProbe = () => true;
    t.env.clock.t += HOUR;
    const all = await t.scan({ full: true });
    expect(all.status).toBe("failed");
    expect(all.error).toContain("probes failed");
    expect((await t.albums()).total).toBe(visible);

    // Forced: still nothing is hidden, because the files' bytes are unchanged and were good.
    t.env.clock.t += HOUR;
    expect((await t.scan({ full: true, force: true })).status).toBe("ok");
    expect(t.rows("SELECT 1 FROM files WHERE probe_status = 'ok'")).toHaveLength(tracks);
    expect((await t.albums()).total).toBe(visible);
  }, 300_000);

  it("keeps an existing cover when extraction fails but the cover source still exists", async () => {
    const t = await musicEnv("m12/");
    await upload("m12/", (r) => r.startsWith("Radiohead"));
    await t.scan();
    const cover = () =>
      t.rows<{ cover_art_id: string | null }>(
        "SELECT cover_art_id FROM items WHERE title = 'OK Computer'",
      )[0]?.cover_art_id;
    const before = cover();
    expect(before).toBeTruthy();
    t.chaos.ffmpegPath = "false"; // exits 1: every extraction fails
    t.env.clock.t += HOUR;
    expect((await t.scan({ full: true })).status).toBe("ok");
    expect(cover()).toBe(before);
  }, 240_000);

  it("a failed listing leaves the DB untouched", async () => {
    const t = await musicEnv("m10/");
    await upload("m10/", (r) => r.startsWith("Beck"));
    await t.scan();
    const before = t.rows("SELECT id, updated_at FROM items");
    const broken = new MusicScanner({
      db: t.env.opened.db,
      store: {
        // biome-ignore lint/correctness/useYield: a listing that fails straight away
        list: async function* () {
          throw new Error("listing exploded");
        },
        presignGet: async () => "",
        getBytes: async () => null,
      },
      settings: {
        probeConcurrency: 1,
        probeTimeoutMs: 1000,
        missingGraceMs: 72 * HOUR,
        ffprobePath: "ffprobe",
        ffmpegPath: "ffmpeg",
        artDir: t.env.artDir,
        version: "test",
      },
      logger: createSilentLogger(),
      metrics: t.env.metrics,
      now: () => t.env.clock.t,
    });
    const res = await broken.scan(t.lib, { runId: "x", full: false, force: false });
    expect(res.ok).toBe(false);
    expect(t.rows("SELECT id, updated_at FROM items")).toEqual(before);
    expect(t.rows("SELECT 1 FROM tracks").length).toBe(3);
  }, 120_000);
});
