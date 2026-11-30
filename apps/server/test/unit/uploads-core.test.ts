import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createS3Client, READ_ONLY_ALLOWLIST } from "../../src/storage/s3.js";
import {
  assertWriteInScope,
  type WriteScopeResolver,
  WriteScopeViolationError,
} from "../../src/storage/write-scope.js";
import { KeyedMutex, UploadLimiter } from "../../src/uploads/limiter.js";
import { canUpload } from "../../src/uploads/permissions.js";
import {
  checkCommit,
  checkStart,
  ownedLibraries,
  reservedBytes,
  usedBytes,
} from "../../src/uploads/quota.js";

describe("write-scope guard (table driven)", () => {
  const libs = new Map<string, string[]>([
    ["media", ["books/", "users/u1/l1/"]],
    ["other", ["music/"]],
  ]);
  const scope: WriteScopeResolver = {
    isAllowedBucket: (b) => libs.has(b),
    stagingPrefix: "incoming/",
    libraryPrefixes: (b) => libs.get(b) ?? [],
  };
  const ok = (cmd: string, input: Record<string, string>) =>
    expect(() => assertWriteInScope(cmd, { Bucket: "media", ...input }, scope)).not.toThrow();
  const refused = (cmd: string, input: Record<string, string>) =>
    expect(() => assertWriteInScope(cmd, { Bucket: "media", ...input }, scope)).toThrow(
      WriteScopeViolationError,
    );

  it("staging: multipart commands are allowed only under the staging prefix", () => {
    for (const c of [
      "CreateMultipartUploadCommand",
      "UploadPartCommand",
      "CompleteMultipartUploadCommand",
      "AbortMultipartUploadCommand",
    ]) {
      ok(c, { Key: "incoming/u/f" });
      refused(c, { Key: "books/a/b.mp3" });
      refused(c, { Key: "_system/backups/x" });
      refused(c, { Key: "incoming" });
    }
  });

  it("CopyObject: out of staging, into a library of the same bucket only", () => {
    ok("CopyObjectCommand", { Key: "books/A/B/c.mp3", CopySource: "media/incoming/u/f" });
    ok("CopyObjectCommand", { Key: "books/A/B/c.mp3", CopySource: "/media/incoming/u%2Ff" });
    refused("CopyObjectCommand", { Key: "books/b", CopySource: "media/books/a" }); // out of a library
    refused("CopyObjectCommand", { Key: "incoming/x", CopySource: "media/incoming/y" }); // into staging
    refused("CopyObjectCommand", { Key: "_system/x", CopySource: "media/incoming/y" });
    refused("CopyObjectCommand", { Key: "elsewhere/x", CopySource: "media/incoming/y" });
    refused("CopyObjectCommand", { Key: "books/x", CopySource: "other/incoming/y" }); // another bucket
    refused("CopyObjectCommand", { Key: "books/x", CopySource: "media/_system/y" });
    refused("CopyObjectCommand", { Key: "books/x", CopySource: "media/incoming/../books/y" });
    refused("CopyObjectCommand", { Key: "books/x", CopySource: "media/incoming/%2e%2e/books/y" });
    refused("CopyObjectCommand", { Key: "books/x", CopySource: "%" });
    refused("CopyObjectCommand", { Key: "books/x" });
    expect(() =>
      assertWriteInScope(
        "CopyObjectCommand",
        { Bucket: "other", Key: "music/x", CopySource: "media/incoming/y" },
        scope,
      ),
    ).toThrow(WriteScopeViolationError);
  });

  it("DeleteObject: staging or a library prefix; a just-deleted library is invalid at once", () => {
    ok("DeleteObjectCommand", { Key: "incoming/u/f" });
    ok("DeleteObjectCommand", { Key: "books/a.mp3" });
    refused("DeleteObjectCommand", { Key: "other/a.mp3" });
    refused("DeleteObjectCommand", { Key: "_system/backups/a" });
    libs.set("media", ["users/u1/l1/"]); // the books library was deleted a moment ago
    refused("DeleteObjectCommand", { Key: "books/a.mp3" });
    libs.set("media", ["books/", "users/u1/l1/"]);
  });

  it("a library created a moment ago is valid at once", () => {
    refused("DeleteObjectCommand", { Key: "newlib/a" });
    libs.get("media")?.push("newlib/");
    ok("DeleteObjectCommand", { Key: "newlib/a" });
    libs.set("media", ["books/", "users/u1/l1/"]);
  });

  it("hostile keys", () => {
    for (const Key of [
      "incoming/../books/x",
      "incoming//x",
      "/incoming/x",
      `incoming/${"a".repeat(1100)}`,
      "incoming/a\u0000b",
      "",
    ]) {
      refused("CreateMultipartUploadCommand", { Key });
      refused("DeleteObjectCommand", { Key });
    }
  });

  it("another bucket and unknown buckets are refused", () => {
    expect(() =>
      assertWriteInScope("DeleteObjectCommand", { Bucket: "stranger", Key: "incoming/x" }, scope),
    ).toThrow(WriteScopeViolationError);
    expect(() => assertWriteInScope("DeleteObjectCommand", { Key: "incoming/x" }, scope)).toThrow(
      WriteScopeViolationError,
    );
  });

  it("everything else is refused: PutObject, DeleteObjects, bucket writes, unknown commands", () => {
    for (const c of [
      "PutObjectCommand",
      "DeleteObjectsCommand",
      "PutBucketCorsCommand",
      "PutBucketLifecycleConfigurationCommand",
      "DeleteBucketCommand",
      "CreateBucketCommand",
      "PutObjectAclCommand",
      "UploadPartCopyCommand",
      "RestoreObjectCommand",
      "SomethingNewCommand",
      "",
    ]) {
      refused(c, { Key: "incoming/x" });
      refused(c, { Key: "books/x" });
    }
  });

  it("reads are allowed anywhere", () => {
    for (const c of [
      "HeadObjectCommand",
      "GetObjectCommand",
      "ListObjectsV2Command",
      "ListPartsCommand",
      "ListMultipartUploadsCommand",
      "HeadBucketCommand",
      "GetBucketLifecycleConfigurationCommand",
    ]) {
      ok(c, { Key: "_system/anything" });
    }
  });

  it("with readOnly every write command is refused by the existing guard, whatever the key", async () => {
    const client = createS3Client(
      {
        endpoint: "http://127.0.0.1:9",
        region: "us-east-1",
        bucket: "media",
        accessKeyId: "a",
        secretAccessKey: "b",
        forcePathStyle: true,
        readOnly: true,
      },
      { label: "uploads", writeScope: scope },
    );
    const {
      CreateMultipartUploadCommand,
      CopyObjectCommand,
      DeleteObjectCommand,
      UploadPartCommand,
    } = await import("@aws-sdk/client-s3");
    const commands: unknown[] = [
      new CreateMultipartUploadCommand({ Bucket: "media", Key: "incoming/u/f" }),
      new CopyObjectCommand({ Bucket: "media", Key: "books/x", CopySource: "media/incoming/u/f" }),
      new DeleteObjectCommand({ Bucket: "media", Key: "incoming/u/f" }),
      new UploadPartCommand({ Bucket: "media", Key: "incoming/u/f", UploadId: "x", PartNumber: 1 }),
    ];
    for (const cmd of commands) {
      await expect(client.send(cmd as never)).rejects.toThrow(/read-only/);
    }
    for (const name of [
      "CreateMultipartUploadCommand",
      "CopyObjectCommand",
      "UploadPartCommand",
      "DeleteObjectCommand",
    ]) {
      expect(READ_ONLY_ALLOWLIST.has(name)).toBe(false);
    }
  });
});

describe("limiter and mutex", () => {
  it("per-user cap first, then the global cap; release is idempotent", () => {
    const l = new UploadLimiter(2, 3);
    const a1 = l.acquire("a");
    const a2 = l.acquire("a");
    expect(a1 && a2).toBeTruthy();
    expect(l.acquire("a")).toBeNull(); // per-user cap
    const b1 = l.acquire("b");
    expect(b1).toBeTruthy();
    expect(l.acquire("c")).toBeNull(); // global cap (3)
    a1?.();
    a1?.();
    expect(l.active()).toBe(2);
    expect(l.acquire("c")).toBeTruthy();
  });

  it("the mutex serialises per key and survives a failing task", async () => {
    const m = new KeyedMutex();
    const order: string[] = [];
    const slow = m.run("k", async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
      throw new Error("boom");
    });
    const next = m.run("k", async () => {
      order.push("second");
    });
    await expect(slow).rejects.toThrow("boom");
    await next;
    expect(order).toEqual(["first", "second"]);
  });
});

describe("permission matrix", () => {
  const active = { isAdmin: false, disabled: false };
  const book = { kind: "book" as const };
  const code = (d: ReturnType<typeof canUpload>) => (d.ok ? "ok" : `${d.status} ${d.code}`);
  it("covers every actor", () => {
    expect(code(canUpload({ isAdmin: true, disabled: false }, book, true, null))).toBe("ok");
    expect(code(canUpload(active, book, true, { role: "library_admin", canUpload: false }))).toBe(
      "ok",
    );
    expect(code(canUpload(active, book, true, { role: "listener", canUpload: true }))).toBe("ok");
    expect(code(canUpload(active, book, true, { role: "listener", canUpload: false }))).toBe(
      "403 upload_forbidden",
    );
    expect(code(canUpload({ isAdmin: true, disabled: true }, book, true, null))).toBe(
      "401 unauthorized",
    );
    expect(code(canUpload(null, book, true, null))).toBe("401 unauthorized");
    expect(code(canUpload(active, book, false, null))).toBe("404 library_not_found");
    expect(code(canUpload(active, null, true, null))).toBe("404 library_not_found");
    expect(
      code(canUpload({ isAdmin: true, disabled: false }, { kind: "podcast" }, true, null)),
    ).toBe("400 unsupported_library_kind");
    expect(
      code(canUpload(active, { kind: "music" }, true, { role: "listener", canUpload: true })),
    ).toBe("ok");
  });
});

describe("quota arithmetic", () => {
  let dir: string;
  let opened: ReturnType<typeof openDatabase>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sb-quota-"));
    opened = openDatabase(join(dir, "q.db"));
    migrate(opened.db);
  });
  afterEach(() => {
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const db = () => opened.db;
  const mkUser = (maxStorage: number, admin = false) => {
    const id = randomUUID();
    db().run(
      sql`INSERT INTO users (id, username, password_hash, is_admin, max_storage_bytes, password_changed_at, created_at, updated_at)
          VALUES (${id}, ${`u${id.slice(0, 6)}`}, 'x', ${admin ? 1 : 0}, ${maxStorage}, 0, 0, 0)`,
    );
    return { id, isAdmin: admin, maxStorageBytes: maxStorage };
  };
  const mkLib = (owner: string | null = null) => {
    const id = randomUUID();
    db().run(
      sql`INSERT INTO libraries (id, name, kind, prefix, owner_user_id, created_at, updated_at)
          VALUES (${id}, ${id}, 'book', ${`${id}/`}, ${owner}, 0, 0)`,
    );
    return id;
  };
  const ledger = (user: string, lib: string, size: number, deleted = false) =>
    db().run(
      sql`INSERT INTO uploaded_objects (id, user_id, library_id, group_id, key, size, kind, created_at, deleted_at)
          VALUES (${randomUUID()}, ${user}, ${lib}, 'g', ${randomUUID()}, ${size}, 'audio', 0, ${deleted ? 1 : null})`,
    );
  const session = (user: string, lib: string, status: string, files: [number, string][]) => {
    const id = randomUUID();
    db().run(
      sql`INSERT INTO uploads (id, user_id, library_id, status, chunk_bytes, declared_bytes, created_at, updated_at, expires_at)
          VALUES (${id}, ${user}, ${lib}, ${status}, 5242880, 0, 0, 0, 0)`,
    );
    files.forEach(([size, st], i) => {
      db().run(
        sql`INSERT INTO upload_files (id, upload_id, idx, name, kind, size, bucket, staging_key, content_type, status, created_at, updated_at)
            VALUES (${randomUUID()}, ${id}, ${i}, 'f', 'audio', ${size}, 'b', ${randomUUID()}, 'x', ${st}, 0, 0)`,
      );
    });
  };

  it("used counts live ledger rows only; reserved counts in-flight files of active sessions only", () => {
    const u = mkUser(1000);
    const lib = mkLib();
    ledger(u.id, lib, 100);
    ledger(u.id, lib, 50, true);
    expect(usedBytes(db(), u.id)).toBe(100);
    session(u.id, lib, "open", [
      [200, "pending"],
      [30, "uploading"],
      [40, "committed"],
      [5, "rejected"],
    ]);
    session(u.id, lib, "completing", [[7, "verifying"]]);
    session(u.id, lib, "aborted", [[999, "pending"]]);
    session(u.id, lib, "complete", [[999, "committed"]]);
    expect(reservedBytes(db(), u.id)).toBe(237);
    expect(ownedLibraries(db(), u.id)).toBe(0);
    mkLib(u.id);
    expect(ownedLibraries(db(), u.id)).toBe(1);
  });

  it("start gate: boundary equality passes, one byte over fails, zero allowance always fails", () => {
    const u = mkUser(1000);
    const lib = mkLib();
    ledger(u.id, lib, 400);
    session(u.id, lib, "open", [[300, "pending"]]);
    expect(checkStart(db(), u, 300).ok).toBe(true);
    expect(checkStart(db(), u, 301)).toMatchObject({
      ok: false,
      maxBytes: 1000,
      usedBytes: 400,
      reservedBytes: 300,
      requestedBytes: 301,
    });
    const zero = mkUser(0);
    expect(checkStart(db(), zero, 1).ok).toBe(false);
    expect(checkStart(db(), { ...zero, isAdmin: true }, 10 ** 12).ok).toBe(true);
  });

  it("two sessions together over the allowance: the second is refused", () => {
    const u = mkUser(1000);
    const lib = mkLib();
    expect(checkStart(db(), u, 600).ok).toBe(true);
    session(u.id, lib, "open", [[600, "pending"]]);
    expect(checkStart(db(), u, 600).ok).toBe(false);
  });

  it("commit gate re-checks with actual size and ignores reservations; lowering blocks only new work", () => {
    const u = mkUser(1000);
    const lib = mkLib();
    ledger(u.id, lib, 900);
    session(u.id, lib, "completing", [[100, "verifying"]]);
    expect(checkCommit(db(), u, 100)).toBe(true);
    expect(checkCommit(db(), u, 101)).toBe(false);
    expect(checkCommit(db(), { ...u, maxStorageBytes: 500 }, 1)).toBe(false); // lowered below use
    expect(checkCommit(db(), { ...u, isAdmin: true }, 10 ** 12)).toBe(true);
    expect(usedBytes(db(), u.id)).toBe(900); // nothing was deleted or hidden
  });
});

describe("backup verification counts", () => {
  it("an empty snapshot of an upload table that the live database fills is flagged", async () => {
    const { SANE_COUNT_TABLES, checkSnapshotCounts } = await import("../../src/db/check.js");
    expect(SANE_COUNT_TABLES).toEqual(
      expect.arrayContaining(["uploads", "upload_files", "uploaded_objects"]),
    );
    const dir = mkdtempSync(join(tmpdir(), "sb-cnt-"));
    const opened = openDatabase(join(dir, "c.db"));
    migrate(opened.db);
    opened.sqlite.exec(
      "INSERT INTO users (id, username, password_hash, password_changed_at, created_at, updated_at) VALUES ('u','uuu','x',0,0,0)",
    );
    opened.sqlite.exec(
      "INSERT INTO uploaded_objects (id, user_id, library_id, group_id, key, size, kind, created_at) VALUES ('o','u','l','g','k',1,'audio',0)",
    );
    const problems = checkSnapshotCounts(opened.sqlite, { uploaded_objects: 0, uploads: 0 });
    expect(problems.join("\n")).toMatch(/uploaded_objects/);
    opened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("config", () => {
  const base = {
    SB_S3_ENDPOINT: "http://127.0.0.1:9000",
    SB_S3_BUCKET: "media",
    SB_S3_ACCESS_KEY_ID: "a",
    SB_S3_SECRET_ACCESS_KEY: "b",
    SB_SECRET_KEY: "x".repeat(40),
    SB_PUBLIC_URL: "https://sb.example.test",
  };
  const load = (extra: Record<string, string> = {}) => loadConfig({ ...base, ...extra });
  const issues = (extra: Record<string, string>) => {
    try {
      load(extra);
    } catch (e) {
      return e instanceof ConfigError ? e.issues.join("\n") : String(e);
    }
    return "";
  };

  it("defaults", () => {
    const u = load().uploads;
    expect(u).toMatchObject({
      enabled: true,
      chunkBytes: 52_428_800,
      maxFileBytes: 4 * 1024 ** 3,
      maxCoverBytes: 10 * 1024 ** 2,
      maxFiles: 500,
      maxSessionsPerUser: 5,
      maxParallelPerUser: 3,
      maxParallelGlobal: 8,
      sessionTtlHours: 48,
      stagingPrefix: "incoming/",
      historyDays: 30,
      userLibraryBucket: "media",
    });
    expect(u.userLibraryPrefix).toBeUndefined();
  });

  it.each([
    ["SB_UPLOAD_CHUNK_BYTES", "4194303"],
    ["SB_UPLOAD_CHUNK_BYTES", String(96 * 1024 * 1024)],
    ["SB_UPLOAD_MAX_FILE_BYTES", String(6 * 1024 ** 3)],
    ["SB_UPLOAD_MAX_FILE_BYTES", "10"],
    ["SB_UPLOAD_MAX_COVER_BYTES", "10"],
    ["SB_UPLOAD_MAX_FILES", "0"],
    ["SB_UPLOAD_MAX_FILES", "2001"],
    ["SB_UPLOAD_MAX_SESSIONS_PER_USER", "51"],
    ["SB_UPLOAD_MAX_PARALLEL_PER_USER", "9"],
    ["SB_UPLOAD_MAX_PARALLEL_GLOBAL", "65"],
    ["SB_UPLOAD_SESSION_TTL_HOURS", "169"],
    ["SB_UPLOAD_HISTORY_DAYS", "0"],
    ["SB_UPLOAD_JANITOR_CRON", "not a cron"],
    ["SB_UPLOADS_ENABLED", "maybe"],
  ])("%s=%s is a config error naming the variable", (name, value) => {
    expect(issues({ [name]: value })).toContain(name);
  });

  it("prefix rules: normalised, no _system/, no dot segments, no overlaps", () => {
    expect(load({ SB_USER_LIBRARY_PREFIX: "/users" }).uploads.userLibraryPrefix).toBe("users/");
    expect(load({ SB_UPLOAD_STAGING_PREFIX: "stage" }).uploads.stagingPrefix).toBe("stage/");
    expect(issues({ SB_USER_LIBRARY_PREFIX: "_system/users" })).toContain("SB_USER_LIBRARY_PREFIX");
    expect(issues({ SB_UPLOAD_STAGING_PREFIX: "_system/x" })).toContain("SB_UPLOAD_STAGING_PREFIX");
    expect(issues({ SB_USER_LIBRARY_PREFIX: "a/../b" })).toContain("SB_USER_LIBRARY_PREFIX");
    expect(issues({ SB_USER_LIBRARY_PREFIX: "incoming/users" })).toContain("overlap");
    expect(issues({ SB_USER_LIBRARY_PREFIX: "inc" })).toBe(""); // sibling folders do not overlap
    expect(issues({ SB_USER_LIBRARY_PREFIX: "/" })).toContain("SB_USER_LIBRARY_PREFIX");
    // another bucket: staging and the user root may coexist
    expect(
      issues({ SB_USER_LIBRARY_PREFIX: "incoming/users", SB_USER_LIBRARY_BUCKET: "other" }),
    ).toBe("");
    expect(issues({ SB_USER_LIBRARY_PREFIX: "_system/backups/u" })).toContain(
      "SB_USER_LIBRARY_PREFIX",
    );
    expect(
      issues({ SB_USER_LIBRARY_PREFIX: "backups-here", SB_BACKUP_S3_PREFIX: "backups-here/b" }),
    ).toContain("backup");
  });

  it("read-only with a user-library prefix is a warning, not an error", () => {
    const c = load({ SB_S3_READ_ONLY: "true", SB_USER_LIBRARY_PREFIX: "users/" });
    expect(c.warnings.join("\n")).toMatch(/user libraries are off while storage is read-only/);
  });
});
