import { randomUUID } from "node:crypto";
import type { S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { usedBytes } from "../../src/uploads/quota.js";
import {
  listKeys,
  makeBucket,
  putObject,
  s3Admin,
  startUploadApp,
  type UploadApp,
} from "../helpers/upload-app.js";

/** Library purge against real S3 semantics (MinIO): DeleteObjects, the write-scope guard, quota. */
let container: StartedMinioContainer;
let admin: S3Client;
const apps: UploadApp[] = [];
let n = 0;

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  admin = s3Admin(container);
}, 300_000);
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => undefined);
});
afterAll(async () => {
  await container?.stop();
});

async function boot(env: Record<string, string> = {}) {
  const bucket = `purge${++n}`;
  await makeBucket(admin, bucket);
  const up = await startUploadApp({ container, bucket, env });
  apps.push(up);
  return { up, bucket };
}

const body = (s: string) => Buffer.from(s);
const rows = (up: UploadApp) => up.app.uploads.runtime.db;

async function waitJob(up: UploadApp, cookie: string, jobId: string) {
  for (let i = 0; i < 100; i++) {
    const r = await up.call("GET", `/api/library-purges/${jobId}`, { cookie });
    if (r.json.purge && r.json.purge.state !== "running") return r.json.purge;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  throw new Error("purge did not finish");
}

describe("library purge against MinIO", () => {
  it("deletes exactly the known objects, keeps everything else, releases quota, removes the library", async () => {
    const { up, bucket } = await boot();
    const root = await up.addUser("root", { admin: true });
    const ben = await up.addUser("ben", { maxStorageBytes: 10_000 });
    const shelf = up.library("Shelf", "book", "shelf/");
    const sibling = up.library("Sibling", "book", "shelf2/"); // shares the textual prefix "shelf", not the folder

    const known = ["shelf/a/one.m4b", "shelf/a/two.m4b", "shelf/b/three.m4b"];
    for (const k of known) await putObject(admin, bucket, k, body(k));
    const keep = [
      "shelf/unknown.mp3", // under the prefix, but SoundBucket has no row for it
      "shelf2/other.m4b", // the sibling library
      "elsewhere/x",
      "_system/db",
      "incoming/u/f",
    ];
    for (const k of keep) await putObject(admin, bucket, k, body(k));
    const db = rows(up);
    for (const k of known) {
      db.run(
        sql`INSERT INTO files (id, library_id, key, size, first_seen_at) VALUES (${randomUUID()}, ${shelf.id}, ${k}, ${k.length}, 1)`,
      );
    }
    db.run(
      sql`INSERT INTO uploaded_objects (id, user_id, library_id, group_id, key, size, kind, created_at)
          VALUES (${randomUUID()}, ${ben.id}, ${shelf.id}, 'g', 'shelf/b/three.m4b', 500, 'audio', 1)`,
    );
    expect(usedBytes(db, ben.id)).toBe(500);
    db.run(
      sql`INSERT INTO files (id, library_id, key, size, first_seen_at) VALUES (${randomUUID()}, ${sibling.id}, 'shelf2/other.m4b', 5, 1)`,
    );

    // The prompt's data: purge is offered, and counts only what is known.
    const info = await up.call("GET", `/api/libraries/${shelf.id}/removal`, {
      cookie: root.cookie,
    });
    expect(info.status).toBe(200);
    expect(info.json.purge).toMatchObject({ available: true, reason: null, objects: 3 });

    // A plain user with no grant cannot even see it.
    const denied = await up.call("POST", `/api/libraries/${shelf.id}/purge`, {
      cookie: ben.cookie,
    });
    expect(denied.status).toBe(404);
    expect(await listKeys(admin, bucket, "shelf/")).toHaveLength(4);

    const before = await up.s3Ops("uploads");
    const start = await up.call("POST", `/api/libraries/${shelf.id}/purge`, {
      cookie: root.cookie,
    });
    expect(start.status).toBe(202);
    const done = await waitJob(up, root.cookie, start.json.purge.jobId);
    expect(done).toMatchObject({
      state: "done",
      deleted: { objects: 3 },
      remaining: { objects: 0 },
    });

    expect(await listKeys(admin, bucket)).toEqual(
      [...keep, "shelf2/other.m4b"].filter((k, i, a) => a.indexOf(k) === i).sort(),
    );
    expect(up.app.auth.libraries.get(shelf.id)).toBeUndefined();
    expect(up.app.auth.libraries.get(sibling.id)).toBeDefined();
    expect(
      (
        db.get(sql`SELECT count(*) AS n FROM files WHERE library_id = ${sibling.id}`) as {
          n: number;
        }
      ).n,
    ).toBe(1);
    // Quota: Ben's 500 uploaded bytes in that library are released.
    expect(usedBytes(db, ben.id)).toBe(0);
    const ops = await up.s3Ops("uploads");
    const calls = (o: typeof ops, op: string) =>
      Object.values(o[op] ?? {}).reduce((a, b) => a + b, 0);
    // One DeleteObjects for the three known keys; the purge itself lists nothing.
    expect(calls(ops, "DeleteObjects") - calls(before, "DeleteObjects")).toBe(1);
    expect(calls(ops, "ListObjectsV2")).toBe(calls(before, "ListObjectsV2"));
    expect(ops.DeleteObjects?.refused).toBeUndefined();
    const audit = await up.call("GET", "/api/admin/audit?action=library.purge", {
      cookie: root.cookie,
    });
    expect(audit.status).toBe(200);
    expect(JSON.stringify(audit.json)).toContain(shelf.id);
  });

  it("refuses an overlapping library and read-only storage before touching the bucket", async () => {
    const { up, bucket } = await boot();
    const root = await up.addUser("root", { admin: true });
    const outer = up.library("Outer", "book", "lib/");
    await putObject(admin, bucket, "lib/a", body("a"));
    const now = Date.now();
    rows(up).run(
      sql`INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('in1', 'Inner', 'book', 'lib/inner/', ${now}, ${now})`,
    );
    rows(up).run(
      sql`INSERT INTO files (id, library_id, key, size, first_seen_at) VALUES (${randomUUID()}, ${outer.id}, 'lib/a', 1, 1)`,
    );
    const r = await up.call("POST", `/api/libraries/${outer.id}/purge`, { cookie: root.cookie });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("purge_prefix_overlap");
    expect(await listKeys(admin, bucket, "lib/")).toEqual(["lib/a"]);
    expect(await up.writeCalls("uploads")).toBe(0);
    // One app at a time: two in one process would register the same named cron jobs.
    await up.stop();
    apps.splice(apps.indexOf(up), 1);

    const ro = await boot({ SB_S3_READ_ONLY: "true" });
    const root2 = await ro.up.addUser("root", { admin: true });
    const lib = ro.up.library("RO", "book", "ro/");
    const info = await ro.up.call("GET", `/api/libraries/${lib.id}/removal`, {
      cookie: root2.cookie,
    });
    expect(info.json.purge).toMatchObject({ available: false, reason: "read_only" });
    const p = await ro.up.call("POST", `/api/libraries/${lib.id}/purge`, { cookie: root2.cookie });
    expect(p.status).toBe(409);
    expect(p.json.error.code).toBe("storage_read_only");
    expect(await ro.up.writeCalls("uploads")).toBe(0);
  });
});
