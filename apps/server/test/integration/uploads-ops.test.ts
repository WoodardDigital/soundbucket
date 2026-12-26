import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WriteScopeViolationError } from "../../src/storage/write-scope.js";
import { CrashError } from "../../src/uploads/index.js";
import { type MusicFixtures, makeMusicFixtures } from "../helpers/music-fixtures.js";
import {
  listKeys,
  makeBucket,
  openMultiparts,
  putObject,
  s3Admin,
  startUploadApp,
  type UploadApp,
} from "../helpers/upload-app.js";

const MB = 1024 * 1024;
let container: StartedMinioContainer;
let admin: S3Client;
let fx: MusicFixtures;
let bigMp3: Buffer;
const dirs: string[] = [];
const apps: UploadApp[] = [];
let n = 0;

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  admin = s3Admin(container);
  const d = mkdtempSync(join(tmpdir(), "sb-upfx2-"));
  dirs.push(d);
  fx = makeMusicFixtures(d);
  const one = fx.tone("big", { title: "Big", album: "Big Album", artist: "Big Artist" }, 180);
  bigMp3 = Buffer.concat(
    Array.from({ length: Math.ceil((5 * MB + 100_000) / one.length) }, () => one),
  );
}, 300_000);

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => undefined);
});
afterAll(async () => {
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function newBucket() {
  const bucket = `ops${++n}`;
  await makeBucket(admin, bucket);
  return bucket;
}
async function boot(
  bucket: string,
  env: Record<string, string> = {},
  more: Partial<Parameters<typeof startUploadApp>[0]> = {},
) {
  const app = await startUploadApp({ container, bucket, env, ...more });
  apps.push(app);
  await new Promise((r) => setTimeout(r, 500));
  return app;
}
const complete = (app: UploadApp, cookie: string, id: string) =>
  app.call("POST", `/api/uploads/${id}/complete`, { cookie });
const startSession = async (
  app: UploadApp,
  cookie: string,
  libraryId: string,
  files: [string, Buffer][],
  hints?: object,
) => {
  const r = await app.call("POST", "/api/uploads", {
    cookie,
    body: { libraryId, files: files.map(([name, b]) => ({ name, size: b.length })), hints },
  });
  expect(r.status).toBe(201);
  return r.json.upload;
};
async function upload(
  app: UploadApp,
  cookie: string,
  libraryId: string,
  files: [string, Buffer][],
  hints?: object,
) {
  const s = await startSession(app, cookie, libraryId, files, hints);
  await app.sendAll(
    cookie,
    s,
    files.map(([, b]) => b),
  );
  await complete(app, cookie, s.id);
  return app.settle(cookie, s.id);
}
const ledgerRows = (app: UploadApp) =>
  app.app.uploads.runtime.db.all<{ key: string; size: number; deleted_at: number | null }>(
    sql`SELECT key, size, deleted_at FROM uploaded_objects ORDER BY key`,
  );

describe("resume and restart", () => {
  it("half the parts, restart the app on the same DB and bucket, resume from ListParts, complete", async () => {
    const bucket = await newBucket();
    const dir = mkdtempSync(join(tmpdir(), "sb-up-restart-"));
    dirs.push(dir);
    let app = await boot(bucket, {}, { dir });
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("resume", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const s = await startSession(app, u.cookie, lib.id, [["Part 1.mp3", bigMp3]], {
      author: "A",
      title: "Resumed",
    });
    expect(
      (await app.put(u.cookie, s.id, s.files[0].id, 1, bigMp3.subarray(0, 5 * MB))).status,
    ).toBe(200);
    await app.stop();
    apps.length = 0;
    app = await boot(bucket, {}, { dir });
    const status = await app.call("GET", `/api/uploads/${s.id}`, { cookie: u.cookie });
    expect(status.json.upload.status).toBe("open");
    expect(status.json.upload.files[0].receivedParts).toEqual([1]);
    expect((await app.put(u.cookie, s.id, s.files[0].id, 2, bigMp3.subarray(5 * MB))).status).toBe(
      200,
    );
    await complete(app, u.cookie, s.id);
    const final = await app.settle(u.cookie, s.id);
    expect(final.status).toBe("complete");
    expect(await listKeys(admin, bucket, "books/")).toEqual(["books/A/Resumed/Part 1.mp3"]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
  });

  it.each(["after_complete_multipart", "before_copy", "after_copy", "after_ledger"])(
    "a crash at %s is finished exactly once by the restart: one ledger row, quota counted once",
    async (point) => {
      const bucket = await newBucket();
      const dir = mkdtempSync(join(tmpdir(), "sb-up-crash-"));
      dirs.push(dir);
      let fired = false;
      let app = await boot(
        bucket,
        {},
        {
          dir,
          fault: async (p) => {
            if (p === point && !fired) {
              fired = true;
              throw new CrashError();
            }
          },
        },
      );
      const lib = app.library("Books", "book", "books/");
      const u = await app.addUser("crash", { maxStorageBytes: 100 * MB });
      app.app.auth.libraries.setGrant({
        libraryId: lib.id,
        userId: u.id,
        role: "listener",
        canUpload: true,
      });
      const buf = fx.tone("crash", { title: "Crash" }, 20);
      const s = await startSession(app, u.cookie, lib.id, [["a.mp3", buf]], {
        author: "C",
        title: "Crashy",
      });
      await app.sendAll(u.cookie, s, [buf]);
      await complete(app, u.cookie, s.id);
      await new Promise((r) => setTimeout(r, 1500));
      expect(fired).toBe(true);
      expect(
        (await app.call("GET", `/api/uploads/${s.id}`, { cookie: u.cookie })).json.upload.status,
      ).toBe("completing");
      await app.stop();
      apps.length = 0;
      app = await boot(bucket, {}, { dir });
      const final = await app.settle(u.cookie, s.id);
      expect(final.status).toBe("complete");
      expect(await listKeys(admin, bucket, "books/")).toEqual(["books/C/Crashy/a.mp3"]);
      expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
      expect(await openMultiparts(admin, bucket)).toBe(0);
      expect(ledgerRows(app)).toEqual([
        { key: "books/C/Crashy/a.mp3", size: buf.length, deleted_at: null },
      ]);
      const me = (await app.call("GET", "/api/me", { cookie: u.cookie })).json;
      expect(me.quota.usedBytes).toBe(buf.length);
    },
  );
});

describe("janitor", () => {
  it("expires an idle session, reaps old orphans only, keeps young ones, and does nothing read-only", async () => {
    const bucket = await newBucket();
    const app = await boot(bucket, { SB_UPLOAD_SESSION_TTL_HOURS: "1" });
    const lib = app.library("Books", "book", "books/");
    const u = await app.addUser("jan", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const s = await startSession(app, u.cookie, lib.id, [["Part 1.mp3", bigMp3]]);
    await app.put(u.cookie, s.id, s.files[0].id, 1, bigMp3.subarray(0, 5 * MB));
    expect(await openMultiparts(admin, bucket)).toBe(1);
    const reserved = () =>
      (
        app.app.uploads.runtime.db.get(
          sql`SELECT COALESCE(SUM(size),0) AS n FROM upload_files f JOIN uploads u ON u.id=f.upload_id WHERE u.status='open'`,
        ) as { n: number }
      ).n;
    expect(reserved()).toBeGreaterThan(0);
    // an orphan multipart and an orphan object nobody knows about
    const { CreateMultipartUploadCommand, PutObjectCommand } = await import("@aws-sdk/client-s3");
    await admin.send(
      new CreateMultipartUploadCommand({ Bucket: bucket, Key: "incoming/ghost/f1" }),
    );
    // Staging-shaped (`<staging><uuid>/<uuid>`): the janitor ignores anything else under incoming/.
    const ghostKey = `incoming/${randomUUID()}/${randomUUID()}`;
    await admin.send(
      new PutObjectCommand({ Bucket: bucket, Key: ghostKey, Body: Buffer.from("x") }),
    );
    // nothing is due yet: young session and young orphans are untouched
    await app.app.uploads.janitor.run({ startup: true });
    expect(await openMultiparts(admin, bucket)).toBe(2);
    expect(await listKeys(admin, bucket, "incoming/")).toContain(ghostKey);
    // three hours later the session has expired and the orphans are old
    const rt = app.app.uploads.runtime;
    const real = rt.now;
    rt.now = () => real() + 3 * 3_600_000;
    await app.app.uploads.janitor.run({ startup: true });
    rt.now = real;
    const after = await app.call("GET", `/api/uploads/${s.id}`, { cookie: u.cookie });
    expect(after.json.upload.status).toBe("expired");
    expect(reserved()).toBe(0);
    const { ListMultipartUploadsCommand } = await import("@aws-sdk/client-s3");
    const left = await admin.send(new ListMultipartUploadsCommand({ Bucket: bucket }));
    expect(left.Uploads ?? []).toEqual([]);
    expect(await listKeys(admin, bucket, "incoming/")).toEqual([]);
    const metrics = await app.app.metrics.registry.metrics();
    expect(metrics).toMatch(/sb_upload_janitor_total\{result="expired"\} 1/);
    expect(metrics).toMatch(/sb_upload_janitor_total\{result="orphan_aborted"\} 1/);
    expect(metrics).toMatch(/sb_upload_janitor_total\{result="orphan_deleted"\} 1/);

    await app.stop(); // croner job names are process-global: one app at a time
    apps.length = 0;
    const ro = await boot(await newBucket(), { SB_S3_READ_ONLY: "true" });
    const base = await ro.totalCalls("uploads");
    await ro.app.uploads.janitor.run({ startup: true });
    expect(await ro.totalCalls("uploads")).toBe(base);
  });

  it("the weekly reconcile frees a deleted library's ledger rows only when the objects are gone", async () => {
    const bucket = await newBucket();
    const app = await boot(bucket);
    const lib = app.library("Books", "book", "books/");
    const root = await app.addUser("root", { admin: true });
    const u = await app.addUser("recon", { maxStorageBytes: 100 * MB });
    app.app.auth.libraries.setGrant({
      libraryId: lib.id,
      userId: u.id,
      role: "listener",
      canUpload: true,
    });
    const buf = fx.tone("rec", { title: "Rec" }, 5);
    await upload(app, u.cookie, lib.id, [["a.mp3", buf]], { author: "R", title: "Rec" });
    const del = await app.call("DELETE", `/api/admin/libraries/${lib.id}`, { cookie: root.cookie });
    expect(del.json.warnings[0]).toMatch(
      /1 uploaded objects \(.*\) stay in the bucket and still count against recon/,
    );
    const used = async () =>
      (await app.call("GET", "/api/me", { cookie: u.cookie })).json.quota.usedBytes as number;
    expect(await used()).toBe(buf.length); // no laundering through library deletion
    expect(await app.app.uploads.janitor.reconcile()).toBe(0); // the object is still there
    expect(await used()).toBe(buf.length);
    await admin.send(new DeleteObjectCommand({ Bucket: bucket, Key: "books/R/Rec/a.mp3" }));
    expect(await app.app.uploads.janitor.reconcile()).toBe(1);
    expect(await used()).toBe(0);
    expect(ledgerRows(app)[0]?.deleted_at).not.toBeNull();
  });
});

describe("deleting uploaded content", () => {
  it("only ledger objects, by uploader / library admin / admin; never pre-existing files", async () => {
    const bucket = await newBucket();
    const app = await boot(bucket);
    const lib = app.library("Books", "book", "books/");
    const root = await app.addUser("root", { admin: true });
    const owner = await app.addUser("owner", { maxStorageBytes: 100 * MB });
    const ladmin = await app.addUser("ladmin");
    const other = await app.addUser("other", { maxStorageBytes: 100 * MB });
    const nobody = await app.addUser("nobody");
    const g = (u: { id: string }, role: "listener" | "library_admin", canUpload = false) =>
      app.app.auth.libraries.setGrant({ libraryId: lib.id, userId: u.id, role, canUpload });
    g(owner, "listener", true);
    g(ladmin, "library_admin");
    g(other, "listener", true);
    await putObject(
      admin,
      bucket,
      "books/Shared/Folder/existing.mp3",
      fx.tone("ex", { title: "Ex" }, 2),
    );
    const mine = fx.tone("mine", { title: "Mine" }, 3);
    const final = await upload(app, owner.cookie, lib.id, [["mine.mp3", mine]], {
      author: "Shared",
      title: "Folder",
    });
    expect(final.status).toBe("complete");
    const group = (await app.call("GET", "/api/uploaded", { cookie: owner.cookie })).json.groups[0];
    expect(group.uploader).toBeUndefined(); // owners do not see an uploader name
    const adminView = (await app.call("GET", "/api/uploaded", { cookie: ladmin.cookie })).json
      .groups[0];
    expect(adminView).toMatchObject({ id: group.id, uploader: { name: "owner" }, canDelete: true });
    for (const c of [other.cookie, nobody.cookie]) {
      expect(
        (await app.call("DELETE", `/api/uploaded/groups/${group.id}`, { cookie: c })).status,
      ).toBe(404);
      expect((await app.call("GET", "/api/uploaded", { cookie: c })).json.groups).toEqual([]);
    }
    expect(
      (
        await app.call("DELETE", `/api/uploaded/objects/${crypto.randomUUID()}`, {
          cookie: root.cookie,
        })
      ).status,
    ).toBe(404);
    const objId = app.app.uploads.runtime.db.get<{ id: string }>(
      sql`SELECT id FROM uploaded_objects LIMIT 1`,
    )?.id as string;
    // the uploader lost can_upload but kept the grant: may still delete
    g(owner, "listener", false);
    const used = async () =>
      (await app.call("GET", "/api/me", { cookie: owner.cookie })).json.quota.usedBytes as number;
    expect(await used()).toBe(mine.length);
    const del = await app.call("DELETE", `/api/uploaded/objects/${objId}`, {
      cookie: owner.cookie,
    });
    expect(del.json).toMatchObject({ deleted: 1, failed: [], freedBytes: mine.length });
    expect(await used()).toBe(0);
    expect(await listKeys(admin, bucket, "books/")).toEqual(["books/Shared/Folder/existing.mp3"]); // survived
    await app.app.scans.idle();
    // a library admin deletes someone else's group
    const again = await upload(app, other.cookie, lib.id, [["more.mp3", mine]], {
      author: "Shared",
      title: "Folder",
    });
    expect(again.status).toBe("complete");
    const gid = (await app.call("GET", "/api/uploaded", { cookie: ladmin.cookie })).json.groups[0]
      .id;
    expect(
      (await app.call("DELETE", `/api/uploaded/groups/${gid}`, { cookie: ladmin.cookie })).json
        .deleted,
    ).toBe(1);
    expect(await listKeys(admin, bucket, "books/")).toEqual(["books/Shared/Folder/existing.mp3"]);
    expect(
      app.app.uploads.runtime.db.get<{ r: string }>(
        sql`SELECT deleted_reason r FROM uploaded_objects WHERE user_id = ${other.id}`,
      )?.r,
    ).toBe("admin");
    // a user who lost the grant cannot delete (the group is invisible)
    const third = await upload(app, other.cookie, lib.id, [["third.mp3", mine]], {
      author: "Shared",
      title: "Folder",
    });
    expect(third.status).toBe("complete");
    app.app.auth.libraries.removeGrant(lib.id, other.id);
    const gid3 = app.app.uploads.runtime.db.get<{ g: string }>(
      sql`SELECT group_id g FROM uploaded_objects WHERE user_id = ${other.id} AND deleted_at IS NULL`,
    )?.g as string;
    expect(
      (await app.call("DELETE", `/api/uploaded/groups/${gid3}`, { cookie: other.cookie })).status,
    ).toBe(404);
    // the existing file is not in the ledger: no route can reach it
    expect(ledgerRows(app).every((r) => !r.key.includes("existing"))).toBe(true);
  });
});

describe("user libraries", () => {
  it("create within the limit, owner is library admin, nothing written, rename, no owner delete, admin delete warns", async () => {
    const bucket = await newBucket();
    const app = await boot(bucket, { SB_USER_LIBRARY_PREFIX: "users/" });
    const root = await app.addUser("root", { admin: true });
    const zero = await app.addUser("zerou");
    const own = await app.addUser("owner", { maxLibraries: 1, maxStorageBytes: 50 * MB });
    const peer = await app.addUser("peer");
    const base = await app.writeCalls("uploads");
    expect(
      (
        await app.call("POST", "/api/libraries", {
          cookie: zero.cookie,
          body: { name: "Nope", kind: "book" },
        })
      ).json.error.code,
    ).toBe("library_limit");
    const meBefore = (await app.call("GET", "/api/me", { cookie: zero.cookie })).json.uploads;
    expect(meBefore).toMatchObject({
      canCreateLibraries: false,
      createUnavailableReason: "no_allowance",
    });
    const made = await app.call("POST", "/api/libraries", {
      cookie: own.cookie,
      body: { name: "Mine", kind: "book" },
    });
    expect(made.status).toBe(201);
    expect(made.json.library).toMatchObject({
      name: "Mine",
      kind: "book",
      role: "library_admin",
      canUpload: true,
      owned: true,
    });
    expect(JSON.stringify(made.json)).not.toMatch(/users\/|prefix|bucket/);
    const row = app.app.uploads.runtime.db.get<{
      prefix: string;
      bucket: string;
      owner_user_id: string;
    }>(sql`SELECT prefix, bucket, owner_user_id FROM libraries WHERE name = 'Mine'`);
    expect(row).toMatchObject({ bucket, owner_user_id: own.id });
    expect(row?.prefix).toBe(`users/${own.id}/${made.json.library.id}/`);
    expect(await listKeys(admin, bucket)).toEqual([]); // nothing was written
    expect(await app.writeCalls("uploads")).toBe(base);
    expect(
      (
        await app.call("POST", "/api/libraries", {
          cookie: own.cookie,
          body: { name: "Second", kind: "book" },
        })
      ).json.error.code,
    ).toBe("library_limit");
    expect(
      (await app.call("GET", "/api/me", { cookie: own.cookie })).json.uploads
        .createUnavailableReason,
    ).toBe("limit_reached");
    const rootMade = await app.call("POST", "/api/libraries", {
      cookie: root.cookie,
      body: { name: "Mine", kind: "book" },
    });
    expect(rootMade.status).toBe(409);
    expect(rootMade.json.error.code).toBe("name_taken");
    expect(
      (await app.call("GET", "/api/libraries", { cookie: peer.cookie })).json.libraries,
    ).toEqual([]);
    const renamed = await app.call("PATCH", `/api/libraries/${made.json.library.id}`, {
      cookie: own.cookie,
      body: { name: "Renamed" },
    });
    expect(renamed.json.library.name).toBe("Renamed");
    expect(
      (
        await app.call("PATCH", `/api/libraries/${made.json.library.id}`, {
          cookie: peer.cookie,
          body: { name: "Hijack" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.call("DELETE", `/api/admin/libraries/${made.json.library.id}`, {
          cookie: own.cookie,
        })
      ).status,
    ).toBe(403);
    // upload into it, then the admin deletes the library: objects stay, ledger stays, a warning says so
    const tone = fx.tone("ul", { title: "UL", artist: "Ar", album: "Al" }, 3);
    const final = await upload(app, own.cookie, made.json.library.id, [["ul.mp3", tone]]);
    expect(final.status).toBe("complete");
    expect(await listKeys(admin, bucket, `users/${own.id}/`)).toHaveLength(1);
    const del = await app.call("DELETE", `/api/admin/libraries/${made.json.library.id}`, {
      cookie: root.cookie,
    });
    expect(del.json.warnings).toHaveLength(1);
    expect(await listKeys(admin, bucket, `users/${own.id}/`)).toHaveLength(1);
    expect(ledgerRows(app)).toHaveLength(1);
    expect((await app.call("GET", "/api/me", { cookie: own.cookie })).json.quota).toMatchObject({
      usedBytes: tone.length,
      ownedLibraries: 0,
    });
    // a user library prefix may not be used by an admin library
    expect(() => app.library("Clash", "book", "users/x/")).toThrow(/user libraries/);
    expect(() => app.library("Clash2", "book", "incoming/x/")).toThrow(/staging/);
  });

  it("user libraries are disabled without SB_USER_LIBRARY_PREFIX", async () => {
    const app = await boot(await newBucket());
    const u = await app.addUser("lonely", { maxLibraries: 3 });
    const r = await app.call("POST", "/api/libraries", {
      cookie: u.cookie,
      body: { name: "X", kind: "book" },
    });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("user_libraries_disabled");
    expect(
      (await app.call("GET", "/api/me", { cookie: u.cookie })).json.uploads.createUnavailableReason,
    ).toBe("not_configured");
  });

  it("read-only media with a separate upload key: members upload into the user-library bucket; media stays untouched", async () => {
    const media = await newBucket();
    const second = await newBucket();
    const app = await boot(media, {
      SB_S3_READ_ONLY: "true",
      SB_USER_LIBRARY_PREFIX: "users/",
      SB_USER_LIBRARY_BUCKET: second,
      // The test container has one root user: it stands in for a key that only reaches `second`.
      SB_UPLOADS_S3_ACCESS_KEY_ID: container.getUsername(),
      SB_UPLOADS_S3_SECRET_ACCESS_KEY: container.getPassword(),
    });
    const root = await app.addUser("rootu", { admin: true });
    const u = await app.addUser("sepkey", { maxLibraries: 1, maxStorageBytes: 50 * MB });
    expect((await app.call("GET", "/api/me", { cookie: u.cookie })).json.uploads).toMatchObject({
      available: true,
      canCreateLibraries: true,
    });
    const made = await app.call("POST", "/api/libraries", {
      cookie: u.cookie,
      body: { name: "Mine", kind: "book" },
    });
    expect(made.status).toBe(201);
    const buf = fx.tone("sk", { title: "Separate Key" }, 5);
    const final = await upload(app, u.cookie, made.json.library.id, [["a.mp3", buf]], {
      author: "S",
      title: "Own Key",
    });
    expect(final.status).toBe("complete");
    expect(await listKeys(admin, media)).toEqual([]);
    expect((await listKeys(admin, second)).filter((k) => k.startsWith("users/"))).toHaveLength(1);
    expect(await listKeys(admin, second, "incoming/")).toEqual([]);
    // A library in the (read-only) media bucket still refuses uploads.
    const books = app.library("Books", "book", "books/");
    const refused = await app.call("POST", "/api/uploads", {
      cookie: root.cookie,
      body: { libraryId: books.id, files: [{ name: "a.mp3", size: 10 }] },
    });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("storage_read_only");
    expect(await listKeys(admin, media)).toEqual([]);
    expect(await app.writeCalls("media")).toBe(0);
  });

  it("a library in a second bucket scans, streams and takes uploads through the registry", async () => {
    const media = await newBucket();
    const second = await newBucket();
    const app = await boot(media, {
      SB_USER_LIBRARY_PREFIX: "users/",
      SB_USER_LIBRARY_BUCKET: second,
      SB_METRICS_TOKEN: "readyz-token",
    });
    const u = await app.addUser("twobuck", { maxLibraries: 1, maxStorageBytes: 50 * MB });
    const made = await app.call("POST", "/api/libraries", {
      cookie: u.cookie,
      body: { name: "Second", kind: "book" },
    });
    expect(made.status).toBe(201);
    const buf = fx.tone("sb", { title: "Second Bucket" }, 5);
    const final = await upload(
      app,
      u.cookie,
      made.json.library.id,
      [
        ["a.mp3", buf],
        ["cover.jpg", fx.coverJpg],
      ],
      { author: "S", title: "Elsewhere" },
    );
    expect(final.status).toBe("complete");
    expect(await listKeys(admin, media)).toEqual([]);
    expect((await listKeys(admin, second)).filter((k) => k.startsWith("users/"))).toHaveLength(2);
    expect(await listKeys(admin, second, "incoming/")).toEqual([]);
    const itemId = final.files[0].itemId as string;
    expect(itemId).toBeTruthy();
    expect(
      (await app.call("GET", `/api/items/${itemId}`, { cookie: u.cookie })).json.title ?? "",
    ).toBeDefined();
    expect(
      (await app.call("GET", `/api/items/${itemId}/stream`, { cookie: u.cookie })).status,
    ).toBe(200);
    const readyz = await app.call("GET", "/readyz", {
      headers: { authorization: "Bearer readyz-token" },
    });
    expect(readyz.json.checks.userLibraries).toMatchObject({ ok: true, required: false });
  });
});

describe("allowances", () => {
  it("invite allowances and can_upload land on the new user; admin PATCH is audited; admins ignore them", async () => {
    const app = await boot(await newBucket());
    const root = await app.addUser("root", { admin: true });
    const lib = app.library("Books", "book", "books/");
    const inv = await app.call("POST", "/api/admin/invites", {
      cookie: root.cookie,
      body: {
        grants: [{ libraryId: lib.id, role: "listener", canUpload: true }],
        maxLibraries: 2,
        maxStorageBytes: 10 * MB,
      },
    });
    expect(inv.status).toBe(201);
    expect(inv.json).toMatchObject({ maxLibraries: 2, maxStorageBytes: 10 * MB });
    const code = String(inv.json.url).split("/").pop();
    const pub = JSON.stringify((await app.call("GET", `/api/invites/${code}`)).json);
    expect(pub).not.toMatch(/maxStorage|maxLibraries|canUpload/);
    const pw = "correct horse battery";
    const acc = await app.call("POST", `/api/invites/${code}/accept`, {
      body: { username: "newbie", password: pw },
    });
    expect(acc.status).toBe(201);
    const cookie = String(acc.headers["set-cookie"]).split(";")[0] as string;
    const me = (await app.call("GET", "/api/me", { cookie })).json;
    expect(me.quota).toMatchObject({
      maxLibraries: 2,
      maxStorageBytes: 10 * MB,
      usedBytes: 0,
      unlimited: false,
    });
    expect(me.libraries[0]).toMatchObject({ canUpload: true, owned: false });
    const adminInv = await app.call("POST", "/api/admin/invites", {
      cookie: root.cookie,
      body: { makeAdmin: true, maxStorageBytes: 5, currentPassword: pw }, // step-up for admin invites
    });
    const acode = String(adminInv.json.url).split("/").pop();
    const a2 = await app.call("POST", `/api/invites/${acode}/accept`, {
      body: { username: "boss", password: pw },
    });
    const ac = String(a2.headers["set-cookie"]).split(";")[0] as string;
    const adminQuota = (await app.call("GET", "/api/me", { cookie: ac })).json.quota;
    expect(adminQuota).toMatchObject({ unlimited: true, maxStorageBytes: null });
    const uid = app.app.auth.users.findByUsername("newbie")?.id;
    const patch = await app.call("PATCH", `/api/admin/users/${uid}`, {
      cookie: root.cookie,
      body: { maxStorageBytes: 20 * MB, maxLibraries: 1 },
    });
    expect(patch.json.user).toMatchObject({
      maxStorageBytes: 20 * MB,
      maxLibraries: 1,
      usedBytes: 0,
      ownedLibraries: 0,
    });
    const audit = (
      await app.call("GET", "/api/admin/audit?action=user.update", { cookie: root.cookie })
    ).json;
    expect(JSON.stringify(audit)).toContain("maxStorageBytes");
    const bad = await app.call("PATCH", `/api/admin/users/${uid}`, {
      cookie: root.cookie,
      body: { maxStorageBytes: -1 },
    });
    expect(bad.status).toBe(400);
  });
});

describe("guard in anger and response hygiene", () => {
  it("buggy writes are refused, counted and leave the bucket unchanged", async () => {
    const bucket = await newBucket();
    const app = await boot(bucket);
    const lib = app.library("Books", "book", "books/");
    await putObject(admin, bucket, "books/keep/me.mp3", Buffer.from("precious"));
    const store = app.app.uploads.runtime.registry.media;
    const before = await listKeys(admin, bucket);
    await expect(store.copyObject("incoming/x", "_system/steal")).rejects.toThrow(
      WriteScopeViolationError,
    );
    await expect(store.copyObject("books/keep/me.mp3", "books/keep/copy.mp3")).rejects.toThrow(
      WriteScopeViolationError,
    );
    await expect(store.copyObject("incoming/x", "elsewhere/y")).rejects.toThrow(
      WriteScopeViolationError,
    );
    await expect(store.delete("_system/backups/x")).rejects.toThrow(WriteScopeViolationError);
    await expect(store.delete("other/prefix/file")).rejects.toThrow(WriteScopeViolationError);
    await expect(store.createMultipart("books/keep/me.mp3", "audio/mpeg")).rejects.toThrow(
      WriteScopeViolationError,
    );
    expect(await listKeys(admin, bucket)).toEqual(before);
    expect(await openMultiparts(admin, bucket)).toBe(0);
    const ops = await app.s3Ops("uploads");
    expect(ops.CopyObject?.refused).toBe(3);
    expect(ops.DeleteObject?.refused).toBe(2);
    expect(ops.CreateMultipartUpload?.refused).toBe(1);
    // a library deleted a moment ago is out of scope at once
    app.app.auth.libraries.delete(lib.id);
    await expect(store.delete("books/keep/me.mp3")).rejects.toThrow(WriteScopeViolationError);
    expect(await listKeys(admin, bucket)).toEqual(before);
  });

  it("every new route sends no-store, and no new response leaks a bucket, key, etag or prefix", async () => {
    const app = await boot(await newBucket(), { SB_USER_LIBRARY_PREFIX: "users/" });
    const root = await app.addUser("root", { admin: true });
    const lib = app.library("Books", "book", "books/");
    const routes = app.app.server.routeTable.filter((r) =>
      /^\/api\/(uploads|uploaded|libraries|admin\/uploads)/.test(r.url),
    );
    expect(routes.length).toBeGreaterThanOrEqual(12);
    const fake = "00000000-0000-0000-0000-000000000000";
    for (const r of routes) {
      const url = r.url.replace(/:fileId|:id|:n/g, (m) => (m === ":n" ? "1" : fake));
      const res = await app.call(r.method as "GET", url, {
        cookie: root.cookie,
        body: r.method === "GET" || r.method === "DELETE" ? undefined : {},
      });
      expect(res.headers["cache-control"], `${r.method} ${r.url}`).toBe("no-store");
    }
    const create = await app.call("POST", "/api/uploads", {
      cookie: root.cookie,
      body: { libraryId: lib.id, files: [{ name: "a.mp3", size: 100 }] },
    });
    const hits = JSON.stringify([
      create.json,
      (await app.call("GET", "/api/uploads", { cookie: root.cookie })).json,
      (await app.call("GET", "/api/me", { cookie: root.cookie })).json,
      (await app.call("GET", "/api/admin/uploads", { cookie: root.cookie })).json,
    ]);
    expect(hits).not.toMatch(/"(key|bucket|etag|prefix|stagingKey|s3UploadId)"|incoming\//i);
    // without the lifecycle: the admin screen says so
    expect(
      (await app.call("GET", "/api/admin/uploads", { cookie: root.cookie })).json,
    ).toMatchObject({ readOnly: false, enabled: true });
  });
});
