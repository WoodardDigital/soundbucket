import Database from "better-sqlite3";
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
  const db = drizzle(sqlite, { schema });
  return { sqlite, db, close: () => sqlite.close() };
}
