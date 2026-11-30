import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type MusicFixtures, makeMusicFixtures } from "../helpers/music-fixtures.js";
import {
  listKeys,
  makeBucket,
  openMultiparts,
  s3Admin,
  startUploadApp,
  type UploadApp,
} from "../helpers/upload-app.js";

const MB = 1024 * 1024;
let container: StartedMinioContainer;
let admin: S3Client;
let fx: MusicFixtures;
let bigMp3: Buffer; // a little over 5 MiB: two parts at the 5 MiB test chunk
const dirs: string[] = [];
const apps: UploadApp[] = [];
let n = 0;

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  admin = s3Admin(container);
  const d = mkdtempSync(join(tmpdir(), "sb-upfx-"));
  dirs.push(d);
  fx = makeMusicFixtures(d);
  // mp3 frames concatenate: 30 copies of a 3-minute file is a little over 5 MiB (two 5 MiB parts)
  const one = fx.tone("big", { title: "Big One", album: "Big Album", artist: "Big Artist" }, 180);
  bigMp3 = Buffer.concat(
    Array.from({ length: Math.ceil((5 * MB + 100_000) / one.length) }, () => one),
  );
  expect(bigMp3.length).toBeGreaterThan(5 * MB);
}, 300_000);

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => undefined);
});
afterAll(async () => {
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh bucket per test keeps assertions about listings exact. */
async function boot(
  extra: Parameters<typeof startUploadApp>[0]["env"] = {},
  more: Partial<Parameters<typeof startUploadApp>[0]> = {},
) {
  const bucket = `bkt${++n}`;
  await makeBucket(admin, bucket);
  const app = await startUploadApp({ container, bucket, env: extra, ...more });
  apps.push(app);
  await new Promise((r) => setTimeout(r, 600)); // the startup janitor pass has read the bucket by now
  return { app, bucket };
}

const sizes = (bufs: Buffer[]) => bufs.map((b) => b.length);

describe("book upload end to end", () => {
  it("parts out of order, in parallel, resent and dropped; places, scans, plays, cleans staging", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Books", "book", "books/");
    const ben = await app.addUser("ben", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: ben.id,
      role: "listener",
      canUpload: true,
    });
    const part2 = fx.tone("p2", { title: "Chapter Two" }, 20);
    const files = [bigMp3, part2, fx.coverJpg];
    const baseline = await app.totalCalls("uploads");
    const create = await app.call("POST", "/api/uploads", {
      cookie: ben.cookie,
      body: {
        libraryId: lib.id,
        files: [
          { name: "Part 1.mp3", size: files[0]?.length },
          { name: "Part 2.mp3", size: files[1]?.length },
          { name: "front.jpg", size: files[2]?.length },
        ],
        hints: {
          author: "Herman Melville",
          title: "Moby-Dick",
          series: "Whale Tales",
          sequence: "1",
          year: "1851",
        },
      },
    });
    expect(create.status).toBe(201);
    const s = create.json.upload;
    expect(s.files.map((f: any) => f.chunkCount)).toEqual([2, 1, 1]);
    expect(await app.totalCalls("uploads")).toBe(baseline); // nothing is created in S3 until a part arrives

    const big = s.files[0];
    // a dropped part: 1 MiB of a 5 MiB part, then the connection goes away
    await app.droppedPut(
      ben.cookie,
      `/api/uploads/${s.id}/files/${big.id}/parts/2`,
      bigMp3.length - 5 * MB,
      bigMp3.subarray(5 * MB, 5 * MB + 100),
    );
    const out: Promise<{ status: number }>[] = [
      app.put(ben.cookie, s.id, big.id, 2, bigMp3.subarray(5 * MB)), // last part first
      app.put(ben.cookie, s.id, s.files[1].id, 1, part2),
      app.put(ben.cookie, s.id, s.files[2].id, 1, fx.coverJpg),
    ];
    expect((await Promise.all(out)).map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await app.put(ben.cookie, s.id, big.id, 1, bigMp3.subarray(0, 5 * MB))).status).toBe(
      200,
    );
    expect((await app.put(ben.cookie, s.id, big.id, 1, bigMp3.subarray(0, 5 * MB))).status).toBe(
      200,
    ); // re-sent
    const status = await app.call("GET", `/api/uploads/${s.id}`, { cookie: ben.cookie });
    expect(status.json.upload.files[0].receivedParts).toEqual([1, 2]);

    const done = await app.call("POST", `/api/uploads/${s.id}/complete`, { cookie: ben.cookie });
    expect(done.status).toBe(202);
    const final = await app.settle(ben.cookie, s.id);
    expect(final.status).toBe("complete");
    expect(final.scan).toBe("done");

    const folder = "Herman Melville/Whale Tales/1 - Moby-Dick (1851)/";
    expect(await listKeys(admin, bucket, "books/")).toEqual([
      `books/${folder}Part 1.mp3`,
      `books/${folder}Part 2.mp3`,
      `books/${folder}cover.jpg`,
    ]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
    expect(await openMultiparts(admin, bucket)).toBe(0);
    expect(final.files.map((f: any) => f.folder)).toEqual([folder, folder, folder]);

    const me = (await app.call("GET", "/api/me", { cookie: ben.cookie })).json;
    expect(me.quota.usedBytes).toBe(sizes(files).reduce((a, b) => a + b, 0));
    expect(me.uploads).toMatchObject({ available: true, unavailableReason: null });

    const itemId = final.files[0].itemId as string;
    expect(itemId).toBeTruthy();
    const detail = (await app.call("GET", `/api/items/${itemId}`, { cookie: ben.cookie })).json;
    expect(detail.item ?? detail).toMatchObject({ title: "Moby-Dick" });
    const d = detail.item ?? detail;
    expect(d.authors.map((a: any) => a.name)).toEqual(["Herman Melville"]);
    expect(d.series[0]).toMatchObject({ name: "Whale Tales", sequence: "1" });
    expect(d.coverHash).toBeTruthy();
    const stream = await app.call("GET", `/api/items/${itemId}/stream`, { cookie: ben.cookie });
    expect(stream.status).toBe(200);
    expect(JSON.stringify(stream.json)).toMatch(/http/);

    // no response in the flow leaks a bucket, key, etag or staging path
    const leak = JSON.stringify([create.json, status.json, final]);
    expect(leak).not.toMatch(/incoming\/|"bucket"|"etag"|"key"|books\/Herman/i);
    // metrics moved
    const metrics = await app.app.metrics.registry.metrics();
    expect(metrics).toMatch(/sb_uploads_total\{outcome="complete"\} 1/);
    expect(metrics).toMatch(/sb_upload_files_total\{outcome="committed"\} 3/);
    expect(metrics).toMatch(/sb_upload_bytes_total \d+/);
    expect(metrics).toMatch(
      /sb_s3_requests_total\{client="uploads",op="CopyObject",outcome="ok"\} 3/,
    );
  });
});

describe("music upload", () => {
  it("files by tags, rejects what it must, places covers, and the scan reads it back", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Music", "music", "music/");
    const ann = await app.addUser("ann", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: ann.id,
      role: "listener",
      canUpload: true,
    });
    const a1 = fx.tone("a1", { title: "One", artist: "Alpha", album: "First", track: "1" }, 2);
    const a2 = fx.tone("a2", { title: "Two", artist: "Alpha", album: "First", track: "2" }, 3);
    const b1 = fx.tone("b1", { title: "Uno", artist: "Beta", album: "Second", track: "1" }, 2);
    const c1 = fx.tone(
      "c1",
      { title: "C1", artist: "X", album: "Mix", compilation: "1", track: "1" },
      2,
    );
    const c2 = fx.tone(
      "c2",
      { title: "C2", artist: "Y", album: "Mix", compilation: "1", track: "2" },
      3,
    );
    const alac = fx.files["Lossless/Apple/01 alac.m4a"] as Buffer;
    const bare = fx.files["Untagged Artist/2001 - Plain Album/01 - First.mp3"] as Buffer;
    const list = [
      ["a1.mp3", a1],
      ["a2.mp3", a2],
      ["b1.mp3", b1],
      ["c1.mp3", c1],
      ["c2.mp3", c2],
      ["alac.m4a", alac],
      ["bare.mp3", bare],
      ["notes.mp3", fx.corrupt],
    ] as [string, Buffer][];
    // an .m4b is refused for the whole request, naming the offender
    const bad = await app.call("POST", "/api/uploads", {
      cookie: ann.cookie,
      body: { libraryId: lib.id, files: [{ name: "book.m4b", size: 10 }] },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("unsupported_type");
    expect(bad.json.error.message).toContain("book.m4b");

    const create = await app.call("POST", "/api/uploads", {
      cookie: ann.cookie,
      body: { libraryId: lib.id, files: list.map(([name, b]) => ({ name, size: b.length })) },
    });
    expect(create.status).toBe(201);
    await app.sendAll(
      ann.cookie,
      create.json.upload,
      list.map(([, b]) => b),
    );
    expect(
      (
        await app.call("POST", `/api/uploads/${create.json.upload.id}/complete`, {
          cookie: ann.cookie,
        })
      ).status,
    ).toBe(202);
    const final = await app.settle(ann.cookie, create.json.upload.id);
    expect(final.status).toBe("partial");
    const byName = Object.fromEntries(final.files.map((f: any) => [f.name, f]));
    expect(byName["alac.m4a"]).toMatchObject({
      status: "rejected",
      rejectCode: "unplayable_codec",
    });
    expect(byName["notes.mp3"]).toMatchObject({ status: "rejected", rejectCode: "probe_failed" });
    expect(byName["bare.mp3"].status).toBe("committed");

    const keys = await listKeys(admin, bucket, "music/");
    expect(keys).toEqual([
      "music/Alpha/First/a1.mp3",
      "music/Alpha/First/a2.mp3",
      "music/Beta/Second/b1.mp3",
      "music/Unknown Artist/Unknown Album/bare.mp3",
      "music/Various Artists/Mix/c1.mp3",
      "music/Various Artists/Mix/c2.mp3",
    ]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
    const albums = (await app.call("GET", "/api/albums", { cookie: ann.cookie })).json;
    const titles = (albums.albums ?? albums.items ?? [])
      .map((a: any) => `${a.albumArtist?.name ?? a.artist?.name ?? a.artistName}|${a.title}`)
      .sort();
    expect(titles.join(",")).toMatch(/Alpha\|First/);
    expect(titles.join(",")).toMatch(/Various Artists\|Mix/);
    expect(final.files.find((f: any) => f.name === "a1.mp3").itemId).toBeTruthy();
  });

  it("a cover is placed with exactly one album and ambiguous with two", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Music", "music", "music/");
    const u = await app.addUser("cat", { maxStorageBytes: 50 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const t1 = fx.tone("k1", { title: "K1", artist: "K", album: "KA" }, 2);
    const t2 = fx.tone("k2", { title: "K2", artist: "K", album: "KB" }, 2);
    const run = async (files: [string, Buffer][]) => {
      const c = await app.call("POST", "/api/uploads", {
        cookie: u.cookie,
        body: { libraryId: lib.id, files: files.map(([name, b]) => ({ name, size: b.length })) },
      });
      await app.sendAll(
        u.cookie,
        c.json.upload,
        files.map(([, b]) => b),
      );
      await app.call("POST", `/api/uploads/${c.json.upload.id}/complete`, { cookie: u.cookie });
      return app.settle(u.cookie, c.json.upload.id);
    };
    const one = await run([
      ["k1.mp3", t1],
      ["art.png", Buffer.from("89504e470d0a1a0a0000", "hex")],
    ]);
    expect(one.files[1]).toMatchObject({ status: "committed" });
    const two = await run([
      ["k2.mp3", t2],
      ["k1b.mp3", t1],
      ["pic.jpg", fx.coverJpg],
    ]);
    expect(two.files.find((f: any) => f.name === "pic.jpg")).toMatchObject({
      status: "rejected",
      rejectCode: "ambiguous_cover",
    });
    expect(
      (await listKeys(admin, bucket, "music/K/KA/")).some((k) => k.endsWith("cover.png")),
    ).toBe(true);
    const notImage = await run([
      ["k3.mp3", fx.tone("k3", { title: "K3", artist: "K", album: "KC" }, 2)],
      ["x.jpg", Buffer.from("not an image at all")],
    ]);
    expect(notImage.files[1]).toMatchObject({ rejectCode: "not_image" });
  });
});

describe("conflicts and folder reuse", () => {
  it("destination_exists is per file, the existing file is untouched, folder spelling is reused", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("dan", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const { putObject } = await import("../helpers/upload-app.js");
    const original = Buffer.from("original bytes");
    await putObject(admin, bucket, "books/Homer/The Odyssey/a.mp3", original);
    const a = fx.tone("od1", { title: "Book 1" }, 2);
    const b = fx.tone("od2", { title: "Book 2" }, 2);
    const c = await app.call("POST", "/api/uploads", {
      cookie: u.cookie,
      body: {
        libraryId: lib.id,
        files: [
          { name: "a.mp3", size: a.length },
          { name: "b.mp3", size: b.length },
        ],
        hints: { author: "homer", title: "The Odyssey" },
      },
    });
    await app.sendAll(u.cookie, c.json.upload, [a, b]);
    await app.call("POST", `/api/uploads/${c.json.upload.id}/complete`, { cookie: u.cookie });
    const final = await app.settle(u.cookie, c.json.upload.id);
    expect(final.status).toBe("partial");
    expect(final.files[0]).toMatchObject({ status: "rejected", rejectCode: "destination_exists" });
    expect(final.files[1].status).toBe("committed");
    expect(await listKeys(admin, bucket, "books/")).toEqual([
      "books/Homer/The Odyssey/a.mp3",
      "books/Homer/The Odyssey/b.mp3",
    ]);
    const { GetObjectCommand } = await import("@aws-sdk/client-s3");
    const got = await admin.send(
      new GetObjectCommand({ Bucket: bucket, Key: "books/Homer/The Odyssey/a.mp3" }),
    );
    const bytes = await got.Body?.transformToByteArray();
    expect(Buffer.from(bytes ?? []).equals(original)).toBe(true);
  });

  it("two sessions completing into one folder at once do not interleave or overwrite", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("eve", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const mk = async (tag: string) => {
      const buf = fx.tone(`sess-${tag}`, { title: tag }, 2);
      const c = await app.call("POST", "/api/uploads", {
        cookie: u.cookie,
        body: {
          libraryId: lib.id,
          files: [{ name: "same.mp3", size: buf.length }],
          hints: { author: "A", title: "Same Folder" },
        },
      });
      await app.sendAll(u.cookie, c.json.upload, [buf]);
      return c.json.upload.id as string;
    };
    const [s1, s2] = [await mk("one"), await mk("two")];
    await Promise.all(
      [s1, s2].map((id) => app.call("POST", `/api/uploads/${id}/complete`, { cookie: u.cookie })),
    );
    const f1 = await app.settle(u.cookie, s1);
    const f2 = await app.settle(u.cookie, s2);
    const codes = [f1.files[0], f2.files[0]].map((f: any) => f.rejectCode ?? f.status).sort();
    expect(codes).toEqual(["committed", "destination_exists"]);
    expect(await listKeys(admin, bucket, "books/")).toEqual(["books/A/Same Folder/same.mp3"]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
  });
});

describe("permissions", () => {
  it("404 for no grant, 403 for a plain listener, another user's session is 404, admin lists and aborts any", async () => {
    const { app } = await boot();
    const lib = app.library("Books", "book", "books/");
    const pod = app.app.auth.libraries.create({ name: "Pods", kind: "podcast", prefix: "pods/" });
    const root = await app.addUser("root", { admin: true });
    const lis = await app.addUser("lis");
    const up = await app.addUser("upl", { maxStorageBytes: 10 * MB });
    const out = await app.addUser("out", { maxStorageBytes: 10 * MB });
    app.app.auth.libraries.setGrant({ libraryId: lib.id, userId: lis.id, role: "listener" });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: up.id,
      role: "listener",
      canUpload: true,
    });
    app.app.auth.libraries.setGrant({
      libraryId: pod.id,
      userId: up.id,
      role: "listener",
      canUpload: true,
    });
    const body = (libraryId: string) => ({ libraryId, files: [{ name: "a.mp3", size: 10 }] });
    expect(
      (await app.call("POST", "/api/uploads", { cookie: out.cookie, body: body(lib.id) })).status,
    ).toBe(404);
    expect(
      (await app.call("POST", "/api/uploads", { cookie: lis.cookie, body: body(lib.id) })).json
        .error.code,
    ).toBe("upload_forbidden");
    expect(
      (await app.call("POST", "/api/uploads", { cookie: up.cookie, body: body(pod.id) })).json.error
        .code,
    ).toBe("unsupported_library_kind");
    const made = await app.call("POST", "/api/uploads", { cookie: up.cookie, body: body(lib.id) });
    expect(made.status).toBe(201);
    const s = made.json.upload;
    for (const [m, url] of [
      ["GET", `/api/uploads/${s.id}`],
      ["POST", `/api/uploads/${s.id}/complete`],
      ["DELETE", `/api/uploads/${s.id}`],
      ["DELETE", `/api/uploads/${s.id}/files/${s.files[0].id}`],
    ] as const) {
      expect((await app.call(m, url, { cookie: out.cookie })).status).toBe(404);
    }
    expect((await app.put(out.cookie, s.id, s.files[0].id, 1, Buffer.alloc(10))).status).toBe(404);
    expect(
      (await app.call("GET", "/api/uploads?status=all", { cookie: out.cookie })).json.uploads,
    ).toEqual([]);
    expect(
      (await app.call("GET", "/api/uploads?all=1", { cookie: out.cookie })).json.uploads,
    ).toEqual([]);
    const all = await app.call("GET", "/api/uploads?all=1", { cookie: root.cookie });
    expect(all.json.uploads.map((x: any) => x.id)).toEqual([s.id]);
    const adminList = await app.call("GET", "/api/admin/uploads", { cookie: root.cookie });
    expect(adminList.json.uploads[0]).toMatchObject({
      id: s.id,
      user: { username: "upl" },
      libraryName: "Books",
    });
    expect((await app.call("GET", "/api/admin/uploads", { cookie: up.cookie })).status).toBe(403);
    expect(
      (await app.call("DELETE", `/api/admin/uploads/${s.id}`, { cookie: root.cookie })).status,
    ).toBe(204);
    expect(
      (await app.call("GET", `/api/uploads/${s.id}`, { cookie: up.cookie })).json.upload.status,
    ).toBe("aborted");
    // a disabled user cannot continue, a removed grant makes the library vanish (404)
    const s2 = (await app.call("POST", "/api/uploads", { cookie: up.cookie, body: body(lib.id) }))
      .json.upload;
    app.app.auth.libraries.removeGrant(lib.id, up.id);
    expect((await app.put(up.cookie, s2.id, s2.files[0].id, 1, Buffer.alloc(10))).status).toBe(404);
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: up.id,
      role: "listener",
      canUpload: true,
    });
    app.app.auth.users.disable(up.id);
    expect((await app.put(up.cookie, s2.id, s2.files[0].id, 1, Buffer.alloc(10))).status).toBe(401);
  });
});

describe("quota", () => {
  it("start over the allowance is 413 with no S3 call and no rows; allowance 0 blocks everyone but admins", async () => {
    const { app } = await boot();
    const lib = app.library("Books", "book", "books/");
    const small = await app.addUser("small", { maxStorageBytes: 1000 });
    const libAdmin = await app.addUser("ladmin"); // allowance 0
    const listener0 = await app.addUser("lzero");
    const root = await app.addUser("root", { admin: true });
    for (const [u, role, up] of [
      [small, "listener", true],
      [libAdmin, "library_admin", false],
      [listener0, "listener", true],
    ] as const) {
      app.app.auth.libraries.setGrant({ libraryId: lib.id, userId: u.id, role, canUpload: up });
    }
    const before = await app.totalCalls("uploads");
    const req = (cookie: string, size: number) =>
      app.call("POST", "/api/uploads", {
        cookie,
        body: { libraryId: lib.id, files: [{ name: "a.mp3", size }] },
      });
    const r = await req(small.cookie, 1001);
    expect(r.status).toBe(413);
    expect(r.json.error).toMatchObject({
      code: "quota_exceeded",
      details: { maxBytes: 1000, usedBytes: 0, reservedBytes: 0, requestedBytes: 1001 },
    });
    expect((await req(libAdmin.cookie, 1)).json.error.code).toBe("quota_exceeded");
    expect((await req(listener0.cookie, 1)).status).toBe(413);
    expect((await req(root.cookie, 10 ** 9)).status).toBe(201); // admin: no limit
    expect(await app.totalCalls("uploads")).toBe(before);
    // two sessions together over the allowance: the second is refused, the first is untouched
    expect((await req(small.cookie, 600)).status).toBe(201);
    const second = await req(small.cookie, 600);
    expect(second.json.error.details).toMatchObject({ reservedBytes: 600, requestedBytes: 600 });
    expect(await app.app.metrics.registry.metrics()).toMatch(
      /sb_upload_quota_refusals_total\{when="start"\} 4/,
    );
    const rows = app.app.uploads.runtime.db.get<{ n: number }>(sql`SELECT count(*) n FROM uploads`);
    expect(rows?.n).toBe(2); // root's and small's first
  });

  it("lowering the limit mid-upload rejects the rest at complete; two concurrent completes at the edge commit one", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("lowly", { maxStorageBytes: 10 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const a = fx.tone("q1", { title: "Q1" }, 30);
    const b = fx.tone("q2", { title: "Q2" }, 30);
    const c = await app.call("POST", "/api/uploads", {
      cookie: u.cookie,
      body: {
        libraryId: lib.id,
        files: [
          { name: "a.mp3", size: a.length },
          { name: "b.mp3", size: b.length },
        ],
        hints: { title: "Lower" },
      },
    });
    await app.sendAll(u.cookie, c.json.upload, [a, b]);
    // allow exactly the first file, then complete: the second no longer fits
    app.app.uploads.setAllowances(u.id, { maxStorageBytes: a.length });
    await app.call("POST", `/api/uploads/${c.json.upload.id}/complete`, { cookie: u.cookie });
    const final = await app.settle(u.cookie, c.json.upload.id);
    expect(final.files.map((f: any) => f.rejectCode ?? f.status)).toEqual([
      "committed",
      "quota_exceeded",
    ]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
    const me = (await app.call("GET", "/api/me", { cookie: u.cookie })).json;
    expect(me.quota).toMatchObject({ usedBytes: a.length, maxStorageBytes: a.length });

    // edge: room for exactly one of two single-file sessions
    const v = await app.addUser("edge", { maxStorageBytes: 5 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: v.id,
      role: "listener",
      canUpload: true,
    });
    const x = fx.tone("e1", { title: "E1" }, 20);
    const y = fx.tone("e2", { title: "E2" }, 20);
    const sid = async (buf: Buffer, title: string) => {
      const r = await app.call("POST", "/api/uploads", {
        cookie: v.cookie,
        body: { libraryId: lib.id, files: [{ name: "f.mp3", size: buf.length }], hints: { title } },
      });
      expect(r.status).toBe(201);
      await app.sendAll(v.cookie, r.json.upload, [buf]);
      return r.json.upload.id as string;
    };
    const [s1, s2] = [await sid(x, "Edge One"), await sid(y, "Edge Two")];
    app.app.uploads.setAllowances(v.id, { maxStorageBytes: Math.max(x.length, y.length) }); // fits one, not both
    await Promise.all(
      [s1, s2].map((id) => app.call("POST", `/api/uploads/${id}/complete`, { cookie: v.cookie })),
    );
    const r1 = await app.settle(v.cookie, s1);
    const r2 = await app.settle(v.cookie, s2);
    expect([r1.files[0].status, r2.files[0].status].sort()).toEqual(["committed", "rejected"]);
    const mine = (await app.call("GET", "/api/me", { cookie: v.cookie })).json.quota;
    expect(mine.usedBytes).toBeLessThanOrEqual(Math.max(x.length, y.length));
  });

  it("used drops after a user delete (at once) and after a scan notices an external delete", async () => {
    const { app, bucket } = await boot();
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("del", { maxStorageBytes: 50 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const mk = async (title: string) => {
      const buf = fx.tone(`d-${title}`, { title }, 5);
      const c = await app.call("POST", "/api/uploads", {
        cookie: u.cookie,
        body: {
          libraryId: lib.id,
          files: [{ name: "x.mp3", size: buf.length }],
          hints: { author: "Z", title },
        },
      });
      await app.sendAll(u.cookie, c.json.upload, [buf]);
      await app.call("POST", `/api/uploads/${c.json.upload.id}/complete`, { cookie: u.cookie });
      return { size: buf.length, upload: await app.settle(u.cookie, c.json.upload.id) };
    };
    const { putObject } = await import("../helpers/upload-app.js");
    await putObject(
      admin,
      bucket,
      "books/Keep/Keeper/k.mp3",
      fx.tone("keep", { title: "Keep" }, 2),
    ); // not ours
    const one = await mk("First");
    const two = await mk("Second");
    const used = async () =>
      (await app.call("GET", "/api/me", { cookie: u.cookie })).json.quota.usedBytes as number;
    expect(await used()).toBe(one.size + two.size);
    const groups = (await app.call("GET", "/api/uploaded", { cookie: u.cookie })).json;
    expect(groups.total).toBe(2);
    expect(JSON.stringify(groups)).not.toMatch(/"key"|"bucket"|incoming/);
    const g = groups.groups.find((x: any) => x.title === "First");
    expect(g).toMatchObject({ files: 1, bytes: one.size, canDelete: true, folder: "Z/First/" });
    const del = await app.call("DELETE", `/api/uploaded/groups/${g.id}`, { cookie: u.cookie });
    expect(del.json).toMatchObject({ deleted: 1, failed: [], freedBytes: one.size });
    expect(await used()).toBe(two.size);
    expect(
      (await app.call("DELETE", `/api/uploaded/groups/${g.id}`, { cookie: u.cookie })).json.deleted,
    ).toBe(0); // repeat is a no-op
    expect(await listKeys(admin, bucket, "books/")).toEqual([
      "books/Keep/Keeper/k.mp3",
      "books/Z/Second/x.mp3",
    ]);
    // an external delete is noticed by a scan that covers it
    const { DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    await admin.send(new DeleteObjectCommand({ Bucket: bucket, Key: "books/Z/Second/x.mp3" }));
    app.app.scans.start(lib, { trigger: "manual", full: true });
    await app.app.scans.idle();
    expect(await used()).toBe(0);
  });
});

describe("read-only storage", () => {
  it("every write route is 409 storage_read_only with no write call; reads still work", async () => {
    const { app, bucket } = await boot({
      SB_S3_READ_ONLY: "true",
      SB_USER_LIBRARY_PREFIX: "users/",
    });
    const lib = app.library("Books", "book", "books/");
    const root = await app.addUser("root", { admin: true });
    const u = await app.addUser("reader", { maxStorageBytes: 50 * MB, maxLibraries: 2 });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const here = "00000000-0000-0000-0000-000000000000";
    const ro = async (
      m: "POST" | "PUT" | "DELETE" | "PATCH",
      url: string,
      body?: unknown,
      cookie = u.cookie,
    ) => {
      const r =
        body instanceof Buffer
          ? await app.call(m, url, { cookie, raw: body })
          : await app.call(m, url, { cookie, body });
      return r;
    };
    const checks = [
      await ro("POST", "/api/uploads", { libraryId: lib.id, files: [{ name: "a.mp3", size: 10 }] }),
      await ro("POST", "/api/libraries", { name: "Mine", kind: "book" }),
      await ro("PUT", `/api/uploads/${here}/files/${here}/parts/1`, Buffer.alloc(10)),
      await ro("POST", `/api/uploads/${here}/complete`, {}),
      await ro("DELETE", `/api/uploaded/groups/${here}`),
      await ro("DELETE", `/api/uploaded/objects/${here}`),
    ];
    for (const r of checks) {
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe("storage_read_only");
    }
    expect(await app.writeCalls("uploads")).toBe(0);
    expect(await app.writeCalls("media")).toBe(0);
    expect(await app.totalCalls("uploads")).toBe(0);
    const rows = app.app.uploads.runtime.db.get(
      sql`SELECT (SELECT count(*) FROM uploads) a, (SELECT count(*) FROM libraries WHERE owner_user_id IS NOT NULL) b`,
    );
    expect(rows).toEqual({ a: 0, b: 0 });
    const me = (await app.call("GET", "/api/me", { cookie: u.cookie })).json;
    expect(me.uploads).toMatchObject({
      available: false,
      unavailableReason: "read_only",
      canCreateLibraries: false,
      createUnavailableReason: "read_only",
    });
    expect((await app.call("GET", "/api/uploads", { cookie: u.cookie })).status).toBe(200);
    expect((await app.call("GET", "/api/uploaded", { cookie: u.cookie })).status).toBe(200);
    expect((await app.call("GET", "/api/libraries", { cookie: root.cookie })).status).toBe(200);
    expect(await listKeys(admin, bucket)).toEqual([]);
  });
});

describe("parts and limits", () => {
  it("wrong or missing Content-Length is 400 with no S3 call; an overlong body is 413; fourth concurrent part is 429", async () => {
    const { app } = await boot({ SB_UPLOAD_MAX_PARALLEL_PER_USER: "3" });
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("lim", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const c = await app.call("POST", "/api/uploads", {
      cookie: u.cookie,
      body: {
        libraryId: lib.id,
        files: [
          { name: "a.mp3", size: 1000 },
          { name: "b.mp3", size: 1000 },
          { name: "c.mp3", size: 1000 },
          { name: "d.mp3", size: 1000 },
        ],
      },
    });
    const s = c.json.upload;
    const before = await app.totalCalls("uploads");
    const wrong = await app.put(u.cookie, s.id, s.files[0].id, 1, Buffer.alloc(999));
    expect(wrong.status).toBe(400);
    expect(wrong.json.error.code).toBe("bad_part_size");
    expect(
      (await app.put(u.cookie, s.id, s.files[0].id, 2, Buffer.alloc(1000))).json.error.code,
    ).toBe("invalid_request"); // n out of range
    expect(await app.totalCalls("uploads")).toBe(before); // neither refusal reached S3
    const bigger = await app.call("PUT", `/api/uploads/${s.id}/files/${s.files[0].id}/parts/1`, {
      cookie: u.cookie,
      raw: Buffer.alloc(1500),
      headers: { "content-length": "1000" },
    });
    expect(bigger.status).toBe(413); // inject sends the longer body: cut off and refused
    expect(bigger.json.error.code).toBe("part_too_large");
    // 3 parts held open, the 4th is refused with Retry-After, and a disconnect frees a slot
    const held = [0, 1, 2].map((i) =>
      app.droppedPutHold(u.cookie, `/api/uploads/${s.id}/files/${s.files[i].id}/parts/1`, 1000),
    );
    await new Promise((r) => setTimeout(r, 400));
    const fourth = await app.put(u.cookie, s.id, s.files[3].id, 1, Buffer.alloc(1000));
    expect(fourth.status).toBe(429);
    expect(fourth.json.error.code).toBe("too_many_uploads");
    expect(fourth.headers["retry-after"]).toBe("5");
    for (const h of held) h.destroy();
    await new Promise((r) => setTimeout(r, 500));
    expect((await app.put(u.cookie, s.id, s.files[3].id, 1, Buffer.alloc(1000))).status).toBe(200);
    expect(await app.app.metrics.registry.metrics()).toMatch(/sb_upload_parts_active 0/);
  });

  it("a stalled body is 408 and the session rate limit is 429", async () => {
    const { app } = await boot({}, { stallMs: 300 });
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("stall", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const c = await app.call("POST", "/api/uploads", {
      cookie: u.cookie,
      body: { libraryId: lib.id, files: [{ name: "a.mp3", size: 1000 }] },
    });
    const s = c.json.upload;
    const status = await app.stalledPut(
      u.cookie,
      `/api/uploads/${s.id}/files/${s.files[0].id}/parts/1`,
      1000,
    );
    expect(status).toBe(408);
    for (let i = 0; i < 25; i++)
      await app.call("POST", "/api/uploads", {
        cookie: u.cookie,
        body: { libraryId: lib.id, files: [{ name: "a.mp3", size: 1 }] },
      });
    const limited = await app.call("POST", "/api/uploads", {
      cookie: u.cookie,
      body: { libraryId: lib.id, files: [{ name: "a.mp3", size: 1 }] },
    });
    expect([409, 429]).toContain(limited.status); // upload_limit (5 open) or rate_limited, whichever bites first
  });
});
