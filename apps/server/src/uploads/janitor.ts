/** Janitor: expire, orphan sweep, history, ledger reconcile (PHASE5-SPEC 5a.9). */
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { overlapForm, prefixesOverlap } from "../auth/libraries.js";
import { libraries, uploadedObjects, uploadFiles, uploads } from "../db/schema.js";
import { libraryReadOnly, type UploadsRuntime } from "./context.js";
import { ACTIVE_SESSION, discardFiles, driveCleanup } from "./sessions.js";

const DAY = 86_400_000;
const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TERMINAL_GRACE_MS = 5 * 60_000;
const IN_FLIGHT = ["pending", "uploading", "uploaded", "verifying"] as const;

/**
 * Free ledger rows whose library no longer exists and whose object is really gone (HeadObject, so
 * read-only toward the bucket). The only way quota charged for a deleted library's leftovers is
 * freed. Also used by `soundbucket uploads reconcile`.
 */
export async function reconcileLedger(
  d: {
    db: UploadsRuntime["db"];
    registry: UploadsRuntime["registry"];
    now: () => number;
    onFreed?: () => void;
    onError?: (e: unknown) => void;
  },
  opts: { userId?: string } = {},
): Promise<number> {
  // The bucket is recorded on the row at commit. A row without one (or whose bucket is no longer
  // reachable) is left alone: guessing a bucket could free quota for bytes that still exist.
  const rows = d.db.all<{ id: string; key: string; bucket: string }>(
    sql`SELECT o.id, o.key, o.bucket FROM uploaded_objects o
        WHERE o.deleted_at IS NULL AND o.bucket IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM libraries l WHERE l.id = o.library_id)
        ${opts.userId ? sql`AND o.user_id = ${opts.userId}` : sql``} LIMIT 1000`,
  );
  let freed = 0;
  for (const r of rows) {
    try {
      const store = d.registry.forBucket(r.bucket);
      if ((await store.head(r.key)) === null) {
        d.db
          .update(uploadedObjects)
          .set({ deletedAt: d.now(), deletedReason: "reconcile" })
          .where(eq(uploadedObjects.id, r.id))
          .run();
        freed++;
        d.onFreed?.();
      }
    } catch (e) {
      d.onError?.(e);
    }
  }
  return freed;
}

export function createJanitor(rt: UploadsRuntime) {
  const { db, logger, metrics } = rt;
  const now = () => rt.now(); // read late so tests can move the clock
  let lastOrphanSweep = 0;

  const buckets = (): string[] => {
    const set = new Set<string>([rt.config.s3.bucket, rt.config.uploads.userLibraryBucket]);
    for (const l of db.select({ b: libraries.bucket }).from(libraries).all()) if (l.b) set.add(l.b);
    // Only buckets this server may write to: the janitor never lists or deletes in a read-only one.
    return [...set].filter((b) => rt.isBucketWritable(b));
  };

  /** Prefixes in `bucket` that hold media or backups: libraries, the user root, backups, `_system/`. */
  const guardedPrefixes = (bucket: string, libs: { prefix: string; bucket: string | null }[]) => {
    const out = ["_system/"];
    for (const l of libs) if ((l.bucket ?? rt.config.s3.bucket) === bucket) out.push(l.prefix);
    const u = rt.config.uploads;
    if (u.userLibraryPrefix && u.userLibraryBucket === bucket) out.push(u.userLibraryPrefix);
    const target = rt.config.backup.target;
    if (target.kind === "s3" && target.bucket === bucket && target.prefix) out.push(target.prefix);
    return out;
  };

  async function expire(): Promise<number> {
    const all = db
      .select()
      .from(uploads)
      .where(and(eq(uploads.status, "open"), lt(uploads.expiresAt, now())))
      .all();
    // Sessions on a read-only bucket are left alone (Drive has its own switch).
    const due = all.filter((u) => {
      if (!rt.config.s3.readOnly) return true;
      const l = db.select().from(libraries).where(eq(libraries.id, u.libraryId)).get();
      return l ? !libraryReadOnly(rt, l) : false;
    });
    for (const u of due) {
      await discardFiles(rt, u.id, [...IN_FLIGHT], "expired");
      await driveCleanup(rt, u.id);
      db.update(uploads)
        .set({ status: "expired", updatedAt: now(), completedAt: now() })
        .where(eq(uploads.id, u.id))
        .run();
      metrics.uploads.janitor.inc({ result: "expired" });
      metrics.uploads.sessions.inc({ outcome: "expired" });
    }
    return due.length;
  }

  /** Staging objects: leftovers of finished files, and orphans older than the session TTL. */
  async function sweepStagingObjects(): Promise<void> {
    const staging = rt.config.uploads.stagingPrefix;
    const ttlMs = rt.config.uploads.sessionTtlHours * 3_600_000;
    const shape = new RegExp(`^${escapeRe(staging)}${UUID_RE}/${UUID_RE}$`);
    const allLibraries = db.select().from(libraries).all();
    for (const bucket of buckets()) {
      const guarded = guardedPrefixes(bucket, allLibraries);
      // Never sweep a bucket where staging could contain media or backups.
      if (guarded.some((g) => prefixesOverlap(overlapForm(g), overlapForm(staging)))) {
        logger.error(
          { bucket },
          "upload janitor skipped a bucket whose staging prefix overlaps data",
        );
        continue;
      }
      const store = rt.registry.forBucket(bucket);
      for await (const o of store.list(staging)) {
        // Only objects exactly shaped like `<staging><uuid>/<uuid>`, and never under a library.
        if (!shape.test(o.key) || guarded.some((g) => o.key.startsWith(g))) continue;
        const fileId = o.key.split("/").pop() ?? "";
        const row = db.select().from(uploadFiles).where(eq(uploadFiles.id, fileId)).get();
        const age = now() - (o.lastModified?.getTime() ?? now());
        const finished =
          row && ["committed", "rejected", "cancelled", "expired"].includes(row.status);
        const orphan = !row && age > ttlMs;
        if ((finished && now() - row.updatedAt > TERMINAL_GRACE_MS) || orphan) {
          try {
            await store.delete(o.key);
            metrics.uploads.janitor.inc({ result: "orphan_deleted" });
          } catch (e) {
            metrics.uploads.janitor.inc({ result: "error" });
            logger.warn(
              { err: e instanceof Error ? e.message : String(e) },
              "janitor delete failed",
            );
          }
        }
      }
    }
  }

  async function sweepMultiparts(): Promise<void> {
    const staging = rt.config.uploads.stagingPrefix;
    const ttlMs = rt.config.uploads.sessionTtlHours * 3_600_000;
    for (const bucket of buckets()) {
      const store = rt.registry.forBucket(bucket);
      const found = await store.listMultipartUploads(staging);
      for (const m of found) {
        const row = db.select().from(uploadFiles).where(eq(uploadFiles.stagingKey, m.key)).get();
        const live =
          row && row.s3UploadId === m.uploadId && ["pending", "uploading"].includes(row.status);
        const age = now() - (m.initiated?.getTime() ?? now());
        if (live || age <= ttlMs) continue; // younger entries are never touched
        try {
          await store.abortMultipart(m.key, m.uploadId);
          metrics.uploads.janitor.inc({ result: "orphan_aborted" });
        } catch (e) {
          metrics.uploads.janitor.inc({ result: "error" });
          logger.warn({ err: e instanceof Error ? e.message : String(e) }, "janitor abort failed");
        }
      }
    }
  }

  function history(): void {
    const cutoff = now() - rt.config.uploads.historyDays * DAY;
    db.delete(uploads)
      .where(
        and(
          inArray(uploads.status, ["complete", "partial", "failed", "aborted", "expired"]),
          lt(uploads.updatedAt, cutoff),
        ),
      )
      .run();
  }

  /**
   * Free ledger rows whose library is gone and whose object is really gone. Read-only toward the
   * bucket (HeadObject), so it also works under SB_S3_READ_ONLY and from the CLI.
   */
  const reconcile = (opts: { userId?: string } = {}) =>
    reconcileLedger(
      {
        db,
        registry: rt.registry,
        now,
        onFreed: () => metrics.uploads.janitor.inc({ result: "reconciled" }),
        onError: (e) => {
          metrics.uploads.janitor.inc({ result: "error" });
          logger.warn({ err: e instanceof Error ? e.message : String(e) }, "reconcile head failed");
        },
      },
      opts,
    );

  // The pass in flight: the startup call and cron ticks share it instead of overlapping
  // (two expire() passes would discard the same session twice and double-count the metrics).
  let running: Promise<void> | null = null;
  const pass = async (opts: { startup?: boolean }): Promise<void> => {
    const drive = rt.driveUploads;
    if (rt.readOnly && !drive) return;
    try {
      await expire();
      // Drive staging: skipped inside when SB_DRIVE_READ_ONLY or a credential is not connected.
      // It runs before the S3 sweeps so a bucket problem never starves it.
      if (drive) {
        const r = await drive.sweepOrphans(rt.config.uploads.sessionTtlHours * 3_600_000);
        for (let i = 0; i < r.trashed; i++)
          metrics.uploads.janitor.inc({ result: "orphan_deleted" });
      }
      if (!rt.readOnly) {
        await sweepStagingObjects();
        if (opts.startup || now() - lastOrphanSweep > DAY) {
          await sweepMultiparts();
          lastOrphanSweep = now();
        }
      }
      history();
      if (rt.readOnly) return;
      const last = Number(
        db.get<{ value: string }>(
          sql`SELECT value FROM app_settings WHERE key = 'uploads_last_reconcile'`,
        )?.value ?? 0,
      );
      if (now() - last > 7 * DAY) {
        await reconcile();
        db.run(
          sql`INSERT INTO app_settings (key, value) VALUES ('uploads_last_reconcile', ${String(now())})
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        );
      }
    } catch (e) {
      metrics.uploads.janitor.inc({ result: "error" });
      logger.error({ err: e instanceof Error ? e.message : String(e) }, "upload janitor failed");
    }
  };

  return {
    reconcile,
    expire,
    /** One pass. Skipped entirely when storage is read-only. A call during a pass joins it. */
    run(opts: { startup?: boolean } = {}): Promise<void> {
      running ??= pass(opts).finally(() => {
        running = null;
      });
      return running;
    },
    activeSessions(): number {
      return (
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM uploads WHERE status IN (${ACTIVE_SESSION[0]}, ${ACTIVE_SESSION[1]})`,
        )?.n ?? 0
      );
    },
  };
}
