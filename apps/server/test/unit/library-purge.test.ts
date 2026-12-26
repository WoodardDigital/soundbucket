import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthServices } from "../../src/auth/services.js";
import { loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { libraries, type User, uploadedObjects, users } from "../../src/db/schema.js";
import { libraryPurgeRoutes } from "../../src/http/routes/library-purge.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { singleStoreRegistry } from "../../src/storage/registry.js";
import { assertWriteInScope, type WriteScopeResolver } from "../../src/storage/write-scope.js";
import { createUploads } from "../../src/uploads/index.js";
import { usedBytes } from "../../src/uploads/quota.js";

/** In-memory bucket that records every call. `list` must never be used by a purge. */
class FakeStore {
  objs = new Map<string, number>();
  calls: string[] = [];
  batches: string[][] = [];
  failKeys = new Set<string>();
  throwRequest = 0;
  readOnly = false;
  put(key: string, size: number) {
    this.objs.set(key, size);
  }
  async deleteObjects(keys: string[]) {
    this.calls.push("deleteObjects");
    this.batches.push(keys);
    if (this.throwRequest > 0) {
      this.throwRequest--;
      throw new Error("connection reset");
    }
    const deleted: string[] = [];
    const errors: { key: string; code: string }[] = [];
    for (const k of keys) {
      if (this.failKeys.has(k)) errors.push({ key: k, code: "InternalError" });
      else {
        this.objs.delete(k);
        deleted.push(k);
      }
    }
    return { deleted, errors };
  }
  async delete(key: string) {
    this.calls.push(`delete ${key}`);
  }
  // biome-ignore lint/correctness/useYield: a purge must never list the bucket
  async *list(): AsyncGenerator<never> {
    this.calls.push("list");
    throw new Error("a purge must not list the bucket");
  }
}

let dir: string;
let opened: ReturnType<typeof openDatabase>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-purge-"));
  opened = openDatabase(join(dir, "p.db"));
  migrate(opened.db);
});
afterEach(() => {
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

function setup(env: Record<string, string> = {}) {
  const config = loadConfig({ ...baseEnv, ...env });
  const metrics = createMetrics({ version: "t", dbPath: join(dir, "p.db") });
  const auth = createAuthServices({ db: opened.db, config });
  const store = new FakeStore();
  const up = createUploads({
    db: opened.db,
    config,
    registry: singleStoreRegistry(store) as never,
    auth,
    metrics,
    logger: createSilentLogger(),
    now: Date.now,
    scans: { startScoped: () => ({ runId: "r" }), onRunFinished: () => undefined },
    probe: (async () => ({ ok: false })) as never,
    purgeRetryDelayMs: 0,
  });
  const admin = auth.users.create({ username: "root", passwordHash: "x", isAdmin: true });
  const ben = auth.users.create({ username: "ben", passwordHash: "x" });
  const eve = auth.users.create({ username: "eve", passwordHash: "x" });
  const lib = auth.libraries.create({ name: "Shelf", kind: "book", prefix: "shelf/" });
  const file = (libraryId: string, key: string, size: number) =>
    opened.db.run(
      sql`INSERT INTO files (id, library_id, key, size, first_seen_at) VALUES (${randomUUID()}, ${libraryId}, ${key}, ${size}, 1)`,
    );
  const ledger = (libraryId: string, userId: string, key: string, size: number) =>
    opened.db
      .insert(uploadedObjects)
      .values({
        id: randomUUID(),
        userId,
        libraryId,
        groupId: "g",
        key,
        size,
        kind: "audio",
        createdAt: 1,
      })
      .run();
  const count = (q: string) => (opened.sqlite.prepare(q).get() as { n: number }).n;
  const actions = () => auth.audit.list({ limit: 50 }).events.map((e) => e.action);
  return { config, auth, store, up, admin, ben, eve, lib, file, ledger, count, actions };
}
type Env = ReturnType<typeof setup>;

const status = (fn: () => unknown): { status: number; code: string } | null => {
  try {
    fn();
  } catch (e) {
    const x = e as { status: number; code: string };
    return { status: x.status, code: x.code };
  }
  return null;
};

async function settle(e: Env) {
  await e.up.purge.idle();
}

describe("what the delete prompt offers", () => {
  it("offers purge with the known object count and size when storage is writable", () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 100);
    e.file(e.lib.id, "shelf/b.m4b", 50);
    e.ledger(e.lib.id, e.ben.id, "shelf/b.m4b", 50); // same key as a files row: counted once
    e.ledger(e.lib.id, e.ben.id, "shelf/c.mp3", 7);
    const d = e.up.purge.describe(e.admin, e.lib.id);
    expect(d.purge).toMatchObject({ available: true, reason: null, objects: 3, bytes: 157 });
    expect(e.store.calls).toEqual([]); // describing never touches the bucket
  });

  it("is not offered when storage is read-only, and says why", () => {
    const e = setup({ SB_S3_READ_ONLY: "true" });
    e.file(e.lib.id, "shelf/a.m4b", 100);
    expect(e.up.purge.describe(e.admin, e.lib.id).purge).toMatchObject({
      available: false,
      reason: "read_only",
    });
    expect(status(() => e.up.purge.start(e.admin, e.lib.id))).toEqual({
      status: 409,
      code: "storage_read_only",
    });
    expect(e.store.calls).toEqual([]);
    expect(e.count("SELECT count(*) n FROM library_purges")).toBe(0);
  });

  it("is not offered when the location is outside any write scope (staging, _system)", () => {
    const e = setup();
    // Legacy rows that predate the reserved prefixes: inserted directly, as the API would refuse them.
    const now = Date.now();
    for (const [id, prefix] of [
      ["s1", "incoming/x/"],
      ["s2", "_system/lib/"],
    ] as const) {
      opened.db
        .insert(libraries)
        .values({ id, name: id, kind: "book", prefix, createdAt: now, updatedAt: now })
        .run();
      expect(e.up.purge.describe(e.admin, id).purge).toMatchObject({
        available: false,
        reason: "not_writable",
      });
      expect(status(() => e.up.purge.start(e.admin, id))?.code).toBe("purge_not_writable");
    }
    expect(e.store.calls).toEqual([]);
  });
});

describe("overlap refusal", () => {
  it("refuses a library whose prefix contains or sits inside another library's", () => {
    const e = setup();
    // Creation refuses overlap, so this models a row from before that rule.
    const now = Date.now();
    const inner = opened.db
      .insert(libraries)
      .values({
        id: "inner",
        name: "Inner",
        kind: "book",
        prefix: "shelf/inner/",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    e.file(inner.id, "shelf/inner/a.m4b", 1);
    e.file(e.lib.id, "shelf/inner/a.m4b", 1);
    for (const l of [e.lib, inner]) {
      expect(e.up.purge.describe(e.admin, l.id).purge).toMatchObject({
        available: false,
        reason: "overlap",
      });
      expect(status(() => e.up.purge.start(e.admin, l.id))).toEqual({
        status: 409,
        code: "purge_prefix_overlap",
      });
    }
    expect(e.store.calls).toEqual([]);
    expect(e.count("SELECT count(*) n FROM files")).toBe(2);
  });

  it("refuses a prefix that overlaps the backups prefix in the media bucket", () => {
    const e = setup({
      SB_BACKUP_TARGET: "s3",
      SB_BACKUP_S3_PREFIX: "bk/",
    });
    const now = Date.now();
    opened.db
      .insert(libraries)
      .values({
        id: "b1",
        name: "Bk",
        kind: "book",
        prefix: "bk/lib/",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    expect(status(() => e.up.purge.start(e.admin, "b1"))?.code).toBe("purge_not_writable");
    expect(e.store.calls).toEqual([]);
  });
});

describe("only known keys, only under the prefix", () => {
  it("deletes the files rows and live ledger keys, and nothing else", async () => {
    const e = setup();
    // Known: two files rows, one ledger-only key.
    e.file(e.lib.id, "shelf/a.m4b", 100);
    e.file(e.lib.id, "shelf/b.m4b", 50);
    e.ledger(e.lib.id, e.ben.id, "shelf/c.mp3", 7);
    // A ledger row already deleted is not known any more.
    opened.db
      .insert(uploadedObjects)
      .values({
        id: randomUUID(),
        userId: e.ben.id,
        libraryId: e.lib.id,
        groupId: "g",
        key: "shelf/old.mp3",
        size: 9,
        kind: "audio",
        createdAt: 1,
        deletedAt: 2,
        deletedReason: "user",
      })
      .run();
    // Rows whose key is outside the prefix (corrupt or hand-edited): never deleted.
    e.file(e.lib.id, "other/escape.m4b", 11);
    e.file(e.lib.id, "shelf/../other/x.m4b", 12);
    // Objects in the bucket that SoundBucket has no row for.
    for (const [k, s] of [
      ["shelf/a.m4b", 100],
      ["shelf/b.m4b", 50],
      ["shelf/c.mp3", 7],
      ["shelf/unknown.mp3", 3], // under the prefix but unknown: stays
      ["shelf/old.mp3", 9], // ledger says deleted: stays
      ["other/escape.m4b", 11],
      ["_system/db", 1],
      ["incoming/u/f", 1],
    ] as const)
      e.store.put(k, s);

    const offer = e.up.purge.describe(e.admin, e.lib.id).purge;
    expect(offer).toMatchObject({ objects: 3, bytes: 157, skipped: 2 });
    const p = e.up.purge.start(e.admin, e.lib.id);
    expect(p).toMatchObject({ state: "running", total: { objects: 3, bytes: 157 } });
    await settle(e);

    expect([...e.store.objs.keys()].sort()).toEqual([
      "_system/db",
      "incoming/u/f",
      "other/escape.m4b",
      "shelf/old.mp3",
      "shelf/unknown.mp3",
    ]);
    expect(e.store.batches.flat().sort()).toEqual(["shelf/a.m4b", "shelf/b.m4b", "shelf/c.mp3"]);
    expect(e.store.calls).not.toContain("list");
    expect(e.store.calls.filter((c) => c.startsWith("delete "))).toEqual([]);
    // Success: the library and its rows are gone, and the job says so.
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
    expect(e.count("SELECT count(*) n FROM library_purges")).toBe(0);
    expect(e.up.purge.job(e.admin, p.jobId)).toMatchObject({
      state: "done",
      deleted: { objects: 3, bytes: 157 },
      remaining: { objects: 0, bytes: 0 },
    });
  });

  it("deletes in batches of at most 1000 keys", async () => {
    const e = setup();
    for (let i = 0; i < 2300; i++) e.file(e.lib.id, `shelf/f${i}`, 1);
    await (async () => {
      e.up.purge.start(e.admin, e.lib.id);
      await settle(e);
    })();
    expect(e.store.batches.map((b) => b.length)).toEqual([1000, 1000, 300]);
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
  });
});

describe("partial failure, purge_failed and retry", () => {
  it("keeps the library as purge_failed with what is left, then a retry finishes it", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 100);
    e.file(e.lib.id, "shelf/b.m4b", 50);
    e.ledger(e.lib.id, e.ben.id, "shelf/b.m4b", 50);
    e.store.put("shelf/a.m4b", 100);
    e.store.put("shelf/b.m4b", 50);
    e.store.failKeys.add("shelf/b.m4b");

    const first = e.up.purge.start(e.admin, e.lib.id);
    await settle(e);
    expect(e.auth.libraries.get(e.lib.id)).toBeDefined();
    expect(e.up.purge.job(e.admin, first.jobId)).toMatchObject({
      state: "purge_failed",
      deleted: { objects: 1, bytes: 100 },
      remaining: { objects: 1, bytes: 50 },
      failedObjects: 1,
      error: "storage_refused_some_objects",
    });
    expect(e.up.purge.states().get(e.lib.id)).toMatchObject({ state: "purge_failed" });
    // Retries happened (3 attempts: the full batch, then only the failing key twice).
    expect(e.store.batches.map((b) => b.length)).toEqual([2, 1, 1]);
    // Rows go only with their objects: a's row is gone, b's row and ledger entry remain.
    expect(e.count("SELECT count(*) n FROM files WHERE key = 'shelf/a.m4b'")).toBe(0);
    expect(e.count("SELECT count(*) n FROM files WHERE key = 'shelf/b.m4b'")).toBe(1);
    expect(e.count("SELECT count(*) n FROM uploaded_objects WHERE deleted_at IS NULL")).toBe(1);
    expect(e.actions()).toContain("library.purge_failed");
    expect(e.actions()).not.toContain("library.purge");

    // Retry: only what is left is attempted.
    e.store.failKeys.clear();
    e.store.batches.length = 0;
    const retry = e.up.purge.start(e.admin, e.lib.id);
    expect(retry.total).toEqual({ objects: 1, bytes: 50 });
    await settle(e);
    expect(e.store.batches).toEqual([["shelf/b.m4b"]]);
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
    expect(e.store.objs.size).toBe(0);
    expect(e.actions()).toContain("library.purge");
  });

  it("retries a whole failed request and succeeds without leaving purge_failed behind", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 1);
    e.store.put("shelf/a.m4b", 1);
    e.store.throwRequest = 2; // two network errors, the third attempt works
    e.up.purge.start(e.admin, e.lib.id);
    await settle(e);
    expect(e.store.batches).toHaveLength(3);
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
  });

  it("a request that keeps failing ends as purge_failed with nothing deleted", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 1);
    e.store.put("shelf/a.m4b", 1);
    e.store.throwRequest = 99;
    const p = e.up.purge.start(e.admin, e.lib.id);
    await settle(e);
    expect(e.up.purge.job(e.admin, p.jobId)).toMatchObject({
      state: "purge_failed",
      error: "storage_error",
      remaining: { objects: 1, bytes: 1 },
    });
    expect(e.store.objs.size).toBe(1);
    expect(e.count("SELECT count(*) n FROM files")).toBe(1);
  });

  it("a purge interrupted by a restart comes back as purge_failed", () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 1);
    opened.db.run(
      sql`INSERT INTO library_purges (library_id, job_id, status, total_objects, total_bytes, started_at, updated_at) VALUES (${e.lib.id}, 'j', 'running', 1, 1, 1, 1)`,
    );
    expect(e.up.recover()).toBe(0);
    expect(e.up.purge.states().get(e.lib.id)).toMatchObject({
      state: "purge_failed",
      error: "interrupted",
    });
  });
});

describe("quota, audit and read-only", () => {
  it("releases purged uploaded bytes from the owner's usage", async () => {
    const e = setup();
    opened.db.update(users).set({ maxStorageBytes: 1000 }).where(eq(users.id, e.ben.id)).run();
    e.ledger(e.lib.id, e.ben.id, "shelf/a.mp3", 300);
    e.ledger(e.lib.id, e.ben.id, "shelf/b.mp3", 200);
    e.ledger(e.lib.id, e.eve.id, "shelf/c.mp3", 40);
    const other = e.auth.libraries.create({ name: "Other", kind: "book", prefix: "other/" });
    e.ledger(other.id, e.ben.id, "other/z.mp3", 25);
    for (const k of ["a", "b", "c"]) e.store.put(`shelf/${k}.mp3`, 1);
    expect(usedBytes(opened.db, e.ben.id)).toBe(525);
    e.up.purge.start(e.admin, e.lib.id);
    await settle(e);
    expect(usedBytes(opened.db, e.ben.id)).toBe(25); // only the other library's bytes still count
    expect(usedBytes(opened.db, e.eve.id)).toBe(0);
    const reasons = opened.db.select().from(uploadedObjects).all();
    expect(reasons.filter((r) => r.libraryId === e.lib.id).every((r) => r.deletedAt !== null)).toBe(
      true,
    );
  });

  it("records who purged which library and the counts, without keys", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 100);
    e.store.put("shelf/a.m4b", 100);
    const p = e.up.purge.start(e.admin, e.lib.id);
    await settle(e);
    const ev = e.auth.audit.list({ action: "library.purge" }).events[0];
    expect(ev?.actorUserId).toBe(e.admin.id);
    expect(ev?.details).toEqual({
      libraryId: e.lib.id,
      name: "Shelf",
      userOwned: false,
      objects: 1,
      bytes: 100,
      jobId: p.jobId,
    });
    expect(JSON.stringify(ev?.details)).not.toContain("shelf/a.m4b");
  });

  it("refuses a second purge while one is running", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 1);
    e.up.purge.start(e.admin, e.lib.id);
    expect(status(() => e.up.purge.start(e.admin, e.lib.id))?.code).toBe("purge_in_progress");
    await settle(e);
  });
});

describe("permissions", () => {
  const own = (e: Env, user: User) =>
    opened.db
      .update(libraries)
      .set({ ownerUserId: user.id })
      .where(eq(libraries.id, e.lib.id))
      .run();

  it("404 for a user with no access, 403 for a listener, even for describe and job", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 1);
    expect(status(() => e.up.purge.describe(e.eve, e.lib.id))).toEqual({
      status: 404,
      code: "not_found",
    });
    expect(status(() => e.up.purge.start(e.eve, e.lib.id))?.status).toBe(404);
    e.auth.libraries.setGrant({ libraryId: e.lib.id, userId: e.eve.id, role: "listener" });
    expect(status(() => e.up.purge.start(e.eve, e.lib.id))).toEqual({
      status: 403,
      code: "purge_forbidden",
    });
    e.auth.libraries.setGrant({ libraryId: e.lib.id, userId: e.eve.id, role: "library_admin" });
    expect(status(() => e.up.purge.start(e.eve, e.lib.id))?.status).toBe(403); // library admin is not owner
    expect(status(() => e.up.purge.start(e.admin, "missing"))?.status).toBe(404);
    expect(e.store.calls).toEqual([]);

    const p = e.up.purge.start(e.admin, e.lib.id);
    expect(status(() => e.up.purge.job(e.eve, p.jobId))?.status).toBe(404);
    await settle(e);
  });

  it("lets the owner purge their own library, and not someone else's", async () => {
    const e = setup();
    own(e, e.ben);
    e.file(e.lib.id, "shelf/a.m4b", 1);
    e.store.put("shelf/a.m4b", 1);
    e.auth.libraries.setGrant({ libraryId: e.lib.id, userId: e.ben.id, role: "library_admin" });
    expect(status(() => e.up.purge.start(e.eve, e.lib.id))?.status).toBe(404);
    const p = e.up.purge.start(e.ben, e.lib.id);
    expect(e.up.purge.job(e.ben, p.jobId).jobId).toBe(p.jobId);
    await settle(e);
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
    const ev = e.auth.audit.list({ action: "library.purge" }).events[0];
    expect(ev).toMatchObject({ actorUserId: e.ben.id });
    expect(ev?.details).toMatchObject({ userOwned: true });
  });
});

describe("Drive libraries: purge is never offered, and DELETE goes through Drive", () => {
  /** A Drive library row. The schema's triggers require an owner and a credential. */
  function driveLib(id: string, owner: User, prefix = `drive/${id}/`): string {
    opened.sqlite
      .prepare(
        "INSERT INTO drive_credentials (id, user_id, mode, label, scope_level, status, created_at, updated_at) VALUES (?, ?, 'byo', 'Mine', 'file', 'connected', 1, 1)",
      )
      .run(`cred-${id}`, owner.id);
    opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, owner_user_id, storage_type, credential_id, created_at, updated_at) VALUES (?, ?, 'book', ?, ?, 'gdrive', ?, 1, 1)",
      )
      .run(id, id, prefix, owner.id, `cred-${id}`);
    return id;
  }

  /** The purge routes on a bare Fastify app: the actor is set as the auth hook would set it. */
  async function routes(e: Env, actor: User, drive?: unknown) {
    const app = Fastify();
    const audits: unknown[] = [];
    app.addHook("onRequest", async (req) => {
      (req as unknown as { auth: unknown }).auth = { user: actor };
    });
    app.setErrorHandler((err, _req, reply) => {
      const x = err as { status?: number; code?: string; message: string };
      if (x.status === undefined) throw err;
      return reply.code(x.status).send({ error: { code: x.code, message: x.message } });
    });
    libraryPurgeRoutes(
      app as never,
      { svc: e.auth, audit: (_req: unknown, input: unknown) => audits.push(input) } as never,
      e.up,
      drive as never,
    );
    await app.ready();
    return { app, audits };
  }

  it("a purge of a Drive library is refused as not_writable, and nothing is deleted", async () => {
    const e = setup();
    const g = driveLib("gd1", e.ben);
    e.file(g, "drive/gd1/a.m4b", 10);
    e.store.put("drive/gd1/a.m4b", 10);
    const { app } = await routes(e, e.admin);
    try {
      const r = await app.inject({ method: "POST", url: `/api/libraries/${g}/purge` });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("purge_not_writable");
    } finally {
      await app.close();
    }
    expect(e.up.purge.describe(e.admin, g).purge).toMatchObject({
      available: false,
      reason: "not_writable",
    });
    expect(e.store.calls).toEqual([]);
    expect(e.store.objs.size).toBe(1);
    expect(e.auth.libraries.get(g)).toBeDefined();
    expect(e.count("SELECT count(*) n FROM files")).toBe(1);
  });

  it("checks an optional confirmName against the library's current name", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 10);
    e.store.put("shelf/a.m4b", 10);
    const { app } = await routes(e, e.admin);
    try {
      const url = `/api/libraries/${e.lib.id}/purge`;
      for (const wrong of ["shelf", "Shelf ", "SHELF", ""]) {
        const r = await app.inject({ method: "POST", url, payload: { confirmName: wrong } });
        expect([r.statusCode, r.json().error.code]).toEqual([400, "confirm_name_mismatch"]);
      }
      expect(e.store.calls).toEqual([]);
      expect(e.count("SELECT count(*) n FROM library_purges")).toBe(0);
      const ok = await app.inject({ method: "POST", url, payload: { confirmName: "Shelf" } });
      expect(ok.statusCode).toBe(202);
    } finally {
      await app.close();
    }
    await settle(e);
  });

  it("still purges with no body at all (the released Android app)", async () => {
    const e = setup();
    e.file(e.lib.id, "shelf/a.m4b", 10);
    e.store.put("shelf/a.m4b", 10);
    const { app } = await routes(e, e.admin);
    try {
      const r = await app.inject({ method: "POST", url: `/api/libraries/${e.lib.id}/purge` });
      expect(r.statusCode).toBe(202);
    } finally {
      await app.close();
    }
    await settle(e);
  });

  it("DELETE of a Drive library calls the Drive service, returns 204 and is audited", async () => {
    const e = setup();
    const g = driveLib("gd2", e.ben);
    const remove = vi.fn((_user: unknown, id: string) => ({ id }));
    const { app, audits } = await routes(e, e.ben, { libraries: { delete: remove } });
    try {
      const r = await app.inject({ method: "DELETE", url: `/api/libraries/${g}` });
      expect(r.statusCode).toBe(204);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]?.[1]).toBe(g);
      expect(audits).toEqual([
        { action: "library.delete", details: { libraryId: g, storageType: "gdrive" } },
      ]);
    } finally {
      await app.close();
    }
    expect(e.store.calls).toEqual([]);
  });

  it("DELETE of a Drive library with no Drive service is 409 drive_disabled and removes nothing", async () => {
    const e = setup();
    const g = driveLib("gd3", e.ben);
    const { app, audits } = await routes(e, e.ben);
    try {
      const r = await app.inject({ method: "DELETE", url: `/api/libraries/${g}` });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("drive_disabled");
    } finally {
      await app.close();
    }
    expect(e.auth.libraries.get(g)).toBeDefined();
    expect(audits).toEqual([]);
  });

  it("an S3 library whose prefix overlaps a Drive library's prefix is not blocked by it", async () => {
    const e = setup();
    // Inside the S3 library's shelf/ prefix: an overlap that only the Drive row would cause.
    driveLib("gd4", e.ben, "shelf/drive/");
    expect(e.up.purge.describe(e.admin, e.lib.id).purge).toMatchObject({
      available: true,
      reason: null,
    });
    expect(status(() => e.up.purge.start(e.admin, e.lib.id))).toBeNull();
    await settle(e);
    expect(e.auth.libraries.get(e.lib.id)).toBeUndefined();
    expect(e.auth.libraries.get("gd4")).toBeDefined();
  });
});

describe("the write-scope guard for DeleteObjects", () => {
  const scope: WriteScopeResolver = {
    isAllowedBucket: (b) => b === "media",
    stagingPrefix: "incoming/",
    libraryPrefixes: () => ["books/"],
    allLibraryPrefixes: () => ["books/", "pods/"],
  };
  const del =
    (...keys: string[]) =>
    () =>
      assertWriteInScope(
        "DeleteObjectsCommand",
        { Bucket: "media", Delete: { Objects: keys.map((Key) => ({ Key })) } },
        scope,
      );

  it("allows a batch of library keys, podcast libraries included", () => {
    expect(del("books/a", "pods/b")).not.toThrow();
  });

  it("refuses a batch with one key outside every library prefix, staging or _system", () => {
    expect(del("books/a", "other/b")).toThrow(/outside every library prefix/);
    expect(del("incoming/x")).toThrow();
    expect(del("_system/x")).toThrow(/_system/);
    expect(del("books/../other")).toThrow();
    expect(del()).toThrow(/batch size/);
    expect(del(...Array.from({ length: 1001 }, (_, i) => `books/${i}`))).toThrow(/batch size/);
  });

  it("refuses versioned deletes, other buckets and a missing resolver prefix list", () => {
    expect(() =>
      assertWriteInScope(
        "DeleteObjectsCommand",
        { Bucket: "media", Delete: { Objects: [{ Key: "books/a", VersionId: "v" }] } },
        scope,
      ),
    ).toThrow(/versioned/);
    expect(() =>
      assertWriteInScope(
        "DeleteObjectsCommand",
        { Bucket: "elsewhere", Delete: { Objects: [{ Key: "books/a" }] } },
        scope,
      ),
    ).toThrow(/bucket/);
    expect(() =>
      assertWriteInScope(
        "DeleteObjectsCommand",
        { Bucket: "media", Delete: { Objects: [{ Key: "pods/a" }] } },
        { ...scope, allLibraryPrefixes: undefined },
      ),
    ).toThrow(/outside every library prefix/);
  });
});
