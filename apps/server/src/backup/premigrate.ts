import { mkdirSync } from "node:fs";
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

  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const snapshotPath = join(dir, `pre-migrate-${fileTimestamp(opts.now())}.sqlite`);
  sqlite.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  logger.info({ snapshotPath, pending }, "wrote pre-migration snapshot");
  return { snapshotPath, pending };
}
