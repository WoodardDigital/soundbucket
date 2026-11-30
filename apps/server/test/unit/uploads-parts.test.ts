import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthServices } from "../../src/auth/services.js";
import { loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { users } from "../../src/db/schema.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import { singleStoreRegistry } from "../../src/storage/registry.js";
import { createRuntime } from "../../src/uploads/context.js";
import { createSessions } from "../../src/uploads/sessions.js";

const MB = 1024 * 1024;

/** An in-memory stand-in for the uploads store: consumes the body like S3 would. */
class FakeUploadStore {
  etag: (md5: string) => string = (md5) => `"${md5}"`;
  created = 0;
  seenBytes = 0;
  peak = 0;
  async createMultipart() {
    this.created++;
    return "upload-id";
  }
  async uploadPart(_k: string, _id: string, _n: number, body: Readable) {
    const h = createHash("md5");
    const base = process.memoryUsage();
    for await (const c of body) {
      h.update(c as Buffer);
      this.seenBytes += (c as Buffer).length;
      const m = process.memoryUsage();
      this.peak = Math.max(
        this.peak,
        m.heapUsed + m.arrayBuffers - (base.heapUsed + base.arrayBuffers),
      );
    }
    return this.etag(h.digest("hex"));
  }
  async listParts() {
    return [];
  }
}

let dir: string;
let opened: ReturnType<typeof openDatabase>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-parts-"));
  opened = openDatabase(join(dir, "p.db"));
  migrate(opened.db);
});
afterEach(() => {
  opened.close();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(chunkBytes: number) {
  const config = loadConfig({
    SB_S3_ENDPOINT: "http://127.0.0.1:9",
    SB_S3_BUCKET: "media",
    SB_S3_ACCESS_KEY_ID: "a",
    SB_S3_SECRET_ACCESS_KEY: "b",
    SB_SECRET_KEY: "x".repeat(40),
    SB_PUBLIC_URL: "https://sb.example.test",
  });
  config.uploads.chunkBytes = chunkBytes;
  const metrics = createMetrics({ version: "t", dbPath: join(dir, "p.db") });
  const auth = createAuthServices({ db: opened.db, config });
  const store = new FakeUploadStore();
  const rt = createRuntime({
    db: opened.db,
    config,
    registry: singleStoreRegistry(store) as never,
    auth,
    metrics,
    logger: createSilentLogger(),
    now: Date.now,
    scans: { startScoped: () => ({ runId: "r" }), onRunFinished: () => undefined },
    probe: async () => ({ ok: false, error: "unused" }),
  });
  const sessions = createSessions(rt, () => undefined);
  const user = auth.users.create({ username: "parter", passwordHash: "x" });
  opened.db
    .update(users)
    .set({ maxStorageBytes: 10 * 1024 * MB })
    .where(eq(users.id, user.id))
    .run();
  const lib = auth.libraries.create({ name: "L", kind: "book", prefix: "books/" });
  auth.libraries.setGrant({
    libraryId: lib.id,
    userId: user.id,
    role: "listener",
    canUpload: true,
  });
  const fresh = opened.db.select().from(users).where(eq(users.id, user.id)).get() as never;
  return { sessions, store, user: fresh, lib, rt, metrics };
}

const body = (n: number, fill = 7) => Readable.from([Buffer.alloc(n, fill)]);
const never = new AbortController().signal;

describe("part checksum rules", () => {
  it("a plain MD5 ETag that differs is 502 part_corrupt; a matching or non-MD5 ETag is accepted", async () => {
    const { sessions, store, user, lib, metrics } = await setup(5 * MB);
    const s = await sessions.create(user, {
      libraryId: lib.id,
      files: [{ name: "a.mp3", size: 100 }],
    });
    const put = () =>
      sessions.putPart(user, {
        uploadId: s.id,
        fileId: (s.files[0] as { id: string }).id,
        n: 1,
        contentLength: 100,
        body: body(100),
        signal: never,
      });
    store.etag = () => '"d41d8cd98f00b204e9800998ecf8427e"';
    await expect(put()).rejects.toMatchObject({ status: 502, code: "part_corrupt" });
    store.etag = () => '"3a2fa5e2d4c0d6f1b6b8d0b4e8a1c3f5-1"'; // SSE-KMS style: no comparison
    await expect(put()).resolves.toEqual({ part: 1, bytes: 100 });
    store.etag = (md5) => `"${md5}"`;
    await expect(put()).resolves.toEqual({ part: 1, bytes: 100 });
    expect(store.created).toBe(1); // the multipart is created once, lazily
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/sb_upload_parts_total\{outcome="corrupt"\} 1/);
    expect(text).toMatch(/sb_upload_parts_total\{outcome="ok"\} 2/);
  });

  it("a body shorter than declared is refused; a bad length or part number never reaches the store", async () => {
    const { sessions, store, user, lib } = await setup(5 * MB);
    const s = await sessions.create(user, {
      libraryId: lib.id,
      files: [{ name: "a.mp3", size: 100 }],
    });
    const f = (s.files[0] as { id: string }).id;
    const base = { uploadId: s.id, fileId: f, signal: never };
    await expect(
      sessions.putPart(user, { ...base, n: 1, contentLength: null, body: body(100) }),
    ).rejects.toMatchObject({ code: "bad_part_size" });
    await expect(
      sessions.putPart(user, { ...base, n: 1, contentLength: 99, body: body(99) }),
    ).rejects.toMatchObject({ code: "bad_part_size" });
    await expect(
      sessions.putPart(user, { ...base, n: 2, contentLength: 100, body: body(100) }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      sessions.putPart(user, { ...base, n: 1, contentLength: 100, body: body(60) }),
    ).rejects.toMatchObject({ code: "bad_part_size" });
    expect(store.created).toBe(1); // only the short-body attempt got as far as the store
  });
});

describe("session and file state machine", () => {
  it("parts need an open session and a pending/uploading file; abort frees the reservation and is idempotent", async () => {
    const { sessions, user, lib, rt } = await setup(5 * MB);
    const s = await sessions.create(user, {
      libraryId: lib.id,
      files: [
        { name: "a.mp3", size: 100 },
        { name: "b.mp3", size: 50 },
      ],
    });
    expect(s.status).toBe("open");
    expect(s.files.map((x) => x.status)).toEqual(["pending", "pending"]);
    const reserved = () => rt.db.get<{ n: number }>(sql_reserved((user as { id: string }).id))?.n;
    expect(reserved()).toBe(150);
    await sessions.cancelFile(user, s.id, (s.files[1] as { id: string }).id);
    expect(reserved()).toBe(100);
    await sessions.abort(user, s.id);
    await sessions.abort(user, s.id); // idempotent
    expect(reserved()).toBe(0);
    const after = await sessions.get(user, s.id);
    expect(after.status).toBe("aborted");
    expect(after.files.map((x) => x.status)).toEqual(["cancelled", "cancelled"]);
    await expect(
      sessions.putPart(user, {
        uploadId: s.id,
        fileId: (s.files[0] as { id: string }).id,
        n: 1,
        contentLength: 100,
        body: body(100),
        signal: never,
      }),
    ).rejects.toMatchObject({ code: "upload_closed" });
    const other = rt.auth.users.create({ username: "intruder", passwordHash: "x" });
    await expect(sessions.get(other, s.id)).rejects.toMatchObject({ status: 404 });
  });

  it("session start validation: types, sizes, counts, parts, open-session cap", async () => {
    const { sessions, user, lib, rt } = await setup(5 * MB);
    const c = rt.config.uploads;
    const mk = (files: { name: string; size: number }[]) =>
      sessions.create(user, { libraryId: lib.id, files });
    await expect(mk([{ name: "a.wav", size: 5 }])).rejects.toMatchObject({
      code: "unsupported_type",
    });
    await expect(mk([{ name: "a.mp3", size: 0 }])).rejects.toMatchObject({
      code: "file_too_large",
    });
    await expect(mk([{ name: "a.mp3", size: c.maxFileBytes + 1 }])).rejects.toMatchObject({
      code: "file_too_large",
    });
    await expect(mk([{ name: "a.jpg", size: c.maxCoverBytes + 1 }])).rejects.toMatchObject({
      code: "file_too_large",
    });
    c.maxFiles = 2;
    await expect(mk([1, 2, 3].map((i) => ({ name: `${i}.mp3`, size: 5 })))).rejects.toMatchObject({
      code: "too_many_files",
    });
    c.maxFileBytes = 5 * 1024 ** 3;
    c.chunkBytes = 500_000; // below the configurable minimum: only to reach the 10 000 part limit
    await expect(mk([{ name: "a.mp3", size: 5 * 1024 ** 3 }])).rejects.toMatchObject({
      code: "too_many_parts",
    });
    c.chunkBytes = 5 * MB;
    c.maxSessionsPerUser = 1;
    await mk([{ name: "a.mp3", size: 5 }]);
    await expect(mk([{ name: "a.mp3", size: 5 }])).rejects.toMatchObject({
      status: 409,
      code: "upload_limit",
    });
  });
});

describe("memory is bounded per part", () => {
  it("streams a 200 MiB part without buffering it (heap delta stays far below the part size)", async () => {
    const big = 200 * MB;
    const { sessions, store, user, lib } = await setup(big);
    const s = await sessions.create(user, {
      libraryId: lib.id,
      files: [{ name: "a.mp3", size: big }],
    });
    const src = Readable.from(
      (function* () {
        const chunk = Buffer.alloc(1 * MB, 3);
        for (let i = 0; i < 200; i++) yield chunk;
      })(),
    );
    const out = await sessions.putPart(user, {
      uploadId: s.id,
      fileId: (s.files[0] as { id: string }).id,
      n: 1,
      contentLength: big,
      body: src,
      signal: never,
    });
    expect(out.bytes).toBe(big);
    expect(store.seenBytes).toBe(big);
    expect(store.peak).toBeLessThan(64 * MB);
  }, 60_000);
});

import { sql } from "drizzle-orm";

const sql_reserved = (userId: string) =>
  sql`SELECT COALESCE(SUM(f.size),0) AS n FROM upload_files f JOIN uploads u ON u.id=f.upload_id
      WHERE u.user_id = ${userId} AND u.status IN ('open','completing')
        AND f.status IN ('pending','uploading','uploaded','verifying')`;
