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

/** Tags of journal entries not yet applied, in order. */
export function pendingMigrations(sqlite: Sqlite, folder: string = MIGRATIONS_FOLDER): string[] {
  const entries = readJournal(folder).entries;
  const applied = appliedMigrationCount(sqlite);
  return entries.slice(applied).map((e) => e.tag);
}
