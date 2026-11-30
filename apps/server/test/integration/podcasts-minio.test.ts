import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { EpisodesResponse, PodcastDetail } from "@soundbucket/api";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createS3Client, ObjectStore } from "../../src/storage/s3.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
let container: StartedMinioContainer;
let admin: S3Client;
let fx: PodcastFixtures;
let pub: Publisher;
let longMp3: Buffer;
const dirs: string[] = [];
const envs: PodcastEnv[] = [];
let seq = 0;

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
  const d = mkdtempSync(join(tmpdir(), "sb-pminio-"));
  dirs.push(d);
  fx = makePodcastFixtures(d);
  // ~6.6 MB of mp3: larger than one multipart part, so the upload is a real multipart upload
  const out = join(d, "long.mp3");
  const r = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-nostdin",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=22050:cl=mono",
      "-t",
      "1700",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "32k",
      out,
    ],
    { timeout: 120_000 },
  );
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  longMp3 = readFileSync(out);
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b).file("/long.mp3", longMp3);
  pub.file("/v.mp4", fx.mp4Aac, { type: "video/mp4" });
}, 300_000);

afterAll(async () => {
  await pub?.close();
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});

/** A real ObjectStore over MinIO, recording the command of every request it makes. */
function realStore(o: { readOnly: boolean }) {
  const commands: string[] = [];
  const client = createS3Client(
    {
      endpoint: container.getConnectionUrl(),
      region: "us-east-1",
      bucket: "media",
      accessKeyId: container.getUsername(),
      secretAccessKey: container.getPassword(),
      forcePathStyle: true,
      readOnly: o.readOnly,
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
  return { store: new ObjectStore(client, "media", o.readOnly), commands };
}

const mk = (store: unknown, o: Parameters<typeof makePodcastEnv>[0] = {}) => {
  const e = makePodcastEnv({
    store,
    settings: { SB_S3_READ_ONLY: o.readOnly ? "true" : "false", ...o.settings },
    ...o,
  });
  envs.push(e);
  return e;
};
type World = Awaited<ReturnType<PodcastEnv["world"]>>;
type Item = Parameters<typeof feedXml>[0]["items"][number];
const item = (e: PodcastEnv, n: number, url: string, o: Partial<Item> = {}): Item => ({
  guid: `g${n}`,
  title: `Ep ${n}`,
  pubDate: e.clock.t - n * DAY,
  url,
  duration: "0:03",
  ...o,
});
async function show(
  e: PodcastEnv,
  w: World,
  items: Item[],
  extra: object = {},
  title = "Minio Show",
) {
  const path = `/feed-${++seq}.xml`;
  pub.feed(path, () => feedXml({ title, items }));
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url(path), ...extra },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const eps = EpisodesResponse.parse(
    (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.libAdmin })).json(),
  ).episodes;
  return { d, eps, byTitle: (t: string) => eps.find((x) => x.title === t) as (typeof eps)[number] };
}
const listKeys = async (prefix = "") => {
  const r = await admin.send(new ListObjectsV2Command({ Bucket: "media", Prefix: prefix }));
  return (r.Contents ?? []).map((c) => c.Key as string).sort();
};
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;

describe("preserve against MinIO", () => {
  it("uploads (multipart for big files) under the prefix, streams a presigned URL and serves downloads through serveDownload", async () => {
    const { store, commands } = realStore({ readOnly: false });
    const e = mk(store);
    const w = await e.world();
    const s = await show(
      e,
      w,
      [item(e, 1, pub.url("/a.mp3")), item(e, 2, pub.url("/long.mp3"), { title: "Long one" })],
      { storageMode: "preserve", backfill: 2 },
    );
    await e.pods.preserve.runWorker();
    const rows = e.opened.sqlite
      .prepare("SELECT key, etag, size, mime, duration_ms FROM files ORDER BY size")
      .all() as { key: string; etag: string; size: number; mime: string; duration_ms: number }[];
    expect(rows).toHaveLength(2);
    const keys = await listKeys("podcasts/");
    expect(keys).toEqual(rows.map((r) => r.key).sort());
    expect(
      keys.every((k) =>
        /^podcasts\/Minio Show \[[0-9a-f]{8}\]\/\d{4}-\d{2}-\d{2} .+ \[[0-9a-f]{8}\]\.mp3$/.test(k),
      ),
    ).toBe(true);
    expect(commands).toContain("PutObjectCommand"); // the small one
    expect(commands).toContain("CreateMultipartUploadCommand"); // the 6.6 MB one
    expect(commands).toContain("CompleteMultipartUploadCommand");
    const long = rows.find((r) => r.size > 5 * 1024 * 1024);
    expect(long).toBeDefined();
    expect(long?.size).toBe(longMp3.length);
    expect(long?.duration_ms).toBeGreaterThan(1_600_000);
    expect(long?.mime).toBe("audio/mpeg");
    // the recorded ETag is what the bucket says
    const head = await store.head(rows[0]?.key as string);
    expect(rows[0]?.etag).toBe(head?.etag?.replace(/"/g, ""));

    const small = s.byTitle("Ep 1");
    const c = w.cookies.listener;
    const stream = (await e.api.get(`/api/episodes/${small.id}/stream`, { cookie: c })).json();
    expect(stream.source).toBe("presigned");
    expect(stream.mime).toBe("audio/mpeg");
    const direct = await fetch(stream.url); // a real GET against MinIO with the presigned URL
    expect(direct.status).toBe(200);
    expect(Buffer.from(await direct.arrayBuffer()).equals(fx.mp3)).toBe(true);
    // download proxy: full, 206, 416, If-Range
    const dl = `/api/episodes/${small.id}/fetch?dl=1`;
    const full = await e.api.get(dl, { cookie: c });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(fx.mp3)).toBe(true);
    const etag = String(full.headers.etag);
    const part = await e.api.get(dl, {
      cookie: c,
      headers: { range: "bytes=3-20", "if-range": etag },
    });
    expect([part.statusCode, part.headers["content-range"]]).toEqual([
      206,
      `bytes 3-20/${fx.mp3.length}`,
    ]);
    expect(part.rawPayload.equals(fx.mp3.subarray(3, 21))).toBe(true);
    expect(
      (await e.api.get(dl, { cookie: c, headers: { range: `bytes=${fx.mp3.length + 10}-` } }))
        .statusCode,
    ).toBe(416);
    expect(
      (await e.api.get(dl, { cookie: c, headers: { range: "bytes=3-20", "if-range": '"x"' } }))
        .statusCode,
    ).toBe(200);
    // the object changes in the bucket behind our back: 409 stale_item
    await admin.send(
      new PutObjectCommand({
        Bucket: "media",
        Key: rows[0]?.key as string,
        Body: Buffer.from("replaced"),
      }),
    );
    const stale = await e.api.get(dl, { cookie: c });
    expect([stale.statusCode, stale.json().error.code]).toEqual([409, "stale_item"]);
    expect(commands.filter((x) => x === "DeleteObjectCommand")).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_s3_requests_total|sb_podcast_preserve_total\{outcome="ok"\} 2/,
    );
  });

  it("retention deletes exactly the recorded key after the grace, never a neighbour or anything from a listing", async () => {
    const { store, commands } = realStore({ readOnly: false });
    const e = mk(store);
    const w = await e.world();
    const s = await show(
      e,
      w,
      [item(e, 1, pub.url("/a.mp3")), item(e, 2, pub.url("/b.mp3")), item(e, 3, pub.url("/a.mp3"))],
      { storageMode: "preserve", retention: { kind: "last_n", value: 1 }, backfill: 3 },
    );
    e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ? WHERE file_id IS NULL",
      )
      .run(e.clock.t);
    await e.pods.preserve.runWorker();
    const keys = (e.opened.sqlite.prepare("SELECT key FROM files").all() as { key: string }[]).map(
      (r) => r.key,
    );
    expect(keys).toHaveLength(3);
    const dir = keys[0]?.replace(/\/[^/]*$/, "") as string;
    for (const k of [`${dir}/neighbour.txt`, "podcasts/hand-put.mp3", "books/unrelated.mp3"]) {
      await admin.send(new PutObjectCommand({ Bucket: "media", Key: k, Body: "foreign" }));
    }
    const before = await listKeys();
    expect(e.pods.preserve.evaluateFeed(s.d.id)).toEqual([]);
    expect((await e.pods.preserve.sweep()).deleted).toBe(0); // grace
    e.clock.t += 25 * HOUR;
    expect((await e.pods.preserve.sweep()).deleted).toBe(2);
    const after = await listKeys();
    const gone = before.filter((k) => !after.includes(k));
    expect(gone).toHaveLength(2);
    expect(gone.every((k) => keys.includes(k))).toBe(true);
    expect(after).toEqual(
      expect.arrayContaining([
        `${dir}/neighbour.txt`,
        "podcasts/hand-put.mp3",
        "books/unrelated.mp3",
      ]),
    );
    expect(commands.filter((x) => x === "DeleteObjectCommand")).toHaveLength(2);
    // the survivor still streams; the others fall back to the publisher
    const ok = (
      await e.api.get(`/api/episodes/${s.byTitle("Ep 1").id}/stream`, {
        cookie: w.cookies.listener,
      })
    ).json();
    expect(ok.source).toBe("presigned");
    const dropped = (
      await e.api.get(`/api/episodes/${s.byTitle("Ep 3").id}/stream`, {
        cookie: w.cookies.listener,
      })
    ).json();
    expect(dropped.source).toBe("proxy");
    const getBody = await admin.send(
      new GetObjectCommand({ Bucket: "media", Key: `${dir}/neighbour.txt` }),
    );
    expect(await getBody.Body?.transformToString()).toBe("foreign");
  });
});

describe("read-only key against MinIO", () => {
  it("add, poll, stream, proxy, cover and extraction issue no bucket command; preserve is refused and the worker issues no write", async () => {
    const { store, commands } = realStore({ readOnly: true });
    const bucketBefore = await listKeys();
    const e = mk(store, { readOnly: true });
    const w = await e.world();
    pub.file("/cover.jpg", fx.jpg, { type: "image/jpeg" });
    const path = `/feed-${++seq}.xml`;
    pub.feed(path, () =>
      feedXml({
        title: "RO",
        cover: pub.url("/cover.jpg"),
        items: [
          item(e, 1, pub.url("/a.mp3")),
          item(e, 2, pub.url("/v.mp4"), { type: "video/mp4" }),
        ],
      }),
    );
    const add = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url(path) },
      { cookie: w.cookies.libAdmin },
    );
    expect(add.statusCode, add.body).toBe(201);
    const d = PodcastDetail.parse(add.json());
    await e.pods.idle();
    const eps = EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.listener })).json(),
    ).episodes;
    const audio = eps.find((x) => x.mediaKind === "audio")?.id as string;
    const video = eps.find((x) => x.mediaKind === "video")?.id as string;
    e.clock.t += 3 * HOUR;
    await e.pods.runPass();
    expect(
      (await e.api.get(`/api/episodes/${audio}/stream`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(200);
    expect(
      (await e.api.get(`/api/episodes/${audio}/fetch`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(200);
    expect(
      (await e.api.post(`/api/episodes/${video}/audio`, {}, { cookie: w.cookies.listener }))
        .statusCode,
    ).toBe(202);
    await e.pods.idle();
    expect(
      (await e.api.get(`/api/episodes/${video}/fetch?dl=1&audio=1`, { cookie: w.cookies.listener }))
        .statusCode,
    ).toBe(200);
    const refused = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url(`/feed-${++seq}.xml`), storageMode: "preserve" },
      { cookie: w.cookies.libAdmin },
    );
    expect([refused.statusCode, refused.json().error.code]).toEqual([409, "bucket_read_only"]);
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${d.id}`,
          { storageMode: "preserve" },
          { cookie: w.cookies.libAdmin },
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await e.api.put(
          `/api/episodes/${audio}/pin`,
          { pinned: true },
          { cookie: w.cookies.libAdmin },
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await e.api.post(
          `/api/podcasts/${d.id}/preserved/clear`,
          {},
          { cookie: w.cookies.libAdmin },
        )
      ).statusCode,
    ).toBe(409);
    // a feed that was set to preserve earlier: the worker leaves it queued
    e.opened.sqlite
      .prepare("UPDATE podcasts SET storage_mode = 'preserve' WHERE item_id = ?")
      .run(d.id);
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ?")
      .run(e.clock.t);
    await e.pods.runPass();
    await e.pods.preserve.runWorker();
    expect(
      sql1<{ n: number }>(e, "SELECT count(*) n FROM episodes WHERE preserve_state = 'queued'").n,
    ).toBe(2);
    // nothing at all reached the bucket, and the guard refused nothing because nothing tried
    expect(commands, commands.join()).toEqual([]);
    expect(await listKeys()).toEqual(bucketBefore); // other tests left objects; this one added none
  });

  it("the store itself refuses writes and deletes when read-only", async () => {
    const { store, commands } = realStore({ readOnly: true });
    await expect(store.upload("podcasts/x.mp3", "/dev/null")).rejects.toThrow(/read-only/);
    await expect(store.delete("podcasts/x.mp3")).rejects.toThrow(/read-only/);
    expect(commands).toEqual([]);
  });
});
