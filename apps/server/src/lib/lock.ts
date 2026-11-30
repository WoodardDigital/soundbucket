import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

export class LockHeldError extends Error {
  constructor(
    readonly path: string,
    readonly pid: number,
  ) {
    super(`Lock ${path} is held by running process ${pid || "(unknown pid)"}`);
    this.name = "LockHeldError";
  }
}

export interface Lock {
  readonly path: string;
  release(): void;
}

export function lockPath(dataDir: string): string {
  return join(dataDir, "soundbucket.lock");
}

// The lock is a SQLite write lock (POSIX fcntl) on `<dataDir>/soundbucket.lock`, held by an open
// transaction for the life of the holder. Unlike a pid check it works across PID namespaces
// (containers sharing the data volume, where pids and thread ids collide) and the kernel drops
// it when the holder dies, however it dies, so there are no stale locks. The holder's pid is
// stored in the file for error messages only. The file is never deleted: unlinking a lock file
// lets two processes lock different inodes.

const isCode = (err: unknown, code: string) => (err as { code?: string } | null)?.code === code;

function readPid(db: Database.Database): number {
  try {
    const row = db.prepare("SELECT pid FROM holder LIMIT 1").get() as { pid: number } | undefined;
    return row?.pid ?? 0;
  } catch {
    return 0;
  }
}

/** Returns the pid of the live process holding the lock (0 if unknown), or null when free. */
export function lockHolder(path: string): number | null {
  let db: Database.Database;
  try {
    db = new Database(path, { fileMustExist: true, timeout: 250 });
  } catch {
    return null; // no lock file
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return null;
  } catch (err) {
    if (isCode(err, "SQLITE_BUSY")) return readPid(db);
    if (isCode(err, "SQLITE_NOTADB")) return null; // leftover pid file from an older version
    throw err;
  } finally {
    db.close();
  }
}

// Open lock connections, referenced so garbage collection can never close one (and drop the lock).
const held = new Set<Database.Database>();

/** Acquire the lock or throw LockHeldError. Release it with `release()` (or by exiting). */
export function acquireLock(path: string): Lock {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    const db = new Database(path, { timeout: 500 });
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("CREATE TABLE IF NOT EXISTS holder (pid INTEGER NOT NULL)");
      db.exec("DELETE FROM holder");
      db.prepare("INSERT INTO holder (pid) VALUES (?)").run(process.pid);
      db.exec("COMMIT");
      // Hold the write lock from here on. Losing a race in the gap above just means BUSY here.
      db.exec("BEGIN IMMEDIATE");
    } catch (err) {
      db.close();
      if (isCode(err, "SQLITE_NOTADB") && attempt === 0) {
        rmSync(path, { force: true }); // leftover pid file from an older version
        continue;
      }
      if (isCode(err, "SQLITE_BUSY")) throw new LockHeldError(path, lockHolder(path) ?? 0);
      throw err;
    }
    held.add(db);
    return {
      path,
      release() {
        if (!held.delete(db)) return;
        db.close(); // rolls back the empty transaction and drops the lock
      },
    };
  }
}
