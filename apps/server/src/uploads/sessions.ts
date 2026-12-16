/**
 * Upload sessions: create, parts, status/resume, abort (PHASE5-SPEC 5a.6). Nothing here writes to
 * the bucket before the service layer has checked read-only, kill switch, permission and quota.
 */
import { createHash, randomUUID } from "node:crypto";
import { type Readable, Transform } from "node:stream";
import type { UploadFile, UploadHints, UploadSession } from "@soundbucket/api";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { overlapForm, prefixesOverlap } from "../auth/libraries.js";
import { immediate } from "../db/client.js";
import {
  type Library,
  libraries,
  type UploadFileStatus,
  type User,
  uploadFiles,
  uploads,
  users,
} from "../db/schema.js";
import { CHUNK_ALIGN } from "../drive/uploads.js";
import { HttpError } from "../http/errors.js";
import {
  DRIVE_BUCKET,
  driveOf,
  isDriveLibrary,
  libraryReadOnly,
  mediaBucketOf,
  type UploadsRuntime,
} from "./context.js";
import {
  chunkCount,
  classifyName,
  contentTypeFor,
  MAX_PARTS,
  partLength,
  type UploadKind,
} from "./paths.js";
import { canUpload } from "./permissions.js";
import { checkStart } from "./quota.js";

const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(status, code, message, {}, extra);

export const READ_ONLY_MESSAGE =
  "This server's storage is read-only, so uploads and new libraries are turned off.";

export function assertUploadsOn(rt: UploadsRuntime): void {
  if (rt.readOnly) throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
  if (!rt.config.uploads.enabled) {
    throw err(409, "uploads_disabled", "Uploads have been turned off by an admin.");
  }
}

/** The admin kill switch only. Drive libraries ignore `SB_S3_READ_ONLY` (they have `SB_DRIVE_READ_ONLY`). */
export function assertUploadsEnabled(rt: UploadsRuntime): void {
  if (!rt.config.uploads.enabled) {
    throw err(409, "uploads_disabled", "Uploads have been turned off by an admin.");
  }
}

/** Read-only and kill switch for the storage a library lives on. */
export function assertUploadsOnFor(
  rt: UploadsRuntime,
  lib: { bucket: string | null; storageType?: string } | null,
): void {
  if (isDriveLibrary(lib)) assertUploadsEnabled(rt);
  else if (lib && libraryReadOnly(rt, lib)) {
    throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
  } else assertUploadsOn(rt);
}

export const ACTIVE_SESSION = ["open", "completing"] as const;
const IN_FLIGHT: UploadFileStatus[] = ["pending", "uploading", "uploaded", "verifying"];

export class StalledError extends Error {}
export class OverflowError extends Error {}

const stagingKeyOf = (rt: UploadsRuntime, uploadId: string, fileId: string) =>
  `${rt.config.uploads.stagingPrefix}${uploadId}/${fileId}`;

export function libraryAccess(rt: UploadsRuntime, user: User, libraryId: string) {
  const library = rt.auth.libraries.get(libraryId) ?? null;
  const grant =
    library && !user.isAdmin ? rt.auth.libraries.getGrant(libraryId, user.id) : undefined;
  const visible = library !== null && (user.isAdmin || grant !== undefined);
  return { library, grant: grant ?? null, visible };
}

/**
 * An open session keeps working only while its owner may still upload: a revoked `can_upload`, a
 * demotion to listener or a removed grant stops further parts and completion.
 */
export function assertStillMayUpload(rt: UploadsRuntime, user: User, libraryId: string): void {
  const { library, grant, visible } = libraryAccess(rt, user, libraryId);
  const d = canUpload(
    { isAdmin: user.isAdmin, disabled: user.disabledAt !== null },
    library,
    visible,
    grant,
  );
  if (d.ok) return;
  if (d.status === 404) throw err(404, "not_found", "upload not found");
  throw err(d.status, d.code, d.message);
}

/** True when a library's prefix overlaps the staging prefix (staging exists in every bucket). */
export function stagingOverlaps(
  rt: UploadsRuntime,
  lib: { prefix: string; storageType?: string },
): boolean {
  if (isDriveLibrary(lib)) return false; // a virtual prefix; staging lives inside the user's Drive
  return prefixesOverlap(overlapForm(lib.prefix), overlapForm(rt.config.uploads.stagingPrefix));
}

/** True when an existing library's prefix overlaps staging (or, for admin libraries, the user root). */
export function prefixReserved(rt: UploadsRuntime, lib: Library): boolean {
  if (isDriveLibrary(lib)) return false;
  const u = rt.config.uploads;
  const form = overlapForm(lib.prefix);
  if (prefixesOverlap(form, overlapForm(u.stagingPrefix))) return true;
  if (
    lib.ownerUserId === null &&
    u.userLibraryPrefix &&
    mediaBucketOf(rt, lib) === u.userLibraryBucket &&
    prefixesOverlap(form, overlapForm(u.userLibraryPrefix))
  ) {
    return true;
  }
  return false;
}

const PARTS_LIST_CONCURRENCY = 4;
const PARTS_CACHE_MS = 3_000;

export function createSessions(rt: UploadsRuntime, enqueueCommit: (id: string) => void) {
  const { db, now } = rt;
  const partsCache = new Map<string, { until: number; parts: number[] }>();

  const loadOwned = (user: User, id: string) => {
    const row = db
      .select()
      .from(uploads)
      .where(and(eq(uploads.id, id), eq(uploads.userId, user.id)))
      .get();
    if (!row) throw err(404, "not_found", "upload not found");
    return row;
  };

  async function toView(
    row: typeof uploads.$inferSelect,
    withParts: boolean,
  ): Promise<UploadSession> {
    const files = db
      .select()
      .from(uploadFiles)
      .where(eq(uploadFiles.uploadId, row.id))
      .orderBy(asc(uploadFiles.idx))
      .all();
    const lib = db.select().from(libraries).where(eq(libraries.id, row.libraryId)).get();
    const out: UploadFile[] = [];
    const itemIds = new Map<string, string | null>(); // one lookup per distinct folder
    const listing: { f: (typeof files)[number]; s3UploadId: string; view: UploadFile }[] = [];
    const driveListing: { f: (typeof files)[number]; view: UploadFile; lib: Library }[] = [];
    for (const f of files) {
      const view: UploadFile = {
        id: f.id,
        name: f.name,
        kind: f.kind,
        size: f.size,
        chunkCount: chunkCount(f.size, row.chunkBytes),
        status: f.status,
        rejectCode: (f.rejectCode as UploadFile["rejectCode"]) ?? null,
        folder: null,
        itemId: null,
      };
      if (f.finalKey && lib && f.finalKey.startsWith(lib.prefix)) {
        const rel = f.finalKey.slice(lib.prefix.length);
        view.folder = rel.slice(0, rel.lastIndexOf("/") + 1);
        if (!itemIds.has(view.folder)) itemIds.set(view.folder, itemIdFor(rt, lib, view.folder));
        view.itemId = itemIds.get(view.folder) ?? null;
      }
      if (withParts && f.status === "uploading" && f.s3UploadId) {
        const s3UploadId = f.s3UploadId;
        listing.push({ f, s3UploadId, view });
      }
      if (withParts && f.status === "uploading" && lib && isDriveLibrary(lib)) {
        driveListing.push({ f, view, lib });
      }
      out.push(view);
    }
    // Drive: ask Google what it holds (at most a few at a time, reused for a few seconds). Full parts
    // only are listed; `receivedBytes` also shows a part that is partly there.
    for (const { f, view, lib: dl } of driveListing) {
      const hit = partsCache.get(f.id);
      let received: number | null;
      if (hit && hit.until > now()) received = hit.parts[0] ?? 0;
      else {
        received = (await rt.driveUploads?.statusOf(dl, f).catch(() => null)) ?? f.receivedBytes;
        partsCache.set(f.id, { until: now() + PARTS_CACHE_MS, parts: [received ?? 0] });
      }
      const bytes = received ?? f.receivedBytes;
      const full = Math.min(chunkCount(f.size, row.chunkBytes), Math.floor(bytes / row.chunkBytes));
      view.receivedParts = Array.from({ length: full }, (_, i) => i + 1);
      view.receivedBytes = bytes;
    }
    // ListParts: at most PARTS_LIST_CONCURRENCY at a time, and a file's answer is reused for a few
    // seconds (dropped when a part lands), so a polling client cannot fan out hundreds of S3 calls.
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < listing.length; i = next++) {
        const { f, s3UploadId, view } = listing[i] as (typeof listing)[number];
        const hit = partsCache.get(f.id);
        if (hit && hit.until > now()) {
          view.receivedParts = hit.parts;
          continue;
        }
        try {
          const parts = await rt.registry.forBucket(f.bucket).listParts(f.stagingKey, s3UploadId);
          view.receivedParts = (parts ?? []).map((p) => p.partNumber);
          if (partsCache.size > 2000) partsCache.clear();
          partsCache.set(f.id, { until: now() + PARTS_CACHE_MS, parts: view.receivedParts });
        } catch (e) {
          rt.logger.warn({ err: e instanceof Error ? e.message : String(e) }, "list parts failed");
          view.receivedParts = [];
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PARTS_LIST_CONCURRENCY, listing.length) }, worker),
    );
    return {
      id: row.id,
      libraryId: row.libraryId,
      status: row.status,
      chunkBytes: row.chunkBytes,
      declaredBytes: row.declaredBytes,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt,
      hints: JSON.parse(row.hintsJson) as UploadHints,
      scan: row.scanState,
      files: out,
      ...(lib && isDriveLibrary(lib) ? { quota: null, maxParallelParts: 1 } : {}),
    };
  }

  const touch = (uploadId: string) => {
    const t = now();
    db.update(uploads)
      .set({ updatedAt: t, expiresAt: t + rt.config.uploads.sessionTtlHours * 3_600_000 })
      .where(and(eq(uploads.id, uploadId), eq(uploads.status, "open")))
      .run();
  };

  interface PartArgs {
    uploadId: string;
    fileId: string;
    n: number;
    contentLength: number | null;
    body: Readable;
    signal: AbortSignal;
  }

  /**
   * One part of a file in a Drive library: strictly in order (the file's mutex serialises same-file
   * parts), forwarded as a stream to the resumable session, with the already-held leading bytes of a
   * re-sent part skipped. Memory stays bounded: nothing is buffered or spooled.
   */
  async function putDrivePart(
    user: User,
    p: PartArgs,
    row: typeof uploads.$inferSelect,
    lib: Library,
    file: typeof uploadFiles.$inferSelect,
    expected: number,
  ): Promise<{ part: number; bytes: number }> {
    const du = driveOf(rt);
    const grant = user.isAdmin ? null : (rt.auth.libraries.getGrant(lib.id, user.id) ?? null);
    if (!du.mayUpload(lib, user, grant)) {
      throw err(403, "upload_forbidden", "you may not upload to this library");
    }
    du.assertAvailable(lib);
    const dm = rt.metrics.drive.uploadParts;
    const duplicate = () => {
      dm.inc({ outcome: "duplicate" });
      p.body.resume(); // the re-sent bytes are not needed: drain and answer
      return { part: p.n, bytes: expected };
    };
    try {
      if (du.sequenceOf(file.receivedBytes, row.chunkBytes, p.n).kind === "duplicate") {
        return duplicate();
      }
    } catch (e) {
      dm.inc({ outcome: "out_of_order" });
      p.body.resume();
      throw e;
    }
    const release = rt.limiter.acquire(user.id);
    if (!release) {
      rt.metrics.uploads.parts.inc({ outcome: "limited" });
      throw new HttpError(429, "too_many_uploads", "Too many parts at once; retry shortly.", {
        "retry-after": "5",
      });
    }
    rt.metrics.uploads.partsActive.inc();
    let reason: "stalled" | "overflow" | null = null;
    try {
      return await rt.fileMutex.run(file.id, async () => {
        const cur = db
          .select()
          .from(uploadFiles)
          .where(eq(uploadFiles.id, file.id))
          .get() as typeof file;
        if (cur.status !== "pending" && cur.status !== "uploading") {
          throw err(409, "file_closed", "This file is no longer accepting parts.");
        }
        // Re-checked under the mutex: the part before this one may just have landed.
        try {
          if (du.sequenceOf(cur.receivedBytes, row.chunkBytes, p.n).kind === "duplicate") {
            return duplicate();
          }
        } catch (e) {
          dm.inc({ outcome: "out_of_order" });
          p.body.resume();
          throw e;
        }
        const abort = new AbortController();
        let seen = 0;
        let timer: NodeJS.Timeout | undefined;
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            seen += chunk.length;
            if (seen > expected) {
              reason = "overflow";
              abort.abort();
              cb(new OverflowError());
              return;
            }
            arm();
            cb(null, chunk);
          },
        });
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            reason = "stalled";
            abort.abort();
            counter.destroy(new StalledError());
          }, rt.stallMs);
          timer.unref();
        };
        counter.on("error", () => undefined);
        arm();
        p.body.once("error", (e) => {
          abort.abort();
          counter.destroy(e);
        });
        p.body.pipe(counter);
        const onAbort = () => {
          abort.abort();
          counter.destroy(new Error("client went away"));
        };
        p.signal.addEventListener("abort", onAbort, { once: true });
        try {
          await du.sendPart({
            lib,
            uploadId: row.id,
            file: cur,
            chunkBytes: row.chunkBytes,
            n: p.n,
            expected,
            source: counter,
            abort,
          });
        } finally {
          clearTimeout(timer);
          p.signal.removeEventListener("abort", onAbort);
          p.body.unpipe(counter);
        }
        if (seen !== expected) {
          rt.metrics.uploads.parts.inc({ outcome: "bad_size" });
          throw err(400, "bad_part_size", "The part body was shorter than declared.");
        }
        partsCache.delete(file.id);
        touch(row.id);
        dm.inc({ outcome: "ok" });
        rt.metrics.uploads.parts.inc({ outcome: "ok" });
        rt.metrics.uploads.bytes.inc(expected);
        return { part: p.n, bytes: expected };
      });
    } catch (e) {
      if (reason === "stalled" || e instanceof StalledError) {
        rt.metrics.uploads.parts.inc({ outcome: "stalled" });
        throw err(408, "upload_stalled", "No data arrived for 60 seconds.");
      }
      if (reason === "overflow" || e instanceof OverflowError) {
        rt.metrics.uploads.parts.inc({ outcome: "bad_size" });
        throw err(413, "part_too_large", "The part body was longer than declared.");
      }
      if (p.signal.aborted) {
        rt.metrics.uploads.parts.inc({ outcome: "aborted" });
        throw err(499, "client_closed", "client went away");
      }
      if (e instanceof HttpError) throw e;
      rt.metrics.uploads.parts.inc({ outcome: "error" });
      rt.logger.warn({ err: e instanceof Error ? e.message : String(e) }, "drive part failed");
      throw err(502, "storage_error", "Google Drive could not take this part; retry it.");
    } finally {
      rt.metrics.uploads.partsActive.dec();
      release();
    }
  }

  return {
    toView,

    async create(
      user: User,
      body: { libraryId: string; files: { name: string; size: number }[]; hints?: UploadHints },
    ): Promise<UploadSession> {
      const cfg = rt.config.uploads;
      const { library, grant, visible } = libraryAccess(rt, user, body.libraryId);
      // S3 read-only and the kill switch come first for S3 libraries (as ever); Drive has its own checks.
      assertUploadsOnFor(rt, library);
      const decision = canUpload(
        { isAdmin: user.isAdmin, disabled: user.disabledAt !== null },
        library,
        visible,
        grant,
      );
      if (!decision.ok) throw err(decision.status, decision.code, decision.message);
      const lib = library as Library;
      const drive = isDriveLibrary(lib);
      if (drive) {
        const du = driveOf(rt);
        if (!du.mayUpload(lib, user, grant)) {
          throw err(403, "upload_forbidden", "you may not upload to this library");
        }
        du.assertAvailable(lib);
      }
      // Google commits in 256 KiB multiples: a Drive chunk is rounded down to one.
      const chunkBytes = drive
        ? Math.max(CHUNK_ALIGN, Math.floor(cfg.chunkBytes / CHUNK_ALIGN) * CHUNK_ALIGN)
        : cfg.chunkBytes;
      if (prefixReserved(rt, lib)) {
        throw err(
          409,
          "upload_unavailable",
          "This library cannot take uploads until an admin fixes its location.",
        );
      }
      if (
        rt.db.get(sql`SELECT 1 AS x FROM library_purges WHERE library_id = ${lib.id} LIMIT 1`) !==
        undefined
      ) {
        throw err(409, "library_purging", "This library is being deleted.");
      }
      const kind = (lib.kind === "sermon" ? "book" : lib.kind) as UploadKind;
      if (body.files.length > cfg.maxFiles) {
        throw err(400, "too_many_files", `A session can hold at most ${cfg.maxFiles} files.`);
      }
      const planned = body.files.map((f, idx) => {
        const c = classifyName(kind, f.name);
        if (!c.ok) {
          throw err(400, "unsupported_type", `"${f.name}" is not a type this library accepts.`);
        }
        const limit = c.kind === "audio" ? cfg.maxFileBytes : cfg.maxCoverBytes;
        if (f.size < 1 || f.size > limit) {
          throw err(400, "file_too_large", `"${f.name}" is empty or larger than the limit.`);
        }
        // The 10 000-part rule is an S3 limit; Drive has none.
        if (!drive && chunkCount(f.size, cfg.chunkBytes) > MAX_PARTS) {
          throw err(400, "too_many_parts", `"${f.name}" would need more than ${MAX_PARTS} parts.`);
        }
        return {
          idx,
          name: f.name,
          size: f.size,
          kind: c.kind,
          contentType: contentTypeFor(c.ext),
        };
      });
      const total = planned.reduce((n, f) => n + f.size, 0);
      const t = now();
      const id = randomUUID();
      const bucket = mediaBucketOf(rt, lib);
      try {
        immediate(db, (tx) => {
          const open = tx
            .select({ n: sql<number>`count(*)` })
            .from(uploads)
            .where(and(eq(uploads.userId, user.id), inArray(uploads.status, [...ACTIVE_SESSION])))
            .get();
          if ((open?.n ?? 0) >= cfg.maxSessionsPerUser) {
            throw err(
              409,
              "upload_limit",
              "Too many unfinished uploads. Finish or discard one first.",
            );
          }
          // Fresh allowance: an admin may have changed it since the session cookie was resolved.
          // Drive bytes live in the user's own Google storage: no SoundBucket quota applies.
          const fresh = tx.select().from(users).where(eq(users.id, user.id)).get() ?? user;
          const q = drive ? { ok: true as const } : checkStart(tx, fresh, total);
          if (!q.ok) {
            rt.metrics.uploads.quotaRefusals.inc({ when: "start" });
            throw err(413, "quota_exceeded", "Not enough storage allowance for this upload.", {
              details: {
                maxBytes: q.maxBytes,
                usedBytes: q.usedBytes,
                reservedBytes: q.reservedBytes,
                requestedBytes: q.requestedBytes,
              },
            });
          }
          tx.insert(uploads)
            .values({
              id,
              userId: user.id,
              libraryId: lib.id,
              status: "open",
              hintsJson: JSON.stringify(body.hints ?? {}),
              chunkBytes,
              declaredBytes: total,
              createdAt: t,
              updatedAt: t,
              expiresAt: t + cfg.sessionTtlHours * 3_600_000,
            })
            .run();
          for (const f of planned) {
            const fileId = randomUUID();
            tx.insert(uploadFiles)
              .values({
                id: fileId,
                uploadId: id,
                idx: f.idx,
                name: f.name,
                kind: f.kind,
                size: f.size,
                bucket,
                stagingKey: stagingKeyOf(rt, id, fileId),
                contentType: f.contentType,
                status: "pending",
                createdAt: t,
                updatedAt: t,
              })
              .run();
          }
        });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw e;
      }
      return toView(db.select().from(uploads).where(eq(uploads.id, id)).get() as never, false);
    },

    async get(user: User, id: string): Promise<UploadSession> {
      return toView(loadOwned(user, id), true);
    },

    /** Any session as an admin sees it (no owner filter). */
    async getAny(id: string): Promise<UploadSession | null> {
      const row = db.select().from(uploads).where(eq(uploads.id, id)).get();
      return row ? toView(row, false) : null;
    },

    async list(
      user: User,
      q: { status: "open" | "completing" | "finished" | "all"; limit: number; all: boolean },
    ): Promise<UploadSession[]> {
      const mine = q.all && user.isAdmin ? undefined : eq(uploads.userId, user.id);
      const statuses =
        q.status === "open"
          ? ["open"]
          : q.status === "completing"
            ? ["completing"]
            : q.status === "finished"
              ? ["complete", "partial", "failed", "aborted", "expired"]
              : null;
      const rows = db
        .select()
        .from(uploads)
        .where(and(mine, statuses ? inArray(uploads.status, statuses as never) : undefined))
        .orderBy(desc(uploads.createdAt))
        .limit(q.limit)
        .all();
      return Promise.all(rows.map((r) => toView(r, false)));
    },

    /**
     * Receive one part. `body` is the raw request stream; `signal` fires when the client goes
     * away. Memory is bounded: the stream is piped, never buffered.
     */
    async putPart(
      user: User,
      p: {
        uploadId: string;
        fileId: string;
        n: number;
        contentLength: number | null;
        body: Readable;
        signal: AbortSignal;
      },
    ): Promise<{ part: number; bytes: number }> {
      const row = loadOwned(user, p.uploadId);
      const targetLib = rt.auth.libraries.get(row.libraryId) ?? null;
      assertUploadsOnFor(rt, targetLib);
      assertStillMayUpload(rt, user, row.libraryId);
      if (row.status !== "open") throw err(409, "upload_closed", "This upload is no longer open.");
      const file = db
        .select()
        .from(uploadFiles)
        .where(and(eq(uploadFiles.id, p.fileId), eq(uploadFiles.uploadId, row.id)))
        .get();
      if (!file) throw err(404, "not_found", "upload not found");
      if (file.status !== "pending" && file.status !== "uploading") {
        throw err(409, "file_closed", "This file is no longer accepting parts.");
      }
      const count = chunkCount(file.size, row.chunkBytes);
      if (!Number.isInteger(p.n) || p.n < 1 || p.n > count) {
        throw err(400, "invalid_request", "part number out of range");
      }
      const expected = partLength(file.size, row.chunkBytes, p.n);
      if (p.contentLength === null || p.contentLength !== expected) {
        rt.metrics.uploads.parts.inc({ outcome: "bad_size" });
        throw err(400, "bad_part_size", `This part must be exactly ${expected} bytes.`);
      }
      if (targetLib && isDriveLibrary(targetLib)) {
        return putDrivePart(user, p, row, targetLib, file, expected);
      }
      const release = rt.limiter.acquire(user.id);
      if (!release) {
        rt.metrics.uploads.parts.inc({ outcome: "limited" });
        throw new HttpError(429, "too_many_uploads", "Too many parts at once; retry shortly.", {
          "retry-after": "5",
        });
      }
      rt.metrics.uploads.partsActive.inc();
      const store = rt.registry.forBucket(file.bucket);
      let reason: "stalled" | "overflow" | null = null;
      try {
        // Make sure the multipart exists (created lazily by the first part).
        let uploadId = file.s3UploadId;
        if (!uploadId) {
          uploadId = await rt.fileMutex.run(file.id, async () => {
            const cur = db.select().from(uploadFiles).where(eq(uploadFiles.id, file.id)).get();
            if (cur?.s3UploadId) return cur.s3UploadId;
            const created = await store.createMultipart(file.stagingKey, file.contentType);
            db.update(uploadFiles)
              .set({ s3UploadId: created, status: "uploading", updatedAt: now() })
              .where(eq(uploadFiles.id, file.id))
              .run();
            return created;
          });
        }
        const hash = createHash("md5");
        // Any failure of the body must also cancel the S3 request, or it waits for the socket timeout.
        const s3Abort = new AbortController();
        let seen = 0;
        let timer: NodeJS.Timeout | undefined;
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            seen += chunk.length;
            if (seen > expected) {
              reason = "overflow";
              s3Abort.abort();
              cb(new OverflowError());
              return;
            }
            hash.update(chunk);
            arm();
            cb(null, chunk);
          },
        });
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            reason = "stalled";
            s3Abort.abort();
            counter.destroy(new StalledError());
          }, rt.stallMs);
          timer.unref();
        };
        // The SDK may stop listening once its request fails; an unhandled 'error' would crash.
        counter.on("error", () => undefined);
        arm();
        p.body.once("error", (e) => {
          s3Abort.abort();
          counter.destroy(e);
        });
        p.body.pipe(counter);
        const onAbort = () => {
          s3Abort.abort();
          counter.destroy(new Error("client went away"));
        };
        p.signal.addEventListener("abort", onAbort, { once: true });
        let etag: string | undefined;
        try {
          etag = await store.uploadPart(
            file.stagingKey,
            uploadId,
            p.n,
            counter,
            expected,
            s3Abort.signal,
          );
        } finally {
          clearTimeout(timer);
          p.signal.removeEventListener("abort", onAbort);
          p.body.unpipe(counter);
        }
        if (seen !== expected) {
          rt.metrics.uploads.parts.inc({ outcome: "bad_size" });
          throw err(400, "bad_part_size", "The part body was shorter than declared.");
        }
        const plain = etag?.replace(/"/g, "");
        if (plain && /^[0-9a-f]{32}$/i.test(plain) && plain.toLowerCase() !== hash.digest("hex")) {
          rt.metrics.uploads.parts.inc({ outcome: "corrupt" });
          throw err(
            502,
            "part_corrupt",
            "The storage server stored different bytes; retry this part.",
          );
        }
        partsCache.delete(file.id);
        touch(row.id);
        rt.metrics.uploads.parts.inc({ outcome: "ok" });
        rt.metrics.uploads.bytes.inc(expected);
        return { part: p.n, bytes: expected };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        if (reason === "stalled" || e instanceof StalledError) {
          rt.metrics.uploads.parts.inc({ outcome: "stalled" });
          throw err(408, "upload_stalled", "No data arrived for 60 seconds.");
        }
        if (reason === "overflow" || e instanceof OverflowError) {
          rt.metrics.uploads.parts.inc({ outcome: "bad_size" });
          throw err(413, "part_too_large", "The part body was longer than declared.");
        }
        if (p.signal.aborted) {
          rt.metrics.uploads.parts.inc({ outcome: "aborted" });
          throw err(499, "client_closed", "client went away");
        }
        rt.metrics.uploads.parts.inc({ outcome: "error" });
        rt.logger.warn({ err: e instanceof Error ? e.message : String(e) }, "upload part failed");
        throw err(502, "storage_error", "The storage server could not take this part; retry it.");
      } finally {
        rt.metrics.uploads.partsActive.dec();
        release();
      }
    },

    async complete(user: User, id: string): Promise<UploadSession> {
      const row = loadOwned(user, id);
      const lib = rt.auth.libraries.get(row.libraryId) ?? null;
      assertUploadsOnFor(rt, lib);
      assertStillMayUpload(rt, user, row.libraryId);
      if (row.status !== "open") {
        if (row.status === "completing") return toView(row, false);
        throw err(409, "upload_closed", "This upload is no longer open.");
      }
      db.update(uploads)
        .set({ status: "completing", updatedAt: now() })
        .where(and(eq(uploads.id, id), eq(uploads.status, "open")))
        .run();
      enqueueCommit(id);
      return toView(db.select().from(uploads).where(eq(uploads.id, id)).get() as never, false);
    },

    /** Abort: abort every multipart, delete staged objects, free the reservation. */
    async abort(user: User, id: string, opts: { admin?: boolean } = {}): Promise<void> {
      const row = opts.admin
        ? db.select().from(uploads).where(eq(uploads.id, id)).get()
        : loadOwned(user, id);
      if (!row) throw err(404, "not_found", "upload not found");
      if (row.status !== "open" && row.status !== "completing") return; // idempotent
      if (row.status === "completing") {
        throw err(409, "upload_closed", "This upload is already being finished.");
      }
      assertWritableForCleanup(rt, row.libraryId);
      await discardFiles(rt, row.id, IN_FLIGHT, "cancelled");
      await driveCleanup(rt, row.id);
      db.update(uploads)
        .set({ status: "aborted", updatedAt: now(), completedAt: now() })
        .where(eq(uploads.id, row.id))
        .run();
      rt.metrics.uploads.sessions.inc({ outcome: "aborted" });
    },

    async cancelFile(user: User, id: string, fileId: string): Promise<void> {
      const row = loadOwned(user, id);
      assertWritableForCleanup(rt, row.libraryId);
      const f = db
        .select()
        .from(uploadFiles)
        .where(and(eq(uploadFiles.id, fileId), eq(uploadFiles.uploadId, id)))
        .get();
      if (!f) throw err(404, "not_found", "upload not found");
      if (row.status !== "open") throw err(409, "upload_closed", "This upload is no longer open.");
      if (f.status === "committed") return;
      await discardFiles(rt, id, IN_FLIGHT, "cancelled", fileId);
    },
  };
}

/**
 * Cancelling needs the storage to be writable, except for Drive: there a read-only server or a
 * disconnected credential only means the staged copy is cleaned up later (the janitor), never an error.
 */
function assertWritableForCleanup(rt: UploadsRuntime, libraryId: string): void {
  const lib = rt.db.select().from(libraries).where(eq(libraries.id, libraryId)).get();
  if (isDriveLibrary(lib)) return;
  if (!lib ? rt.readOnly : libraryReadOnly(rt, lib))
    throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
}

/** After the files of a Drive session are discarded, the session's staging folder goes to the bin. */
export async function driveCleanup(rt: UploadsRuntime, uploadId: string): Promise<void> {
  const row = rt.db.select().from(uploads).where(eq(uploads.id, uploadId)).get();
  const lib = row
    ? rt.db.select().from(libraries).where(eq(libraries.id, row.libraryId)).get()
    : undefined;
  if (lib && isDriveLibrary(lib) && rt.driveUploads)
    await rt.driveUploads.cleanupUpload(lib, uploadId);
}

/** Abort the multipart and delete the staged object of matching files, then set their status. */
export async function discardFiles(
  rt: UploadsRuntime,
  uploadId: string,
  fromStatuses: UploadFileStatus[],
  to: UploadFileStatus,
  onlyFile?: string,
  rejectCode?: string,
): Promise<void> {
  const files = rt.db
    .select()
    .from(uploadFiles)
    .where(
      and(
        eq(uploadFiles.uploadId, uploadId),
        inArray(uploadFiles.status, fromStatuses),
        onlyFile ? eq(uploadFiles.id, onlyFile) : undefined,
      ),
    )
    .all();
  for (const f of files) {
    if (f.bucket === DRIVE_BUCKET) {
      // A Drive file: trash the staged copy when there is one (the folder goes with the session).
      const up = rt.db.select().from(uploads).where(eq(uploads.id, f.uploadId)).get();
      const dl = up
        ? rt.db.select().from(libraries).where(eq(libraries.id, up.libraryId)).get()
        : undefined;
      try {
        if (dl && rt.driveUploads) await rt.driveUploads.discardFile(dl, f);
      } catch (e) {
        rt.logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "staging cleanup failed",
        );
      }
      rt.db
        .update(uploadFiles)
        .set({
          status: to,
          rejectCode: rejectCode ?? f.rejectCode,
          remoteSessionEnc: null,
          updatedAt: rt.now(),
        })
        .where(eq(uploadFiles.id, f.id))
        .run();
      continue;
    }
    const store = rt.registry.forBucket(f.bucket);
    try {
      if (f.s3UploadId) await store.abortMultipart(f.stagingKey, f.s3UploadId);
      await store.delete(f.stagingKey);
    } catch (e) {
      rt.logger.warn({ err: e instanceof Error ? e.message : String(e) }, "staging cleanup failed");
    }
    rt.db
      .update(uploadFiles)
      .set({ status: to, rejectCode: rejectCode ?? f.rejectCode, updatedAt: rt.now() })
      .where(eq(uploadFiles.id, f.id))
      .run();
  }
}

/** Book or album id of a committed folder, resolved from `source_key` at read time. */
export function itemIdFor(rt: UploadsRuntime, lib: Library, folderRel: string): string | null {
  const key = `${lib.prefix}${folderRel}`;
  const row = rt.db.get<{ id: string }>(
    sql`SELECT id FROM items WHERE library_id = ${lib.id} AND kind IN ('book','album','sermon')
        AND missing_since IS NULL
        AND (source_key = ${key}
             OR (source_key >= ${`${key}#`} AND source_key < ${`${key}$`}))
        LIMIT 1`,
  );
  return row?.id ?? null;
}
