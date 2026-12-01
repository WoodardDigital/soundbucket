/**
 * Library purge: delete the bucket objects SoundBucket knows belong to one library, then the library.
 *
 * Safety rules, all enforced here (the `uploads` client's write-scope guard is the second line):
 *  1. Only keys that SoundBucket has a row for are ever deleted: the library's `files` rows and its
 *     live `uploaded_objects` ledger rows (podcast preserved copies are `files` rows). The bucket is
 *     never listed to find more.
 *  2. A known key is deleted only if it lies under the library's own prefix. A row whose key is
 *     elsewhere is counted as `skipped` and left alone.
 *  3. A purge is refused (409) when the library's prefix overlaps another library's prefix, the
 *     backups prefix, the upload staging prefix, the user-library root (for admin libraries) or
 *     `_system/`, when storage is read-only, or while an upload into the library is in flight.
 *  4. Rows go only after their objects are confirmed deleted, batch by batch. A batch that still has
 *     failures after its retries leaves the library in `purge_failed` (retryable, with what is left).
 *     The library row itself is removed only when every known object is gone.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { overlapForm, prefixesOverlap } from "../auth/libraries.js";
import { immediate } from "../db/client.js";
import { type Library, libraryPurges, type User, uploadedObjects, uploads } from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import { DELETE_OBJECTS_MAX, unsafeKey } from "../storage/write-scope.js";
import { libraryReadOnly, mediaBucketOf, type UploadsRuntime } from "./context.js";
import { prefixReserved, READ_ONLY_MESSAGE, stagingOverlaps } from "./sessions.js";

const err = (status: number, code: string, message: string) => new HttpError(status, code, message);

export type PurgeBlock = "read_only" | "not_writable" | "overlap";

/** What the delete prompt needs: is purge offered, and what would it delete. */
export interface PurgeOffer {
  available: boolean;
  /** Why not (null when available). `not_writable`: outside any write scope; `overlap`: shares a location. */
  reason: PurgeBlock | null;
  /** Known objects under the library prefix (distinct keys) and their total size. */
  objects: number;
  bytes: number;
  /** Known rows whose key is outside the library prefix: never deleted. */
  skipped: number;
  /** Open or finishing upload sessions into the library (they block a purge). */
  uploadsActive: number;
}

export interface PurgeProgress {
  jobId: string;
  libraryId: string;
  libraryName: string;
  state: "running" | "done" | "purge_failed";
  total: { objects: number; bytes: number };
  deleted: { objects: number; bytes: number };
  /** Objects still in the bucket and known (total minus deleted). */
  remaining: { objects: number; bytes: number };
  failedObjects: number;
  /** A short code or message without keys or bucket names. */
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

/** State of a library's purge as the library list shows it (a `done` purge has no library left). */
export interface LibraryPurgeState {
  state: "running" | "purge_failed";
  jobId: string;
  total: { objects: number; bytes: number };
  deleted: { objects: number; bytes: number };
  remaining: { objects: number; bytes: number };
  failedObjects: number;
  error: string | null;
}

interface KnownObject {
  key: string;
  size: number;
}

const BATCH = DELETE_OBJECTS_MAX;
const ATTEMPTS = 3;
const FINISHED_JOB_TTL_MS = 3_600_000;

export function createPurge(rt: UploadsRuntime, opts: { retryDelayMs?: number } = {}) {
  const { db, now } = rt;
  const retryDelay = opts.retryDelayMs ?? 500;
  const running = new Map<string, Promise<void>>();
  const jobs = new Map<string, { progress: PurgeProgress; requestedBy: string; until: number }>();

  function authorize(user: User, libraryId: string): Library {
    const lib = rt.auth.libraries.get(libraryId);
    const owner = lib !== undefined && lib.ownerUserId === user.id;
    if (!lib) throw err(404, "not_found", "library not found");
    if (user.isAdmin || owner) return lib;
    // Someone with a grant knows the library exists; anyone else must not learn that it does.
    if (rt.auth.libraries.getGrant(libraryId, user.id)) {
      throw err(403, "purge_forbidden", "Only an admin or the library's owner can delete it.");
    }
    throw err(404, "not_found", "library not found");
  }

  /** Why this library's location may not be purged, or null. Never touches the bucket. */
  function blockOf(lib: Library): PurgeBlock | null {
    // Drive libraries have no objects in the bucket; their files are never purged from here.
    if (lib.storageType === "gdrive") return "not_writable";
    if (libraryReadOnly(rt, lib)) return "read_only";
    const form = overlapForm(lib.prefix);
    const bucket = mediaBucketOf(rt, lib);
    if (prefixesOverlap(form, "_system/")) return "not_writable";
    if (stagingOverlaps(rt, lib) || prefixReserved(rt, lib)) return "not_writable";
    const backup = rt.config.backup.target;
    if (
      backup.kind === "s3" &&
      backup.bucket === bucket &&
      prefixesOverlap(form, overlapForm(backup.prefix))
    ) {
      return "not_writable";
    }
    for (const other of rt.auth.libraries.list()) {
      if (other.id === lib.id || other.storageType === "gdrive") continue;
      if (mediaBucketOf(rt, other) !== bucket) continue;
      if (prefixesOverlap(form, overlapForm(other.prefix))) return "overlap";
    }
    return null;
  }

  /** Distinct known keys under the library prefix, plus how many rows lie outside it. */
  function knownObjects(lib: Library): { objects: KnownObject[]; skipped: number } {
    const rows = db.all<{ key: string; size: number }>(
      sql`SELECT key, size FROM files WHERE library_id = ${lib.id}
          UNION ALL
          SELECT key, size FROM uploaded_objects WHERE library_id = ${lib.id} AND deleted_at IS NULL`,
    );
    const seen = new Map<string, number>();
    let skipped = 0;
    for (const r of rows) {
      if (!r.key.startsWith(lib.prefix) || unsafeKey(r.key) !== null) {
        skipped++;
        continue;
      }
      if (!seen.has(r.key)) seen.set(r.key, r.size);
    }
    return { objects: [...seen].map(([key, size]) => ({ key, size })), skipped };
  }

  const activeUploads = (libraryId: string): number =>
    db
      .select({ n: sql<number>`count(*)` })
      .from(uploads)
      .where(and(eq(uploads.libraryId, libraryId), inArray(uploads.status, ["open", "completing"])))
      .get()?.n ?? 0;

  const sum = (xs: KnownObject[]) => ({
    objects: xs.length,
    bytes: xs.reduce((n, x) => n + x.size, 0),
  });

  function offer(lib: Library): PurgeOffer {
    const reason = blockOf(lib);
    const { objects, skipped } = reason ? { objects: [], skipped: 0 } : knownObjects(lib);
    const t = sum(objects);
    return {
      available: reason === null,
      reason,
      objects: t.objects,
      bytes: t.bytes,
      skipped,
      uploadsActive: activeUploads(lib.id),
    };
  }

  const stateRow = (libraryId: string) =>
    db.select().from(libraryPurges).where(eq(libraryPurges.libraryId, libraryId)).get();

  function viewOf(row: typeof libraryPurges.$inferSelect): LibraryPurgeState {
    return {
      state: row.status,
      jobId: row.jobId,
      total: { objects: row.totalObjects, bytes: row.totalBytes },
      deleted: { objects: row.deletedObjects, bytes: row.deletedBytes },
      remaining: {
        objects: Math.max(0, row.totalObjects - row.deletedObjects),
        bytes: Math.max(0, row.totalBytes - row.deletedBytes),
      },
      failedObjects: row.failedObjects,
      error: row.lastError,
    };
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /** Delete one batch with retries. Returns the keys confirmed gone and the keys still failing. */
  async function deleteBatch(
    store: { deleteObjects(keys: string[]): Promise<{ deleted: string[]; errors: unknown[] }> },
    keys: string[],
  ): Promise<{ gone: string[]; failed: string[]; lastError: string | null }> {
    let pending = keys;
    const gone: string[] = [];
    let lastError: string | null = null;
    for (let attempt = 1; attempt <= ATTEMPTS && pending.length > 0; attempt++) {
      if (attempt > 1 && retryDelay > 0) await sleep(retryDelay * 2 ** (attempt - 2));
      try {
        const res = await store.deleteObjects(pending);
        const ok = new Set(res.deleted);
        for (const k of pending) if (ok.has(k)) gone.push(k);
        pending = pending.filter((k) => !ok.has(k));
        if (pending.length > 0) lastError = "storage_refused_some_objects";
      } catch (e) {
        lastError = "storage_error";
        rt.logger.warn({ err: e instanceof Error ? e.message : String(e) }, "purge batch failed");
      }
    }
    return { gone, failed: pending, lastError };
  }

  async function run(
    lib: Library,
    jobId: string,
    actor: User,
    objects: KnownObject[],
  ): Promise<void> {
    const job = jobs.get(jobId);
    if (!job) return;
    const p = job.progress;
    const store = rt.registry.forBucket(mediaBucketOf(rt, lib));
    let fail: string | null = null;
    const flush = () => {
      p.updatedAt = now();
      p.remaining = {
        objects: Math.max(0, p.total.objects - p.deleted.objects),
        bytes: Math.max(0, p.total.bytes - p.deleted.bytes),
      };
      db.update(libraryPurges)
        .set({
          status: p.state === "purge_failed" ? "purge_failed" : "running",
          deletedObjects: p.deleted.objects,
          deletedBytes: p.deleted.bytes,
          failedObjects: p.failedObjects,
          lastError: p.error,
          updatedAt: p.updatedAt,
        })
        .where(eq(libraryPurges.libraryId, lib.id))
        .run();
    };
    try {
      for (let i = 0; i < objects.length; i += BATCH) {
        const batch = objects.slice(i, i + BATCH);
        const sizeOf = new Map(batch.map((o) => [o.key, o.size]));
        const res = await deleteBatch(
          store,
          batch.map((o) => o.key),
        );
        if (res.gone.length > 0) {
          // The objects are gone: now their rows go, and quota is released with them.
          immediate(db, (tx) => {
            const keys = res.gone;
            tx.run(
              sql`UPDATE episodes SET preserve_state = 'none', preserve_next_at = NULL
                  WHERE file_id IN (SELECT id FROM files WHERE library_id = ${lib.id} AND key IN (${sql.join(
                    keys.map((k) => sql`${k}`),
                    sql`, `,
                  )}))`,
            );
            tx.run(
              sql`DELETE FROM files WHERE library_id = ${lib.id} AND key IN (${sql.join(
                keys.map((k) => sql`${k}`),
                sql`, `,
              )})`,
            );
            tx.update(uploadedObjects)
              .set({
                deletedAt: now(),
                deletedReason: sql`CASE WHEN ${uploadedObjects.userId} = ${actor.id} THEN 'user' ELSE 'admin' END`,
              })
              .where(
                and(
                  eq(uploadedObjects.libraryId, lib.id),
                  inArray(uploadedObjects.key, keys),
                  sql`${uploadedObjects.deletedAt} IS NULL`,
                ),
              )
              .run();
          });
          p.deleted.objects += res.gone.length;
          p.deleted.bytes += res.gone.reduce((n, k) => n + (sizeOf.get(k) ?? 0), 0);
        }
        if (res.failed.length > 0) {
          p.failedObjects += res.failed.length;
          fail = res.lastError ?? "storage_error";
          p.error = fail;
        }
        flush();
      }
      if (fail === null) {
        // Everything known is gone. The library goes with its rows; the audit trail keeps the counts.
        rt.auth.libraries.delete(lib.id);
        p.state = "done";
        p.updatedAt = now();
        p.remaining = { objects: 0, bytes: 0 };
        rt.auth.audit.append({
          action: "library.purge",
          actorUserId: actor.id,
          details: {
            libraryId: lib.id,
            name: lib.name,
            userOwned: lib.ownerUserId !== null,
            objects: p.deleted.objects,
            bytes: p.deleted.bytes,
            jobId,
          },
        });
        return;
      }
    } catch (e) {
      fail = "internal_error";
      p.error = fail;
      rt.logger.error({ err: e instanceof Error ? e.message : String(e) }, "library purge crashed");
    }
    p.state = "purge_failed";
    p.error = fail;
    flush();
    rt.auth.audit.append({
      action: "library.purge_failed",
      actorUserId: actor.id,
      details: {
        libraryId: lib.id,
        deleted: p.deleted.objects,
        failed: p.failedObjects,
        remaining: p.remaining.objects,
        jobId,
      },
    });
  }

  function prune(): void {
    const t = now();
    for (const [id, j] of jobs) if (j.progress.state !== "running" && j.until < t) jobs.delete(id);
  }

  return {
    authorize,

    /** The delete prompt's data: purge offer plus any earlier purge state. Reads the DB only. */
    describe(user: User, libraryId: string) {
      const lib = authorize(user, libraryId);
      const row = stateRow(lib.id);
      return {
        library: { id: lib.id, name: lib.name, kind: lib.kind, owned: lib.ownerUserId !== null },
        purge: offer(lib),
        state: row ? viewOf(row) : null,
      };
    },

    /** Start (or retry) a purge. Returns at once; poll `job`. */
    start(user: User, libraryId: string): PurgeProgress {
      const lib = authorize(user, libraryId);
      if (libraryReadOnly(rt, lib)) throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
      if (running.has(lib.id)) throw err(409, "purge_in_progress", "A purge is already running.");
      const block = blockOf(lib);
      if (block === "overlap") {
        throw err(
          409,
          "purge_prefix_overlap",
          "This library's location overlaps another library, so its files cannot be deleted safely.",
        );
      }
      if (block !== null) {
        throw err(
          409,
          "purge_not_writable",
          "This library's location is not one SoundBucket may delete from.",
        );
      }
      if (activeUploads(lib.id) > 0) {
        throw err(
          409,
          "purge_uploads_active",
          "Finish or cancel the uploads into this library first.",
        );
      }
      const { objects } = knownObjects(lib);
      const total = sum(objects);
      const jobId = randomUUID();
      const t = now();
      immediate(db, (tx) => {
        tx.delete(libraryPurges).where(eq(libraryPurges.libraryId, lib.id)).run();
        tx.insert(libraryPurges)
          .values({
            libraryId: lib.id,
            jobId,
            status: "running",
            requestedBy: user.id,
            totalObjects: total.objects,
            totalBytes: total.bytes,
            startedAt: t,
            updatedAt: t,
          })
          .run();
      });
      const progress: PurgeProgress = {
        jobId,
        libraryId: lib.id,
        libraryName: lib.name,
        state: "running",
        total,
        deleted: { objects: 0, bytes: 0 },
        remaining: total,
        failedObjects: 0,
        error: null,
        startedAt: t,
        updatedAt: t,
      };
      prune();
      jobs.set(jobId, { progress, requestedBy: user.id, until: Number.MAX_SAFE_INTEGER });
      const done = run(lib, jobId, user, objects).finally(() => {
        running.delete(lib.id);
        const j = jobs.get(jobId);
        if (j) j.until = now() + FINISHED_JOB_TTL_MS;
      });
      running.set(lib.id, done);
      return { ...progress };
    },

    /** Progress of one job: the requester or any server admin; everyone else gets 404. */
    job(user: User, jobId: string): PurgeProgress {
      const j = jobs.get(jobId);
      if (j && (user.isAdmin || j.requestedBy === user.id)) return { ...j.progress };
      const row = db.select().from(libraryPurges).where(eq(libraryPurges.jobId, jobId)).get();
      const lib = row ? rt.auth.libraries.get(row.libraryId) : undefined;
      if (!row || !lib || (!user.isAdmin && lib.ownerUserId !== user.id)) {
        throw err(404, "not_found", "purge not found");
      }
      const v = viewOf(row);
      return {
        jobId,
        libraryId: lib.id,
        libraryName: lib.name,
        state: v.state,
        total: v.total,
        deleted: v.deleted,
        remaining: v.remaining,
        failedObjects: v.failedObjects,
        error: v.error,
        startedAt: row.startedAt,
        updatedAt: row.updatedAt,
      };
    },

    /** Purge state of libraries, for the admin list. */
    states(): Map<string, LibraryPurgeState> {
      const out = new Map<string, LibraryPurgeState>();
      for (const row of db.select().from(libraryPurges).all()) out.set(row.libraryId, viewOf(row));
      return out;
    },

    isRunning: (libraryId: string) => running.has(libraryId),
    hasState: (libraryId: string) => stateRow(libraryId) !== undefined,

    /** At startup: a purge that was running when the process died is retryable, not lost. */
    recover(): number {
      return db
        .update(libraryPurges)
        .set({ status: "purge_failed", lastError: "interrupted", updatedAt: now() })
        .where(eq(libraryPurges.status, "running"))
        .run().changes;
    },

    async idle(): Promise<void> {
      await Promise.allSettled([...running.values()]);
    },
  };
}

export type PurgeService = ReturnType<typeof createPurge>;
