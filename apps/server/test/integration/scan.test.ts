import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { HomeResponse, ItemDetail, ItemsResponse, StreamResponse } from "@soundbucket/api";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApp } from "../../src/app.js";
import { createAuthServices } from "../../src/auth/services.js";
import { restoreBackup } from "../../src/backup/restore.js";
import { BackupService } from "../../src/backup/service.js";
import { LocalBackupStore } from "../../src/backup/store.js";
import { runCli } from "../../src/cli.js";
import { loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { artPath, jpegSize } from "../../src/scan/covers.js";
import { probeUrl } from "../../src/scan/probe.js";
import { LibraryScanner } from "../../src/scan/scanner.js";
import { createS3Client, ObjectStore, READ_ONLY_ALLOWLIST } from "../../src/storage/s3.js";
import { checksum, createAbsDb } from "../helpers/abs-fixture.js";
import { type MediaEnv, makeMediaEnv, seedBook } from "../helpers/media-env.js";
import { type Fixtures, makeFixtures } from "../helpers/media-fixtures.js";

const HOUR = 3_600_000;
let container: StartedMinioContainer | undefined;
let admin: S3Client;
let fx: Fixtures;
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
  const d = mkdtempSync(join(tmpdir(), "sb-fx-"));
  dirs.push(d);
  fx = makeFixtures(d);
}, 240_000);

afterAll(async () => {
  for (const e of envs) await e.cleanup().catch(() => undefined);
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// --- helpers ---------------------------------------------------------------------------------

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

function storeFor(endpoint: string, commands?: string[]): ObjectStore {
  const client = createS3Client(
    {
      endpoint,
      region: "us-east-1",
      bucket: "media",
      accessKeyId: container?.getUsername() ?? "",
      secretAccessKey: container?.getPassword() ?? "",
      forcePathStyle: true,
      readOnly: true, // the real bucket may be read-only: the scanner must never need to write
    },
    { label: "media" },
  );
  if (commands) {
    client.middlewareStack.add(
      (next, ctx) => async (args) => {
        commands.push(ctx.commandName ?? "");
        return next(args);
      },
      { step: "initialize", priority: "high", name: "spy" },
    );
  }
  return new ObjectStore(client, "media", true);
}

async function scanEnv(prefix: string, opts: { endpoint?: string } = {}) {
  const commands: string[] = [];
  const probeKeys: string[] = [];
  /** Tests flip this to simulate a flaky ffprobe. */
  const chaos = { failProbe: (_key: string): boolean => false };
  const store = storeFor(
    opts.endpoint ?? (container as StartedMinioContainer).getConnectionUrl(),
    commands,
  );
  const scanners: LibraryScanner[] = [];
  const env = makeMediaEnv({
    store,
    makeScanner: (e, { artDir, metrics }) => {
      const s = new LibraryScanner({
        db: e.opened.db,
        store,
        settings: {
          probeConcurrency: 3,
          probeTimeoutMs: 60_000,
          missingGraceMs: 72 * HOUR,
          ffprobePath: "ffprobe",
          ffmpegPath: "ffmpeg",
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
      });
      scanners.push(s);
      return s;
    },
  });
  envs.push(env);
  const w = await env.world(prefix);
  const cookie = await env.cookieFor(w.admin);
  const listener = await env.cookieFor(w.listener);
  const outsider = await env.cookieFor(w.outsider);
  async function scan(body: Record<string, unknown> = {}) {
    const res = await env.api.post(`/api/libraries/${w.lib.id}/scan`, body, { cookie });
    expect(res.statusCode).toBe(202);
    await env.scans.idle();
    const run = (
      await env.api.get(`/api/libraries/${w.lib.id}/scans/${res.json().run.id}`, { cookie })
    ).json();
    return run as {
      status: string;
      error: string | null;
      warnings: string[];
      counts: Record<string, number>;
    };
  }
  const list = async (q = "", who = cookie) =>
    ItemsResponse.parse((await env.api.get(`/api/items${q}`, { cookie: who })).json());
  const rows = <T>(sql: string, ...args: unknown[]) =>
    env.opened.sqlite.prepare(sql).all(...args) as T[];
  return {
    env,
    w,
    cookie,
    listener,
    outsider,
    scan,
    list,
    rows,
    commands,
    probeKeys,
    scanners,
    chaos,
  };
}

async function uploadStandard(p: string) {
  const k = {
    m4b: `${p}Jane Austen/Pride and Prejudice {Rosamund Pike}/book.m4b`,
    cover: `${p}Jane Austen/Pride and Prejudice {Rosamund Pike}/cover.jpg`,
    parts: [1, 2, 10].map(
      (n) => `${p}Terry Pratchett/Discworld/Vol 1 - 1983 - The Colour of Magic/Part ${n}.mp3`,
    ),
    loose: `${p}Loose Book.mp3`,
    corrupt: `${p}Broken/Corrupt/bad.mp3`,
  };
  await put(k.m4b, fx.m4b);
  await put(k.cover, fx.coverJpg);
  await Promise.all(k.parts.map((key, i) => put(key, fx.parts[i] as Buffer)));
  await put(k.loose, fx.loose);
  await put(k.corrupt, fx.corrupt);
  await put(`${p}Jane Austen/.hidden/x.mp3`, fx.loose);
  await put(`${p}readme.txt`, Buffer.from("hello"));
  return k;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const sqliteOf = (e: MediaEnv) => e.opened.sqlite;

// --- tests -----------------------------------------------------------------------------------

describe("full scan (read-only bucket client)", () => {
  it("builds items, files, chapters, people, series, search rows and covers", async () => {
    const t = await scanEnv("t1/");
    await uploadStandard("t1/");
    const run = await t.scan();
    expect(run.status).toBe("ok");
    expect(run.counts).toMatchObject({
      listed: 9,
      new: 6,
      changed: 0,
      missing: 0,
      probed: 6,
      probeFailed: 1,
      relinked: 0,
      items: 3,
    });
    expect(run.warnings.some((w) => w.includes("Broken/Corrupt/bad.mp3"))).toBe(true);
    expect(JSON.stringify(run)).not.toContain("X-Amz-Signature");

    // Every bucket command was a read, and none was refused by the read-only guard.
    expect(t.commands.length).toBeGreaterThan(0);
    for (const c of new Set(t.commands))
      expect(["ListObjectsV2Command", "GetObjectCommand"], c).toContain(c);
    for (const c of t.commands) expect(READ_ONLY_ALLOWLIST.has(c)).toBe(true);

    const list = await t.list("?sort=title&order=asc");
    expect(list.items.map((i) => i.title)).toEqual([
      "The Colour of Magic",
      "Loose Book",
      "Pride and Prejudice",
    ]);
    const pnp = list.items.find((i) => i.title === "Pride and Prejudice");
    const tcm = list.items.find((i) => i.title === "The Colour of Magic");
    expect(pnp?.authors.map((a) => a.name)).toEqual(["Jane Austen"]);
    expect(pnp?.narrators.map((a) => a.name)).toEqual(["Rosamund Pike"]);
    expect(tcm?.authors.map((a) => a.name)).toEqual(["Terry Pratchett"]);
    expect(tcm?.narrators.map((a) => a.name)).toEqual(["Nigel Planer"]);
    expect(tcm?.series).toMatchObject([{ name: "Discworld", sequence: "1" }]);
    expect(pnp?.coverHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tcm?.coverHash).toMatch(/^[0-9a-f]{64}$/);
    expect(list.items.find((i) => i.title === "Loose Book")?.coverHash).toBeNull();

    const detail = ItemDetail.parse(
      (await t.env.api.get(`/api/items/${pnp?.id}`, { cookie: t.cookie })).json(),
    );
    expect(detail.chapters.map((c) => c.title)).toEqual(["Opening", "Middle", "End"]);
    expect(detail.chapters.map((c) => c.startMs)).toEqual([0, 2000, 4000]);
    expect(detail.files).toHaveLength(1);
    expect(detail.durationMs).toBeGreaterThan(5900);

    const tcmDetail = ItemDetail.parse(
      (await t.env.api.get(`/api/items/${tcm?.id}`, { cookie: t.cookie })).json(),
    );
    expect(tcmDetail.files).toHaveLength(3);
    expect(tcmDetail.files.map((f) => f.offsetMs)).toEqual([
      0,
      tcmDetail.files[0]?.durationMs,
      (tcmDetail.files[0]?.durationMs ?? 0) + (tcmDetail.files[1]?.durationMs ?? 0),
    ]);
    expect(tcmDetail.chapters).toHaveLength(3);
    expect(tcmDetail.publishYear).toBe(1983);
    // Natural sort: Part 2 before Part 10.
    expect(tcmDetail.files.map((f) => f.size)).toEqual([
      fx.parts[0]?.length,
      fx.parts[1]?.length,
      fx.parts[2]?.length,
    ]);

    // Covers: two sizes on disk, never upscaled.
    for (const hash of [pnp?.coverHash, tcm?.coverHash] as string[]) {
      const full = artPath(t.env.artDir, hash, "full");
      const thumb = artPath(t.env.artDir, hash, "thumb");
      expect(existsSync(full)).toBe(true);
      expect(existsSync(thumb)).toBe(true);
      expect(jpegSize(readFileSync(full))).toEqual({ width: 400, height: 400 });
      expect(jpegSize(readFileSync(thumb))).toEqual({ width: 240, height: 240 });
    }
    const sources = t
      .rows<{ source: string }>("SELECT source FROM art ORDER BY source")
      .map((r) => r.source);
    expect(sources).toEqual(["embedded", "folder"]);
    const cover = await t.env.api.get(`/api/items/${tcm?.id}/cover?size=full&v=${tcm?.coverHash}`, {
      cookie: t.cookie,
    });
    expect(cover.statusCode).toBe(200);
    expect(cover.headers["cache-control"]).toContain("immutable");

    // Rows and search.
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM files")[0]?.n).toBe(6);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM files WHERE probe_status = 'failed'")[0]?.n,
    ).toBe(1);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM item_search")[0]?.n).toBe(3);
    expect((await t.list("?q=disc")).items.map((i) => i.title)).toEqual(["The Colour of Magic"]);
    expect((await t.list("?q=pride%20rosamund")).items.map((i) => i.title)).toEqual([
      "Pride and Prejudice",
    ]);
    expect((await t.list("?q=nigel")).total).toBe(1);

    const home = HomeResponse.parse(
      (await t.env.api.get("/api/home", { cookie: t.cookie })).json(),
    );
    expect(home.recentlyAdded).toHaveLength(3);

    // Nothing internal leaks, and presigned URLs only appear in the stream response.
    const raw =
      (await t.env.api.get("/api/items", { cookie: t.cookie })).body + JSON.stringify(detail);
    for (const w of ["t1/", "X-Amz", "bucket", "etag"]) expect(raw).not.toContain(w);
    expect(JSON.stringify(t.rows("SELECT probe_error FROM files"))).not.toContain(
      "X-Amz-Signature",
    );

    // Stream URLs work against the bucket directly, with Range.
    const stream = StreamResponse.parse(
      (await t.env.api.get(`/api/items/${pnp?.id}/stream`, { cookie: t.cookie })).json(),
    );
    const audio = await fetch(stream.files[0]?.url ?? "", { headers: { range: "bytes=0-99" } });
    expect(audio.status).toBe(206);
    expect((await audio.arrayBuffer()).byteLength).toBe(100);

    // Metrics exist after a scan.
    const metrics = await t.env.metrics.registry.metrics();
    for (const name of [
      "sb_scan_runs_total",
      "sb_scan_duration_seconds",
      "sb_scan_last_success_timestamp_seconds",
      "sb_scan_objects_listed",
      "sb_scan_files_total",
      "sb_probe_duration_seconds",
      "sb_items",
      "sb_files_missing",
      "sb_stream_urls_issued_total",
    ]) {
      expect(metrics, name).toContain(name);
    }
    expect(metrics).toMatch(/sb_items\{library="[^"]+",kind="book"\} 3/);

    // Authorization on real data: no grant is a 404 for items, stream, cover.
    for (const url of [
      `/api/items/${pnp?.id}`,
      `/api/items/${pnp?.id}/stream`,
      `/api/items/${pnp?.id}/cover`,
    ]) {
      expect((await t.env.api.get(url, { cookie: t.outsider })).statusCode).toBe(404);
    }
  });
});

describe("incremental scans", () => {
  it("probes nothing when nothing changed and only the changed book otherwise", async () => {
    const t = await scanEnv("t2/");
    await uploadStandard("t2/");
    await t.scan();
    const before = t.rows<{ id: string; updated_at: number }>(
      "SELECT id, updated_at FROM items ORDER BY id",
    );
    t.env.clock.t += 1000;
    const probesAfterFirst = t.probeKeys.length;
    const second = await t.scan();
    expect(second.status).toBe("ok");
    expect(second.counts).toMatchObject({ new: 0, changed: 0, unchanged: 6, probed: 0, items: 3 });
    expect(t.probeKeys.length).toBe(probesAfterFirst);
    expect(t.rows("SELECT id, updated_at FROM items ORDER BY id")).toEqual(before);

    // A new last-modified time alone (same bytes) is not a change worth probing.
    await put("t2/Loose Book.mp3", fx.loose);
    const touched = await t.scan();
    expect(touched.counts.probed).toBe(0);
    expect(t.rows("SELECT id, updated_at FROM items ORDER BY id")).toEqual(before);

    // One changed file: only its book is probed.
    await put(
      "t2/Terry Pratchett/Discworld/Vol 1 - 1983 - The Colour of Magic/Part 2.mp3",
      fx.changedPart,
    );
    const third = await t.scan();
    expect(third.counts).toMatchObject({ changed: 1, probed: 3 });
    const probed = t.probeKeys.slice(probesAfterFirst);
    expect(probed).toHaveLength(3);
    expect(probed.every((k) => k.includes("Colour of Magic"))).toBe(true);
    const after = t.rows<{ id: string }>("SELECT id FROM items ORDER BY id").map((r) => r.id);
    expect(after).toEqual(before.map((r) => r.id));
  });

  it("hides an item whose object is deleted, keeps progress, restores it, and purges after the grace period", async () => {
    const t = await scanEnv("t3/");
    await uploadStandard("t3/");
    await t.scan();
    const loose = (await t.list()).items.find((i) => i.title === "Loose Book");
    const id = loose?.id as string;
    await t.env.api.put(
      `/api/progress/books/${id}`,
      {
        positionMs: 500,
        durationMs: 1000,
        isFinished: false,
        clientUpdatedAt: t.env.clock.t - 10,
        deviceId: "d",
      },
      { cookie: t.cookie },
    );

    await del("t3/Loose Book.mp3");
    const hidden = await t.scan();
    expect(hidden.counts).toMatchObject({ missing: 1, items: 2 });
    expect((await t.env.api.get(`/api/items/${id}`, { cookie: t.cookie })).statusCode).toBe(404);
    expect((await t.env.api.get(`/api/items/${id}/stream`, { cookie: t.cookie })).statusCode).toBe(
      404,
    );
    expect((await t.list()).items.map((i) => i.id)).not.toContain(id);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM progress")[0]?.n).toBe(1);
    expect(await t.env.metrics.registry.metrics()).toMatch(/sb_files_missing\{library="[^"]+"\} 1/);

    await put("t3/Loose Book.mp3", fx.loose);
    const back = await t.scan();
    expect(back.counts.items).toBe(3);
    expect((await t.env.api.get(`/api/items/${id}`, { cookie: t.cookie })).statusCode).toBe(200);
    expect(
      t.rows<{ missing_since: number | null }>(
        "SELECT missing_since FROM files WHERE key = 't3/Loose Book.mp3'",
      )[0]?.missing_since,
    ).toBeNull();

    await del("t3/Loose Book.mp3");
    await t.scan();
    t.env.clock.t += 71 * HOUR;
    expect((await t.scan()).counts.purged).toBe(0);
    t.env.clock.t += 2 * HOUR;
    const purged = await t.scan();
    expect(purged.counts).toMatchObject({ purged: 1, items: 2 });
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM items WHERE id = ?", id)[0]?.n).toBe(0);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM item_search WHERE item_id = ?", id)[0]?.n,
    ).toBe(0);
    // Progress has no foreign key to items: it survives the purge.
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM progress WHERE target_id = ?", id)[0]?.n,
    ).toBe(1);
  });

  it("refuses a mass-missing scan unless forced", async () => {
    const t = await scanEnv("t4/");
    const files = fx.distinct(25);
    await Promise.all(files.map((b, i) => put(`t4/Book ${i}.mp3`, b)));
    const first = await t.scan();
    expect(first.counts).toMatchObject({ new: 25, items: 25 });
    await Promise.all(files.map((_, i) => del(`t4/Book ${i}.mp3`)));
    const refused = await t.scan();
    expect(refused.status).toBe("failed");
    expect(refused.error).toBe("refusing to mark 25 of 25 files missing");
    // The database was not touched.
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM files WHERE missing_since IS NOT NULL")[0]?.n,
    ).toBe(0);
    expect((await t.list()).total).toBe(25);
    const forced = await t.scan({ force: true });
    expect(forced.status).toBe("ok");
    expect(forced.counts).toMatchObject({ missing: 25, items: 0 });
    expect((await t.list()).total).toBe(0);
    // Only a library admin or server admin may force: a listener cannot scan at all.
    expect(
      (
        await t.env.api.post(
          `/api/libraries/${t.w.lib.id}/scan`,
          { force: true },
          { cookie: t.listener },
        )
      ).statusCode,
    ).toBe(403);
  });
});

describe("re-linking renamed or moved books", () => {
  it("keeps the item id, progress, bookmarks, history and file ids when a folder is renamed", async () => {
    const t = await scanEnv("t5/");
    const k = await uploadStandard("t5/");
    await t.scan();
    const tcm = (await t.list()).items.find((i) => i.title === "The Colour of Magic");
    const id = tcm?.id as string;
    await t.env.api.put(
      `/api/progress/books/${id}`,
      {
        positionMs: 3000,
        durationMs: 6000,
        isFinished: false,
        clientUpdatedAt: t.env.clock.t - 10,
        deviceId: "d",
        listenedMs: 3000,
      },
      { cookie: t.cookie },
    );
    await t.env.api.put(
      "/api/bookmarks/bm1",
      { itemId: id, positionMs: 1000, note: "keep me", clientUpdatedAt: t.env.clock.t - 10 },
      { cookie: t.cookie },
    );
    const fileIds = t.rows<{ id: string; key: string }>(
      "SELECT f.id, f.key FROM files f JOIN book_files bf ON bf.file_id = f.id WHERE bf.item_id = ? ORDER BY bf.idx",
      id,
    );
    const addedAt = t.rows<{ added_at: number }>("SELECT added_at FROM items WHERE id = ?", id)[0]
      ?.added_at;

    const newDir = "t5/Terry Pratchett/Discworld/The Colour of Magic (Renamed)/";
    for (const key of k.parts) await move(key, `${newDir}${key.slice(key.lastIndexOf("/") + 1)}`);
    t.env.clock.t += 1000;
    const probesBefore = t.probeKeys.length;
    const run = await t.scan();
    expect(run.status).toBe("ok");
    expect(run.counts).toMatchObject({ relinked: 1, new: 0, missing: 0, items: 3 });
    expect(run.warnings.filter((w) => w.includes("relink"))).toEqual([]);
    expect(t.probeKeys.length - probesBefore).toBe(3); // rebuilt from the new folder names and tags

    const now = t.rows<{ id: string; source_key: string; title: string; added_at: number }>(
      "SELECT id, source_key, title, added_at FROM items WHERE id = ?",
      id,
    )[0];
    expect(now).toMatchObject({
      id,
      source_key: newDir,
      title: "The Colour of Magic (Renamed)",
      added_at: addedAt,
    });
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM items")[0]?.n).toBe(3);
    const fileIdsAfter = t.rows<{ id: string; key: string }>(
      "SELECT f.id, f.key FROM files f JOIN book_files bf ON bf.file_id = f.id WHERE bf.item_id = ? ORDER BY bf.idx",
      id,
    );
    expect(fileIdsAfter.map((f) => f.id)).toEqual(fileIds.map((f) => f.id));
    expect(fileIdsAfter.every((f) => f.key.startsWith(newDir))).toBe(true);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM progress WHERE target_id = ?", id)[0]?.n,
    ).toBe(1);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM play_history WHERE target_id = ?", id)[0]?.n,
    ).toBe(1);
    const detail = ItemDetail.parse(
      (await t.env.api.get(`/api/items/${id}`, { cookie: t.cookie })).json(),
    );
    expect(detail.bookmarks.map((b) => b.note)).toEqual(["keep me"]);
    expect(detail.progress?.positionMs).toBe(3000);
    expect((await t.list()).total).toBe(3);
    // A downloaded copy keyed by file id stays valid: the download path of the first file works.
    expect(
      (
        await t.env.api.get(detail.files[0]?.downloadPath ?? "", {
          cookie: t.cookie,
          headers: { range: "bytes=0-9" },
        })
      ).statusCode,
    ).toBe(206);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM scan_runs WHERE relinked = 1")[0]?.n).toBe(
      1,
    );
    expect(await t.env.metrics.registry.metrics()).toContain("sb_scan_relinked_total 1");
  });

  it("does not re-link an ambiguous match: it logs a warning and creates new items", async () => {
    const t = await scanEnv("t6/");
    await put("t6/Loose Book.mp3", fx.loose);
    await put("t6/Other.mp3", fx.distinct(1)[0] as Buffer);
    await t.scan();
    const old = t.rows<{ id: string }>("SELECT id FROM items WHERE title = 'Loose Book'")[0]?.id;
    await move("t6/Loose Book.mp3", "t6/Dup A/loose.mp3");
    await put("t6/Dup B/loose.mp3", fx.loose);
    const run = await t.scan();
    expect(run.status).toBe("ok");
    expect(run.counts.relinked).toBe(0);
    expect(run.warnings.some((w) => w.startsWith("relink ambiguous:"))).toBe(true);
    const titles = (await t.list("?sort=title&order=asc")).items.map((i) => i.title);
    expect(titles).toContain("Distinct 0");
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM items WHERE source_key LIKE 't6/Dup %'")[0]?.n,
    ).toBe(2);
    // The old item stays hidden (and is purged later), never silently adopted.
    expect(
      t
        .rows<{ id: string }>("SELECT id FROM items WHERE source_key LIKE 't6/Dup %'")
        .map((r) => r.id),
    ).not.toContain(old);
    expect((await t.env.api.get(`/api/items/${old}`, { cookie: t.cookie })).statusCode).toBe(404);
  });

  it("does not re-link after the purge window", async () => {
    const t = await scanEnv("t7/");
    await put("t7/Austen/Pride/book.m4b", fx.m4b);
    await put("t7/Keep.mp3", fx.loose); // keeps the library from looking wiped out (mass-missing guard)
    await t.scan();
    const old = t.rows<{ id: string }>(
      "SELECT id FROM items WHERE source_key = 't7/Austen/Pride/'",
    )[0]?.id;
    await del("t7/Austen/Pride/book.m4b");
    await t.scan();
    t.env.clock.t += 73 * HOUR;
    await t.scan(); // purges the old item
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM items")[0]?.n).toBe(1);
    await put("t7/Austen/Pride Renamed/book.m4b", fx.m4b);
    const run = await t.scan();
    expect(run.counts).toMatchObject({ relinked: 0, new: 1, items: 2 });
    expect(t.rows<{ id: string }>("SELECT id FROM items").map((r) => r.id)).not.toContain(old);
  });

  it("is not blocked by the mass-missing guard when everything was renamed", async () => {
    const t = await scanEnv("t8/");
    const files = fx.distinct(25);
    await Promise.all(files.map((b, i) => put(`t8/Old/${i}/book.mp3`, b)));
    expect((await t.scan()).counts.items).toBe(25);
    const ids = t.rows<{ id: string }>("SELECT id FROM items ORDER BY id").map((r) => r.id);
    for (let i = 0; i < 25; i++) await move(`t8/Old/${i}/book.mp3`, `t8/New/${i}/book.mp3`);
    const run = await t.scan();
    expect(run.status).toBe("ok");
    expect(run.counts).toMatchObject({ relinked: 25, missing: 0, items: 25 });
    expect(t.rows<{ id: string }>("SELECT id FROM items ORDER BY id").map((r) => r.id)).toEqual(
      ids,
    );
  });
});

describe("failures", () => {
  it("leaves the database untouched when the listing fails midway", async () => {
    const t = await scanEnv("t9/");
    await uploadStandard("t9/");
    await t.scan();
    const snapshot = () =>
      JSON.stringify([
        t.rows("SELECT * FROM files ORDER BY id"),
        t.rows("SELECT * FROM items ORDER BY id"),
      ]);
    const before = snapshot();
    const real = storeFor((container as StartedMinioContainer).getConnectionUrl());
    const broken = new LibraryScanner({
      db: t.env.opened.db,
      store: {
        presignGet: real.presignGet.bind(real),
        getBytes: real.getBytes.bind(real),
        async *list(prefix: string) {
          let n = 0;
          for await (const o of real.list(prefix)) {
            yield o;
            if (++n === 3)
              throw new Error(
                "connection reset https://x/y?X-Amz-Signature=abcdef0123456789abcdef",
              );
          }
        },
      },
      settings: {
        probeConcurrency: 1,
        probeTimeoutMs: 10_000,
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
    const lib = t.env.svc.libraries.get(t.w.lib.id);
    const res = await broken.scan(lib as never, { runId: "x", full: false, force: true });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("listing failed");
      expect(res.error).not.toContain("X-Amz-Signature");
    }
    expect(snapshot()).toBe(before);
  });

  it("regenerates a deleted art file on the next, otherwise unchanged, scan", async () => {
    const t = await scanEnv("t10/");
    await uploadStandard("t10/");
    await t.scan();
    const art = t.rows<{ hash: string }>("SELECT hash FROM art").map((r) => r.hash);
    expect(art).toHaveLength(2);
    for (const h of art)
      rmSync(join(t.env.artDir, h.slice(0, 2)), { recursive: true, force: true });
    expect(art.every((h) => !existsSync(artPath(t.env.artDir, h, "full")))).toBe(true);
    const run = await t.scan();
    expect(run.status).toBe("ok");
    expect((run.counts.new ?? 0) + (run.counts.changed ?? 0)).toBe(0);
    for (const h of art) {
      expect(existsSync(artPath(t.env.artDir, h, "full"))).toBe(true);
      expect(existsSync(artPath(t.env.artDir, h, "thumb"))).toBe(true);
    }
    expect(readdirSync(join(t.env.artDir, ".tmp"))).toEqual([]);
  });

  it("a transient probe failure keeps previously good books visible; a mass failure is refused unless forced", async () => {
    const t = await scanEnv("t14/");
    const books = fx.distinct(6);
    await Promise.all(books.map((b, i) => put(`t14/Book ${i}.mp3`, b)));
    expect((await t.scan()).status).toBe("ok");
    const visible = (await t.list()).total;
    expect(visible).toBe(6);
    const okFiles = () =>
      t.rows<{ n: number }>("SELECT count(*) n FROM files WHERE probe_status = 'ok'")[0]?.n;
    expect(okFiles()).toBe(6);

    // One flaky probe among six on a full scan: the file keeps its good probe and data.
    const before = t.rows<{ duration_ms: number; probed_at: number }>(
      "SELECT duration_ms, probed_at FROM files WHERE key = 't14/Book 2.mp3'",
    )[0];
    t.chaos.failProbe = (k) => k.endsWith("Book 2.mp3");
    t.env.clock.t += HOUR;
    const one = await t.scan({ full: true });
    expect(one.status).toBe("ok");
    expect(one.counts.probeFailed).toBe(1);
    const row = t.rows<{
      probe_status: string;
      probe_error: string | null;
      duration_ms: number;
      probed_at: number;
      probe_attempted_at: number;
    }>("SELECT * FROM files WHERE key = 't14/Book 2.mp3'")[0];
    expect(row).toMatchObject({
      probe_status: "ok",
      probe_error: "simulated ffprobe timeout",
      duration_ms: before?.duration_ms,
      probed_at: before?.probed_at,
      probe_attempted_at: t.env.clock.t,
    });
    expect((await t.list()).total).toBe(visible);

    // Every probe fails (>= 5 probes): the write phase is refused, the run says so.
    t.chaos.failProbe = () => true;
    t.env.clock.t += HOUR;
    const all = await t.scan({ full: true });
    expect(all.status).toBe("failed");
    expect(all.error).toBe("refusing to write: 6 of 6 probes failed");
    expect((await t.list()).total).toBe(visible);
    expect(okFiles()).toBe(6);

    // Forced: the failures are recorded, but nothing is hidden (same bytes, previously good).
    t.env.clock.t += HOUR;
    expect((await t.scan({ full: true, force: true })).status).toBe("ok");
    expect(okFiles()).toBe(6);
    expect((await t.list()).total).toBe(visible);

    // Below the minimum number of probes the guard does not apply.
    t.chaos.failProbe = () => true;
    await put("t14/Book 0.mp3", fx.changedPart); // new bytes: not "unchanged"
    t.env.clock.t += HOUR;
    const few = await t.scan();
    expect(few.status).toBe("ok");
    expect(few.counts.probed).toBeLessThan(5);
    expect(
      t.rows<{ probe_status: string }>(
        "SELECT probe_status FROM files WHERE key = 't14/Book 0.mp3'",
      )[0]?.probe_status,
    ).toBe("failed");
  }, 240_000);
});

describe("probing reads little", () => {
  it("transfers far less than the file (range reads, not a download)", async () => {
    const big = fx.big();
    expect(big.length).toBeGreaterThan(15 * 1024 * 1024);
    await put("t11/Big/Book/huge.m4b", big);
    const url = new URL((container as StartedMinioContainer).getConnectionUrl());
    // Counting every byte MinIO pushes is timing dependent: after ffprobe closes an open-ended
    // range request, whatever was already in flight (socket buffers) still counts, and under load
    // that varied by megabytes. So the proxy caps what it will relay per connection (CAP). A probe
    // that really read the file would hit the cap and fail to finish, so a green run proves the
    // probe needs only a sliver, and total traffic is bounded by CAP x connections, not by timing.
    const CAP = 1024 * 1024;
    const rangeless: string[] = [];
    let connections = 0;
    let bytes = 0;
    const proxy: Server = createServer((client) => {
      connections++;
      let relayed = 0;
      client.on("data", (d: Buffer) => {
        for (const line of d.toString("latin1").split("\r\n")) {
          if (/^GET /.test(line) && !line.includes("list-type="))
            rangeless.push(line.replace(/\?.*/, ""));
          else if (/^range: bytes=/i.test(line)) rangeless.pop();
        }
      });
      const up = connect(Number(url.port), url.hostname);
      up.on("data", (d: Buffer) => {
        const room = CAP - relayed;
        if (room <= 0) return;
        const chunk = d.length > room ? d.subarray(0, room) : d;
        relayed += chunk.length;
        bytes += chunk.length;
        client.write(chunk);
        if (relayed >= CAP)
          setTimeout(() => {
            client.destroy();
            up.destroy();
          }, 0);
      });
      client.on("error", () => up.destroy());
      up.on("error", () => client.destroy());
      client.on("close", () => up.destroy());
      client.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const port = (proxy.address() as { port: number }).port;
      const t = await scanEnv("t11/", { endpoint: `http://127.0.0.1:${port}` });
      const run = await t.scan();
      expect(run.status).toBe("ok");
      expect(run.counts).toMatchObject({ new: 1, probed: 1, probeFailed: 0, items: 1 });
      const item = (await t.list()).items[0];
      expect(item?.durationMs).toBeGreaterThan(1_400_000);
      // The probe saw the whole book but moved only a sliver of it.
      // Every object read was a range request (nothing asked for the whole object)...
      expect(rangeless).toEqual([]);
      // ...and it moved only a sliver of the book, bounded by the cap rather than by timing.
      expect(connections * CAP).toBeLessThan(big.length / 2);
      expect(bytes).toBeLessThan(big.length / 4);
      expect(bytes).toBeGreaterThan(0);
    } finally {
      proxy.close();
    }
  }, 240_000);
});

describe("download proxy against the real bucket", () => {
  it("serves exact bytes, ranges and honours If-Range", async () => {
    const t = await scanEnv("t12/");
    await uploadStandard("t12/");
    await t.scan();
    const item = (await t.list()).items.find((i) => i.title === "Pride and Prejudice");
    const detail = ItemDetail.parse(
      (await t.env.api.get(`/api/items/${item?.id}`, { cookie: t.cookie })).json(),
    );
    const path = detail.files[0]?.downloadPath ?? "";
    const full = await t.env.api.get(path, { cookie: t.cookie });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(fx.m4b)).toBe(true);
    const part = await t.env.api.get(path, {
      cookie: t.cookie,
      headers: { range: "bytes=100-299" },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 100-299/${fx.m4b.length}`);
    expect(part.rawPayload.equals(fx.m4b.subarray(100, 300))).toBe(true);
    const tail = await t.env.api.get(path, { cookie: t.cookie, headers: { range: "bytes=-50" } });
    expect(tail.rawPayload.equals(fx.m4b.subarray(fx.m4b.length - 50))).toBe(true);
    expect(
      (
        await t.env.api.get(path, {
          cookie: t.cookie,
          headers: { range: `bytes=${fx.m4b.length}-` },
        })
      ).statusCode,
    ).toBe(416);
    const etag = full.headers.etag as string;
    expect(
      (
        await t.env.api.get(path, {
          cookie: t.cookie,
          headers: { range: "bytes=0-9", "if-range": etag },
        })
      ).statusCode,
    ).toBe(206);
    expect(
      (
        await t.env.api.get(path, {
          cookie: t.cookie,
          headers: { range: "bytes=0-9", "if-range": '"nope"' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await t.env.api.get(path, { cookie: t.outsider })).statusCode).toBe(404);
  });

  it("streams a 200 MB object with bounded memory", async () => {
    const t = await scanEnv("t13/");
    const size = 200 * 1024 * 1024;
    const chunk = Buffer.alloc(1024 * 1024);
    let n = 0;
    const body = new Readable({
      read() {
        this.push(n++ < 200 ? chunk : null);
      },
    });
    await new Upload({
      client: admin,
      params: { Bucket: "media", Key: "t13/Huge/Sparse/zeros.mp3", Body: body },
      partSize: 16 * 1024 * 1024,
    }).done();
    const head = await admin.send(
      new HeadObjectCommand({ Bucket: "media", Key: "t13/Huge/Sparse/zeros.mp3" }),
    );
    expect(head.ContentLength).toBe(size);
    const seeded = seedBook(t.env, {
      libraryId: t.w.lib.id,
      sourceKey: "t13/Huge/Sparse/",
      title: "Sparse",
      files: [
        { key: "t13/Huge/Sparse/zeros.mp3", size, etag: (head.ETag ?? "").replace(/"/g, "") },
      ],
    });
    await t.env.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (t.env.app.server.address() as { port: number }).port;
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 20);
    let received = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: `/api/items/${seeded.itemId}/files/${seeded.fileIds[0]}/download`,
            headers: { cookie: t.cookie },
          },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.on("data", (d: Buffer) => {
              received += d.length;
            });
            res.on("end", resolve);
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end();
      });
    } finally {
      clearInterval(timer);
    }
    expect(received).toBe(size);
    // A buffering implementation would add at least the 200 MB object to the resident set.
    expect(peak - baseline).toBeLessThan(120 * 1024 * 1024);
  }, 240_000);
});

describe("backup, restore and rescan", () => {
  it("keeps progress and bookmarks and matches existing items by (library, source_key)", async () => {
    const t = await scanEnv("t14/");
    await uploadStandard("t14/");
    await t.scan();
    const item = (await t.list()).items.find((i) => i.title === "Pride and Prejudice");
    await t.env.api.put(
      `/api/progress/books/${item?.id}`,
      {
        positionMs: 2500,
        durationMs: 6000,
        isFinished: false,
        clientUpdatedAt: t.env.clock.t - 10,
        deviceId: "d",
      },
      { cookie: t.cookie },
    );
    await t.env.api.put(
      "/api/bookmarks/b1",
      { itemId: item?.id, positionMs: 100, note: "n", clientUpdatedAt: t.env.clock.t - 10 },
      { cookie: t.cookie },
    );
    const ids = t.rows<{ id: string }>("SELECT id FROM items ORDER BY id").map((r) => r.id);

    const dir = mkdtempSync(join(tmpdir(), "sb-restore-"));
    dirs.push(dir);
    const store = new LocalBackupStore(join(dir, "backups"));
    const metrics = createMetrics({ version: "test", dbPath: join(dir, "x.db") });
    const service = new BackupService({
      sqlite: sqliteOf(t.env),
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
    expect(
      (restored.sqlite.prepare("SELECT count(*) n FROM progress").get() as { n: number }).n,
    ).toBe(1);
    expect(
      (restored.sqlite.prepare("SELECT count(*) n FROM bookmarks").get() as { n: number }).n,
    ).toBe(1);
    const lib = restored.sqlite.prepare("SELECT * FROM libraries").get() as {
      id: string;
      name: string;
      kind: "book";
      prefix: string;
      created_at: number;
      updated_at: number;
    };
    const freshArt = mkdtempSync(join(tmpdir(), "sb-art2-"));
    dirs.push(freshArt);
    const store2 = storeFor((container as StartedMinioContainer).getConnectionUrl());
    const scanner = new LibraryScanner({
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
    const res = await scanner.scan(
      {
        id: lib.id,
        name: lib.name,
        kind: lib.kind,
        prefix: lib.prefix,
        createdAt: lib.created_at,
        updatedAt: lib.updated_at,
      },
      { runId: "r", full: false, force: false },
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.counts).toMatchObject({ new: 0, changed: 0 });
    expect(
      (restored.sqlite.prepare("SELECT id FROM items ORDER BY id").all() as { id: string }[]).map(
        (r) => r.id,
      ),
    ).toEqual(ids);
    const hashes = (
      restored.sqlite.prepare("SELECT hash FROM art").all() as { hash: string }[]
    ).map((r) => r.hash);
    expect(hashes.some((h) => existsSync(artPath(freshArt, h, "full")))).toBe(true);
    restored.close();
  });
});

describe("startup", () => {
  it("scans every book library on start and marks stale running rows interrupted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-start-"));
    dirs.push(dir);
    await put("t16/Austen/Pride/book.m4b", fx.m4b);
    const pre = openDatabase(join(dir, "soundbucket.db"));
    migrate(pre.db);
    const svc = createAuthServices({
      db: pre.db,
      config: {
        secretKey: "insecure-test-key-do-not-use-in-prod-0123456789",
        auth: {
          requireTotp: "none",
          sessionIdleDays: 30,
          sessionMaxDays: 90,
          inviteDefaultHours: 72,
          cookieSecure: false,
          auditRetentionDays: 180,
        },
      },
    });
    const library = svc.libraries.create({ name: "Audiobooks", kind: "book", prefix: "t16/" });
    pre.sqlite
      .prepare(
        "INSERT INTO scan_runs (id, library_id, trigger, full, status, started_at) VALUES ('stale', ?, 'manual', 0, 'running', 1)",
      )
      .run(library.id);
    pre.close();

    const app = await startApp({
      logger: createSilentLogger(),
      catchUpDelayMs: 3_600_000,
      env: {
        SB_DATA_DIR: dir,
        SB_HOST: "127.0.0.1",
        SB_PORT: String(await freePort()),
        SB_S3_ENDPOINT: (container as StartedMinioContainer).getConnectionUrl(),
        SB_S3_BUCKET: "media",
        SB_S3_ACCESS_KEY_ID: (container as StartedMinioContainer).getUsername(),
        SB_S3_SECRET_ACCESS_KEY: (container as StartedMinioContainer).getPassword(),
        SB_S3_FORCE_PATH_STYLE: "true",
        SB_S3_READ_ONLY: "true",
        SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
        SB_PUBLIC_URL: "https://sb.example.test",
        SB_BACKUP_TARGET: "local",
      },
    });
    try {
      await app.scans.idle();
      const runs = app.scans.list(library.id, 10);
      expect(runs.find((r) => r.id === "stale")?.status).toBe("interrupted");
      const startup = runs.find((r) => r.trigger === "startup");
      expect(startup).toMatchObject({ status: "ok", counts: { new: 1, items: 1 } });
    } finally {
      await app.stop();
    }
  });
});

describe("import-abs end to end", () => {
  it("dry-runs without writing, applies, is idempotent, and never touches the ABS file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-cli-"));
    dirs.push(dir);
    const prefix = "t15/";
    await uploadStandard(prefix);
    const opened = openDatabase(join(dir, "soundbucket.db"));
    migrate(opened.db);
    const svc = createAuthServices({
      db: opened.db,
      config: {
        secretKey: "insecure-test-key-do-not-use-in-prod-0123456789",
        auth: {
          requireTotp: "none",
          sessionIdleDays: 30,
          sessionMaxDays: 90,
          inviteDefaultHours: 72,
          cookieSecure: false,
          auditRetentionDays: 180,
        },
      },
    });
    const library = svc.libraries.create({ name: "Audiobooks", kind: "book", prefix });
    svc.users.create({ username: "alice_sb", passwordHash: "x", isAdmin: false });
    const store = storeFor((container as StartedMinioContainer).getConnectionUrl());
    const artDir = join(dir, "art");
    const scanner = new LibraryScanner({
      db: opened.db,
      store,
      settings: {
        probeConcurrency: 3,
        probeTimeoutMs: 60_000,
        missingGraceMs: 72 * HOUR,
        ffprobePath: "ffprobe",
        ffmpegPath: "ffmpeg",
        artDir,
        version: "test",
      },
      logger: createSilentLogger(),
      metrics: createMetrics({ version: "test", dbPath: join(dir, "m.db") }),
      now: Date.now,
    });
    const scanRes = await scanner.scan(library, { runId: "r", full: false, force: false });
    expect(scanRes.ok).toBe(true);
    opened.close();

    const absPath = join(dir, "abs.sqlite");
    const abs = createAbsDb(absPath, { bookmarks: "json" }, [
      {
        id: "pnp",
        title: "Pride and Prejudice",
        relPath: "Jane Austen/Pride and Prejudice {Rosamund Pike}",
      },
      {
        id: "tcm",
        title: "The Colour of Magic",
        relPath: "elsewhere/x",
        author: "Terry Pratchett",
      },
      { id: "loose", title: "Loose Book", relPath: "Loose Book.mp3", isFile: true },
    ]);
    abs.progress("u1", "pnp", { duration: 6, currentTime: 3, updatedAt: 1_700_000_000_000 });
    abs.progress("u1", "tcm", {
      duration: 6,
      currentTime: 1,
      updatedAt: "2023-11-14 22:13:20.000 +00:00",
    });
    abs.progress("u1", "loose", {
      duration: 1,
      currentTime: 1,
      isFinished: true,
      finishedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    abs.bookmark("u1", "pnp", 2, "Nice", 1_700_000_000_000);
    abs.close();
    const sum = checksum(absPath);

    const cli = async (args: string[]) => {
      const out: string[] = [];
      const code = await runCli(args, {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        env: {
          SB_DATA_DIR: dir,
          SB_S3_ENDPOINT: "http://127.0.0.1:9",
          SB_S3_BUCKET: "media",
          SB_S3_ACCESS_KEY_ID: "x",
          SB_S3_SECRET_ACCESS_KEY: "y",
          SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
          SB_PUBLIC_URL: "https://sb.example.test",
          SB_BACKUP_TARGET: "local",
        },
      });
      return { code, out: out.join("\n") };
    };
    const counts = () => {
      const d = openDatabase(join(dir, "soundbucket.db"));
      try {
        return ["progress", "bookmarks", "play_history"].map(
          (t) => (d.sqlite.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n,
        );
      } finally {
        d.close();
      }
    };
    const args = [
      "import-abs",
      "--db",
      absPath,
      "--library",
      "Audiobooks",
      "--user-map",
      "alice=alice_sb",
    ];
    const dry = await cli(args);
    expect(dry.code).toBe(0);
    expect(counts()).toEqual([0, 0, 0]);
    const applied = await cli([...args, "--apply"]);
    expect(applied.code, applied.out).toBe(0);
    expect(counts()).toEqual([3, 1, 0]);
    expect((await cli([...args, "--apply"])).code).toBe(0);
    expect(counts()).toEqual([3, 1, 0]);
    expect(checksum(absPath)).toBe(sum);
    expect(
      loadConfig({
        SB_S3_ENDPOINT: "http://x",
        SB_S3_BUCKET: "b",
        SB_S3_ACCESS_KEY_ID: "a",
        SB_S3_SECRET_ACCESS_KEY: "s",
        SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
        SB_PUBLIC_URL: "https://sb.example.test",
      }).scan.cron,
    ).toBe("0 */6 * * *");
  });
});
