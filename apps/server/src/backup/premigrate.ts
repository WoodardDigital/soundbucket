import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Sqlite } from "../db/client.js";
import { appliedMigrationCount, MIGRATIONS_FOLDER, pendingMigrations } from "../db/migrate.js";
import { fileTimestamp } from "../lib/files.js";
import type { Logger } from "../lib/logger.js";

export interface PreMigrationOptions {
  sqlite: Sqlite;
  dataDir: string;
  logger: Logger;
  now: () => Date;
  migrationsFolder?: string;
}

export interface PreMigrationSnapshot {
  snapshotPath: string;
  pending: string[];
}

/** Local snapshots of each kind kept in `<dataDir>/backups`; older ones are deleted. */
export const LOCAL_SNAPSHOTS_KEPT = 3;

/**
 * Write `<dataDir>/backups/<label>-<ts>.sqlite` (VACUUM INTO, synchronous) and keep only the
 * newest `LOCAL_SNAPSHOTS_KEPT` of that label: they sit on the data volume next to the caches.
 */
export function writeLocalSnapshot(opts: {
  sqlite: Sqlite;
  dataDir: string;
  label: string;
  now: () => Date;
  logger?: Logger;
}): string {
  const dir = join(opts.dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${opts.label}-${fileTimestamp(opts.now())}.sqlite`);
  opts.sqlite.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  pruneLocalSnapshots(dir, opts.label, LOCAL_SNAPSHOTS_KEPT, opts.logger);
  return path;
}

/** Delete all but the newest `keep` `<label>-<ts>.sqlite` files in `dir` (names sort by time). */
export function pruneLocalSnapshots(dir: string, label: string, keep: number, logger?: Logger) {
  const re = new RegExp(
    `^${label.replace(/[^a-z0-9-]/gi, "")}-\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z\\.sqlite$`,
  );
  const old = readdirSync(dir)
    .filter((f) => re.test(f))
    .sort()
    .slice(0, -keep);
  for (const f of old) {
    try {
      rmSync(join(dir, f), { force: true });
    } catch {
      // A file we cannot delete only costs space; the next prune tries again.
    }
  }
  if (old.length > 0) logger?.info({ removed: old }, "pruned old local snapshots");
}

/**
 * If the database already has applied migrations and more are pending, write a local snapshot
 * `<dataDir>/backups/pre-migrate-<ts>.sqlite` (VACUUM INTO) and return it. Returns null when no
 * snapshot is needed (fresh database or nothing pending). The caller should then also run a
 * normal backup with reason `pre-migration` when the target is writable.
 */
export function preMigrationSnapshot(opts: PreMigrationOptions): PreMigrationSnapshot | null {
  const { sqlite, dataDir, logger } = opts;
  const folder = opts.migrationsFolder ?? MIGRATIONS_FOLDER;
  if (appliedMigrationCount(sqlite) === 0) return null;
  const pending = pendingMigrations(sqlite, folder);
  if (pending.length === 0) return null;

  const snapshotPath = writeLocalSnapshot({
    sqlite,
    dataDir,
    label: "pre-migrate",
    now: opts.now,
    logger,
  });
  logger.info({ snapshotPath, pending }, "wrote pre-migration snapshot");
  return { snapshotPath, pending };
}
