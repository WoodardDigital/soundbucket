import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type Sqlite = Database.Database;
export type Db = BetterSQLite3Database<typeof schema>;

/** The handle passed to a `db.transaction` callback. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Either, for helpers that run inside or outside a transaction. */
export type DbOrTx = Db | Tx;

/** Run `fn` in an IMMEDIATE transaction (takes the write lock up front: no lock-upgrade failures). */
export function immediate<T>(db: Db, fn: (tx: Tx) => T): T {
  return db.transaction(fn, { behavior: "immediate" });
}

/**
 * A value that changes whenever the database may have changed: `total_changes()` moves on every
 * row written by this connection, `data_version` on every commit by another connection. Lets a
 * read cache reuse a result only while nothing at all was written.
 */
export function changeMark(db: DbOrTx): string {
  const m = db.get<{ c: number; v: number }>(
    sql`SELECT total_changes() AS c, (SELECT data_version FROM pragma_data_version) AS v`,
  );
  return `${m?.c}:${m?.v}`;
}

export interface OpenedDb {
  sqlite: Sqlite;
  db: Db;
  close(): void;
}

/** Open (creating if needed) the SQLite database with the standard pragmas. */
export function openDatabase(path: string): OpenedDb {
  const sqlite = new Database(path);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = NORMAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  // 32 MB page cache (default is 2 MB): list and aggregate queries otherwise refetch pages from the
  // volume. No mmap: the pod's memory limit is tight and mmap can SIGBUS on network storage.
  sqlite.pragma("cache_size = -32768");
  const db = drizzle(sqlite, { schema });
  return { sqlite, db, close: () => sqlite.close() };
}
