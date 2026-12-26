import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { migrate as drizzleMigrate } from "drizzle-orm/better-sqlite3/migrator";
import type { Db, Sqlite } from "./client.js";

/** Works from src/db (tsx) and dist/db: both are two levels below apps/server. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

function readJournal(folder: string): Journal {
  return JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8")) as Journal;
}

export function migrate(db: Db, folder: string = MIGRATIONS_FOLDER): void {
  drizzleMigrate(db, { migrationsFolder: folder });
}

/** Number of migrations already applied (0 if the migrations table does not exist). */
export function appliedMigrationCount(sqlite: Sqlite): number {
  const exists = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!exists) return 0;
  const row = sqlite.prepare("SELECT count(*) AS n FROM __drizzle_migrations").get() as {
    n: number;
  };
  return row.n;
}

export interface SchemaAhead {
  /** Migrations recorded in the database. */
  applied: number;
  /** Migrations this build knows (journal entries). */
  known: number;
}

/**
 * Non-null when the database was migrated by a newer build than this one: more migrations are
 * recorded than the journal has, or the newest recorded one is later than the newest journal
 * entry (drizzle orders by that timestamp, so it would silently skip everything). Old code on a
 * newer schema can misread or rewrite rows, so startup refuses it.
 */
export function schemaAhead(
  sqlite: Sqlite,
  folder: string = MIGRATIONS_FOLDER,
): SchemaAhead | null {
  const entries = readJournal(folder).entries;
  if (appliedMigrationCount(sqlite) === 0) return null;
  const row = sqlite
    .prepare("SELECT count(*) AS n, max(created_at) AS last FROM __drizzle_migrations")
    .get() as { n: number; last: number | string | null };
  const lastKnown = entries.reduce((m, e) => Math.max(m, e.when), 0);
  const last = row.last === null ? 0 : Number(row.last);
  if (row.n > entries.length || last > lastKnown) {
    return { applied: row.n, known: entries.length };
  }
  return null;
}

/** Throws a clear error when `schemaAhead` finds a newer schema, unless explicitly allowed. */
export function assertSchemaNotNewer(
  sqlite: Sqlite,
  opts: { allowDowngrade: boolean; warn: (msg: string) => void; folder?: string },
): void {
  const ahead = schemaAhead(sqlite, opts.folder);
  if (!ahead) return;
  const msg =
    `database schema is newer than this build (${ahead.applied} migrations applied, this build knows ${ahead.known}). ` +
    "Run the newer image, or restore the backup taken before the upgrade. " +
    "SB_ALLOW_SCHEMA_DOWNGRADE=true starts anyway (unsupported; old code may misread or rewrite rows).";
  if (!opts.allowDowngrade) throw new Error(`Refusing to start: ${msg}`);
  opts.warn(`SB_ALLOW_SCHEMA_DOWNGRADE=true: starting anyway: ${msg}`);
}

/** Tags of journal entries not yet applied, in order. */
export function pendingMigrations(sqlite: Sqlite, folder: string = MIGRATIONS_FOLDER): string[] {
  const entries = readJournal(folder).entries;
  const applied = appliedMigrationCount(sqlite);
  return entries.slice(applied).map((e) => e.tag);
}
