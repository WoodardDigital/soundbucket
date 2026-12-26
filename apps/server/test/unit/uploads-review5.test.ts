import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startApp } from "../../src/app.js";
import { hashPassword } from "../../src/auth/password.js";
import { createAuthServices } from "../../src/auth/services.js";
import { ConfigError, loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { libraries, uploadedObjects, uploadFiles, uploads, users } from "../../src/db/schema.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { singleStoreRegistry } from "../../src/storage/registry.js";
import { ReadOnlyViolationError } from "../../src/storage/s3.js";
import { CrashError, createUploads } from "../../src/uploads/index.js";
import { reconcileLedger } from "../../src/uploads/janitor.js";

const DAY = 86_400_000;
const never = new AbortController().signal;

/** An in-memory stand-in for the uploads store that records what was done to it. */
class FakeStore {
  objs = new Map<string, { body: Buffer; modified: Date }>();
  deletes: string[] = [];
  copies: [string, string][] = [];
  calls = 0;
  copyMode: "ok" | "throw_after" | "throw_before" = "ok";
  listPartsImpl: () => Promise<{ partNumber: number; size: number; etag: string }[] | null> =
    async () => [];
  listPartsActive = 0;
  listPartsPeak = 0;
  listPartsCalls = 0;
  put(key: string, body: Buffer, ageMs = 0) {
    this.objs.set(key, { body, modified: new Date(Date.now() - ageMs) });
  }
  async head(key: string) {
    this.calls++;
    const o = this.objs.get(key);
    return o ? { size: o.body.length, metadata: {} } : null;
  }
  async getObject(key: string) {
    this.calls++;
    const o = this.objs.get(key);
    if (!o) throw new Error("no such key");
    return { body: Readable.from([o.body.subarray(0, 16)]) };
  }
  async presignGet(key: string) {
    return `https://s3.test/media/${key}?X-Amz-Signature=1`;
  }
  async listPrefixes() {
    return [];
  }
  async copyObject(src: string, dst: string) {
    this.calls++;
    if (this.copyMode === "throw_before") throw new Error("connection reset");
    const o = this.objs.get(src);
    if (!o) throw new Error("no source");
    this.objs.set(dst, { body: o.body, modified: new Date() });
    this.copies.push([src, dst]);
    if (this.copyMode === "throw_after") throw new Error("response lost");
  }
  async delete(key: string) {
    this.calls++;
    this.deletes.push(key);
    this.objs.delete(key);
  }
  async abortMultipart() {
    this.calls++;
  }
  async completeMultipart() {
    this.calls++;
  }
  async listParts() {
    this.calls++;
    this.listPartsCalls++;
    this.listPartsActive++;
    this.listPartsPeak = Math.max(this.listPartsPeak, this.listPartsActive);
    try {
      return await this.listPartsImpl();
    } finally {
      this.listPartsActive--;
    }
  }
  async *list(prefix: string) {
    for (const [key, o] of [...this.objs]) {
      if (key.startsWith(prefix)) yield { key, size: o.body.length, lastModified: o.modified };
    }
  }
  async listMultipartUploads() {
    return [];
  }
}

const HLS = Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://169.254.169.254/x\n");
const MP3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), Buffer.alloc(64, 1)]);
const okProbe = {
  ok: true as const,
  result: {
    durationMs: 5000,
    bitrate: 1,
    codec: "mp3",
    sampleRate: 44100,
    channels: 2,
    tags: {},
    chapters: [],
    attachedPicStream: null,
  },
};

let dir: string;
let opened: ReturnType<typeof openDatabase>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-r5-"));
  opened = openDatabase(join(dir, "p.db"));
  migrate(opened.db);
});
afterEach(() => {
  vi.restoreAllMocks();
  opened.close();
  rmSync(dir, { recursive: true, force: true });
});

const baseEnv = {
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "a",
  SB_S3_SECRET_ACCESS_KEY: "b",
  SB_SECRET_KEY: "x".repeat(40),
  SB_PUBLIC_URL: "https://sb.example.test",
};

function setup(env: Record<string, string> = {}, fault?: (p: string) => void | Promise<void>) {
  const config = loadConfig({ ...baseEnv, ...env });
  const metrics = createMetrics({ version: "t", dbPath: join(dir, "p.db") });
  const auth = createAuthServices({ db: opened.db, config });
  const store = new FakeStore();
  const probe = vi.fn(async (_url: string, _ext: string) => okProbe as never);
  const up = createUploads({
    db: opened.db,
    config,
    registry: singleStoreRegistry(store) as never,
    auth,
    metrics,
    logger: createSilentLogger(),
    now: Date.now,
    fault,
    scans: { startScoped: () => ({ runId: "r" }), onRunFinished: () => undefined },
    probe: probe as never,
  });
  const user = auth.users.create({ username: "uploader", passwordHash: "x" });
  opened.db
    .update(users)
    .set({ maxStorageBytes: 1024 * 1024 * 1024, maxLibraries: 5 })
    .where(eq(users.id, user.id))
    .run();
  const lib = auth.libraries.create({ name: "L", kind: "book", prefix: "books/" });
  const grant = (role: "listener" | "library_admin", canUpload: boolean) =>
    auth.libraries.setGrant({ libraryId: lib.id, userId: user.id, role, canUpload });
  grant("listener", true);
  const fresh = () =>
    opened.db.select().from(users).where(eq(users.id, user.id)).get() as typeof users.$inferSelect;
  return { config, auth, store, probe, up, user: fresh(), fresh, lib, grant, metrics };
}
type Env = ReturnType<typeof setup>;

/** Start a session with the given files already staged (as if every part had arrived). */
async function stage(
  e: Env,
  files: [string, Buffer][],
  status: "uploaded" | "uploading" = "uploaded",
) {
  const s = await e.up.sessions.create(e.user, {
    libraryId: e.lib.id,
    files: files.map(([name, b]) => ({ name, size: b.length })),
  });
  const rows = opened.db.select().from(uploadFiles).where(eq(uploadFiles.uploadId, s.id)).all();
  for (const r of rows.sort((a, b) => a.idx - b.idx)) {
    const body = (files[r.idx] as [string, Buffer])[1];
    e.store.put(r.stagingKey, body);
    opened.db
      .update(uploadFiles)
      .set({ status, s3UploadId: status === "uploading" ? "mp-id" : null })
      .where(eq(uploadFiles.id, r.id))
      .run();
  }
  return s;
}
const fileRows = (uploadId: string) =>
  opened.db.select().from(uploadFiles).where(eq(uploadFiles.uploadId, uploadId)).all();
const sessionRow = (id: string) =>
  opened.db.select().from(uploads).where(eq(uploads.id, id)).get() as typeof uploads.$inferSelect;

describe("finding 1: bytes a user chose never pick the demuxer or trigger outbound requests", () => {
  it("an HLS playlist named .mp3 is rejected before ffprobe runs; a real header is probed with its extension pinned", async () => {
    const e = setup();
    const s = await stage(e, [
      ["evil.mp3", HLS],
      ["good.mp3", MP3],
    ]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    const [evil, good] = fileRows(s.id).sort((a, b) => a.idx - b.idx);
    expect(evil).toMatchObject({ status: "rejected", rejectCode: "probe_failed" });
    expect(good).toMatchObject({ status: "committed" });
    // ffprobe (the only thing that could fetch URLs) was never pointed at the evil object.
    expect(e.probe).toHaveBeenCalledTimes(1);
    expect(e.probe.mock.calls[0]?.[1]).toBe(".mp3");
    expect(e.store.copies).toHaveLength(1);
    expect(e.store.copies[0]?.[1]).toMatch(/^books\/.*good\.mp3$/);
    expect(e.store.deletes.some((k) => k.endsWith((evil as { id: string }).id))).toBe(true);
  });
});

describe("finding 2: the janitor only touches staging-shaped keys and never media or backups", () => {
  const stagingKey = (prefix = "incoming/") => `${prefix}${randomUUID()}/${randomUUID()}`;

  it("normal staging: old orphans go, unshaped, young and tracked objects stay", async () => {
    const e = setup();
    const orphan = stagingKey();
    const young = stagingKey();
    e.store.put(orphan, Buffer.from("x"), 10 * DAY);
    e.store.put(young, Buffer.from("x"), 1000);
    e.store.put("incoming/readme.txt", Buffer.from("x"), 10 * DAY);
    e.store.put("incoming/a/b/c", Buffer.from("x"), 10 * DAY);
    e.store.put(`incoming/${randomUUID()}/notes.txt`, Buffer.from("x"), 10 * DAY);
    await e.up.janitor.run();
    expect(e.store.deletes).toEqual([orphan]);
  });

  it("overlapping janitor calls share one pass", async () => {
    const e = setup();
    const orphan = stagingKey();
    e.store.put(orphan, Buffer.from("x"), 10 * DAY);
    const a = e.up.janitor.run({ startup: true });
    const b = e.up.janitor.run();
    expect(b).toBe(a);
    await Promise.all([a, b]);
    expect(e.store.deletes).toEqual([orphan]);
    // a later call starts a fresh pass
    const c = e.up.janitor.run();
    expect(c).not.toBe(a);
    await c;
  });

  it("an existing library overlapping staging: nothing in that bucket is deleted", async () => {
    const e = setup();
    opened.db
      .update(libraries)
      .set({ prefix: "incoming/audiobooks/" })
      .where(eq(libraries.id, e.lib.id))
      .run();
    e.store.put(stagingKey(), Buffer.from("x"), 10 * DAY); // shaped like staging, but the bucket is unsafe
    e.store.put("incoming/audiobooks/Book/a.mp3", Buffer.from("x"), 10 * DAY);
    e.store.put(`incoming/audiobooks/${randomUUID()}/${randomUUID()}`, Buffer.from("x"), 10 * DAY);
    await e.up.janitor.run();
    expect(e.store.deletes).toEqual([]);
  });

  it("staging overlapping the backup prefix: nothing is deleted, backups included", async () => {
    const e = setup({ SB_BACKUP_TARGET: "s3" });
    // Defeat config validation to model a bad runtime state: staging inside the backup prefix.
    e.config.uploads.stagingPrefix = "backups/";
    if (e.config.backup.target.kind === "s3") e.config.backup.target.prefix = "backups/";
    e.store.put("backups/soundbucket-2026.tar", Buffer.from("x"), 30 * DAY);
    e.store.put(stagingKey("backups/"), Buffer.from("x"), 30 * DAY);
    await e.up.janitor.run();
    expect(e.store.deletes).toEqual([]);
  });

  it("keys under the user-library root or _system/ are never swept", async () => {
    const e = setup({ SB_UPLOAD_STAGING_PREFIX: "stage/", SB_USER_LIBRARY_PREFIX: "users/" });
    e.store.put(stagingKey("users/"), Buffer.from("x"), 30 * DAY);
    e.store.put(stagingKey("_system/"), Buffer.from("x"), 30 * DAY);
    const orphan = stagingKey("stage/");
    e.store.put(orphan, Buffer.from("x"), 30 * DAY);
    await e.up.janitor.run();
    expect(e.store.deletes).toEqual([orphan]); // only the lookalikes outside staging survive
  });

  it("config: a staging prefix overlapping the backup prefix in a shared bucket is a startup error", () => {
    const env = { ...baseEnv, SB_BACKUP_TARGET: "s3", SB_BACKUP_S3_PREFIX: "backups/" };
    expect(() => loadConfig({ ...env, SB_UPLOAD_STAGING_PREFIX: "backups/" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, SB_UPLOAD_STAGING_PREFIX: "backups/tmp/" })).toThrow(
      /backup prefix/,
    );
    expect(() => loadConfig({ ...env, SB_UPLOAD_STAGING_PREFIX: "incoming/" })).not.toThrow();
  });
});

describe("finding 2b: an existing library overlapping staging stops startup", () => {
  const freePort = () =>
    new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });

  it("refuses to start, naming the library", async () => {
    const data = join(dir, "data");
    const boot = async () =>
      startApp({
        logger: createSilentLogger(),
        probe: async () => ({ ok: true, detail: "fake" }),
        catchUpDelayMs: 3_600_000,
        env: {
          ...baseEnv,
          SB_DATA_DIR: data,
          SB_HOST: "127.0.0.1",
          SB_PORT: String(await freePort()),
          SB_BACKUP_TARGET: "local",
        },
      });
    const first = await boot();
    const lib = first.auth.libraries.create({ name: "Old", kind: "book", prefix: "media/" });
    first.uploads.runtime.db
      .update(libraries)
      .set({ prefix: "incoming/old/" })
      .where(eq(libraries.id, lib.id))
      .run();
    await first.stop();
    await expect(boot()).rejects.toThrow(/overlaps the prefix of "Old"/);
  }, 30_000);
});

describe("finding 3: read-only storage never turns a completing session into a failure", () => {
  it("recover() and enqueue() leave a completing session untouched and make no S3 call", async () => {
    const e = setup();
    const s = await stage(e, [["a.mp3", MP3]], "uploading");
    opened.db.update(uploads).set({ status: "completing" }).where(eq(uploads.id, s.id)).run();
    e.store.calls = 0;
    e.up.runtime.readOnly = true;
    expect(e.up.recover()).toBe(0);
    e.up.committer.enqueue(s.id);
    await e.up.committer.idle();
    expect(e.store.calls).toBe(0);
    expect(sessionRow(s.id).status).toBe("completing");
    expect(fileRows(s.id)[0]?.status).toBe("uploading");
    // Back in write mode the same session finishes.
    e.up.runtime.readOnly = false;
    e.store.listPartsImpl = async () => null; // multipart already completed
    expect(e.up.recover()).toBe(1);
    await e.up.committer.idle();
    expect(sessionRow(s.id).status).toBe("complete");
  });

  it("a ReadOnlyViolationError from the store is not a terminal reject", async () => {
    const e = setup();
    const s = await stage(e, [["a.mp3", MP3]], "uploading");
    e.store.listPartsImpl = async () => {
      throw new ReadOnlyViolationError("ListParts");
    };
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(fileRows(s.id)[0]?.status).toBe("uploading");
    expect(sessionRow(s.id).status).toBe("completing");
  });
});

describe("finding 4: an unexpected error cannot strand a session in completing", () => {
  it("ends the session failed, rejects its files and frees the session slot", async () => {
    const e = setup({ SB_UPLOAD_MAX_SESSIONS_PER_USER: "1" });
    vi.spyOn(e.metrics.uploads.commitDuration, "observe").mockImplementation(() => {
      throw new Error("boom");
    });
    const s = await stage(e, [["a.mp3", MP3]]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(sessionRow(s.id)).toMatchObject({ status: "failed" });
    expect(sessionRow(s.id).error).toContain("boom");
    expect(fileRows(s.id)[0]).toMatchObject({ status: "rejected", rejectCode: "storage_error" });
    // The only slot is free again.
    await expect(
      e.up.sessions.create(e.user, { libraryId: e.lib.id, files: [{ name: "b.mp3", size: 10 }] }),
    ).resolves.toBeTruthy();
  });

  it("a simulated crash still leaves the session completing for the restart to finish", async () => {
    const e = setup({}, (p) => {
      if (p === "before_copy") throw new CrashError("crash");
    });
    const s = await stage(e, [["a.mp3", MP3]]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(sessionRow(s.id).status).toBe("completing");
  });
});

describe("finding 5: the upload right is re-checked after the session starts", () => {
  it("putPart and complete refuse once can_upload is revoked, the role demoted or the grant removed", async () => {
    const e = setup();
    const s = await stage(e, [["a.mp3", MP3]], "uploading");
    const fileId = fileRows(s.id)[0]?.id as string;
    const put = () =>
      e.up.sessions.putPart(e.fresh(), {
        uploadId: s.id,
        fileId,
        n: 1,
        contentLength: null,
        body: Readable.from([]),
        signal: never,
      });
    e.grant("listener", false);
    await expect(put()).rejects.toMatchObject({ status: 403, code: "upload_forbidden" });
    await expect(e.up.sessions.complete(e.fresh(), s.id)).rejects.toMatchObject({
      code: "upload_forbidden",
    });
    e.grant("library_admin", false); // a library admin may upload: past the check (then bad size)
    await expect(put()).rejects.toMatchObject({ code: "bad_part_size" });
    opened.db.run(sql`DELETE FROM library_grants WHERE library_id = ${e.lib.id}`);
    await expect(put()).rejects.toMatchObject({ status: 404 });
    expect(sessionRow(s.id).status).toBe("open");
  });

  it("a revoked grant at publish time rejects the file without a copy", async () => {
    const e = setup();
    const s = await stage(e, [["a.mp3", MP3]]);
    opened.db.update(uploads).set({ status: "completing" }).where(eq(uploads.id, s.id)).run();
    e.grant("listener", false);
    e.up.committer.enqueue(s.id);
    await e.up.committer.idle();
    expect(fileRows(s.id)[0]).toMatchObject({ status: "rejected", rejectCode: "quota_exceeded" });
    expect(e.store.copies).toEqual([]);
    expect(opened.db.select().from(uploadedObjects).all()).toHaveLength(0);
  });
});

describe("finding 6: the ledger reconcile heads the bucket the object was committed to", () => {
  it("frees only rows whose own bucket says the object is gone; unknown buckets are skipped", async () => {
    const e = setup();
    const a = new FakeStore();
    const b = new FakeStore();
    b.put("users/u/Book/a.mp3", Buffer.from("still here"));
    const registry = {
      forBucket: (name: string) => {
        if (name === "a") return a;
        if (name === "b") return b;
        throw new Error("bucket not allowed");
      },
    };
    const row = (key: string, bucket: string | null) =>
      opened.db
        .insert(uploadedObjects)
        .values({
          id: randomUUID(),
          userId: e.user.id,
          libraryId: randomUUID(), // the library is gone
          groupId: "g",
          key,
          size: 1,
          kind: "audio",
          createdAt: 1,
          bucket,
        })
        .run();
    row("users/u/Book/a.mp3", "b"); // exists in b: stays
    row("users/u/Book/gone.mp3", "a"); // missing in a: freed
    row("users/u/Book/nobucket.mp3", null); // legacy/unknown: skipped
    row("users/u/Book/stale.mp3", "removed"); // bucket no longer allowed: skipped
    const errors: unknown[] = [];
    const freed = await reconcileLedger(
      { db: opened.db, registry: registry as never, now: Date.now, onError: (x) => errors.push(x) },
      {},
    );
    expect(freed).toBe(1);
    expect(errors).toHaveLength(1);
    const live = opened.db
      .select({ key: uploadedObjects.key })
      .from(uploadedObjects)
      .where(sql`deleted_at IS NULL`)
      .all()
      .map((r) => r.key)
      .sort();
    expect(live).toEqual([
      "users/u/Book/a.mp3",
      "users/u/Book/nobucket.mp3",
      "users/u/Book/stale.mp3",
    ]);
  });

  it("commit records the bucket on the ledger row", async () => {
    const e = setup();
    const s = await stage(e, [["a.mp3", MP3]]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(opened.db.select().from(uploadedObjects).all()[0]?.bucket).toBe("media");
  });
});

describe("finding 7: a copy whose response failed after it succeeded is still ledgered", () => {
  it("HEADs the final key and carries on when the object is there with the declared size", async () => {
    const e = setup();
    e.store.copyMode = "throw_after";
    const s = await stage(e, [["a.mp3", MP3]]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(fileRows(s.id)[0]).toMatchObject({ status: "committed" });
    expect(opened.db.select().from(uploadedObjects).all()).toHaveLength(1);
  });

  it("rejects when the copy really failed", async () => {
    const e = setup();
    e.store.copyMode = "throw_before";
    const s = await stage(e, [["a.mp3", MP3]]);
    await e.up.sessions.complete(e.user, s.id);
    await e.up.committer.idle();
    expect(fileRows(s.id)[0]).toMatchObject({ status: "rejected", rejectCode: "storage_error" });
    expect(opened.db.select().from(uploadedObjects).all()).toHaveLength(0);
  });
});

describe("finding 8: the status poll does bounded work", () => {
  it("ListParts runs with bounded concurrency and is reused for a moment", async () => {
    const e = setup();
    const files: [string, Buffer][] = Array.from({ length: 12 }, (_, i) => [`f${i}.mp3`, MP3]);
    const s = await stage(e, files, "uploading");
    e.store.listPartsImpl = async () => {
      await new Promise((r) => setTimeout(r, 10));
      return [{ partNumber: 1, size: 1, etag: "e" }];
    };
    const first = await e.up.sessions.get(e.fresh(), s.id);
    expect(first.files.every((f) => f.receivedParts?.[0] === 1)).toBe(true);
    expect(e.store.listPartsPeak).toBeLessThanOrEqual(4);
    expect(e.store.listPartsCalls).toBe(12);
    await e.up.sessions.get(e.fresh(), s.id); // within the cache window
    expect(e.store.listPartsCalls).toBe(12);
  });
});

describe("finding 9: migration 0006 matches the schema", () => {
  it("libraries.owner_user_id is ON DELETE SET NULL and uploaded_objects has a bucket column", () => {
    const fks = opened.sqlite.prepare("PRAGMA foreign_key_list(libraries)").all() as {
      from: string;
      table: string;
      on_delete: string;
    }[];
    const owner = fks.find((f) => f.from === "owner_user_id");
    expect(owner).toMatchObject({ table: "users", on_delete: "SET NULL" });
    const cols = opened.sqlite.prepare("PRAGMA table_info(uploaded_objects)").all() as {
      name: string;
    }[];
    expect(cols.map((c) => c.name)).toContain("bucket");
  });

  it("hard-deleting a user who owns a library leaves the library with no owner", () => {
    const e = setup();
    const owned = e.auth.libraries.create({ name: "Mine", kind: "book", prefix: "mine/" });
    opened.sqlite
      .prepare("UPDATE libraries SET owner_user_id = ? WHERE id = ?")
      .run(e.user.id, owned.id);
    opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(e.user.id);
    const row = opened.sqlite
      .prepare("SELECT owner_user_id FROM libraries WHERE id = ?")
      .get(owned.id);
    expect(row).toEqual({ owner_user_id: null });
  });
});

describe("finding 10: a part PUT without Content-Length is refused and the connection closed", () => {
  it("answers 400 bad_part_size with Connection: close for a chunked body", async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const { port: p } = s.address() as { port: number };
        s.close(() => resolve(p));
      });
    });
    const app = await startApp({
      logger: createSilentLogger(),
      probe: async () => ({ ok: true, detail: "fake" }),
      catchUpDelayMs: 3_600_000,
      env: {
        ...baseEnv,
        SB_DATA_DIR: join(dir, "data2"),
        SB_HOST: "127.0.0.1",
        SB_PORT: String(port),
        SB_BACKUP_TARGET: "local",
        SB_REQUIRE_TOTP: "none",
      },
    });
    try {
      app.auth.users.create({
        username: "chunky",
        passwordHash: await hashPassword("correct horse battery"),
      });
      const login = await app.server.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { origin: baseEnv.SB_PUBLIC_URL, "content-type": "application/json" },
        payload: JSON.stringify({ username: "chunky", password: "correct horse battery" }),
      });
      const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
      const result = await new Promise<{
        status: number;
        connection?: string;
        code?: string;
        closed: boolean;
      }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "PUT",
            path: `/api/uploads/${randomUUID()}/files/${randomUUID()}/parts/1`,
            headers: {
              origin: baseEnv.SB_PUBLIC_URL,
              cookie,
              "content-type": "application/octet-stream",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (c) => {
              body += c;
            });
            res.on("close", () =>
              resolve({
                status: res.statusCode ?? 0,
                connection: String(res.headers.connection ?? ""),
                code: JSON.parse(body || "{}").error?.code,
                closed: true,
              }),
            );
          },
        );
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return; // hung up on us: fine
          reject(err);
        });
        req.write(Buffer.alloc(1024));
      });
      expect(result).toMatchObject({ status: 400, code: "bad_part_size", connection: "close" });
    } finally {
      await app.stop();
    }
  }, 30_000);
});
