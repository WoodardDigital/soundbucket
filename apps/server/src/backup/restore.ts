import { mkdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseCheck } from "../db/check.js";
import { decompressFile, fileTimestamp, removeQuietly, sha256File } from "../lib/files.js";
import type { Logger } from "../lib/logger.js";
import { checkDatabaseFileAsync } from "./check-async.js";
import type { BackupStore } from "./store.js";

export class BackupVerificationError extends Error {
  constructor(
    readonly backupName: string,
    message: string,
  ) {
    super(`Backup ${backupName} failed verification: ${message}`);
    this.name = "BackupVerificationError";
  }
}

export class RestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreError";
  }
}

export interface MaterializedBackup {
  sha256: string;
  size: number;
  check: DatabaseCheck;
}

/**
 * Download `name`, check size and sha256 against store metadata, decompress to `dest` and run
 * checkDatabaseFile on the result. Throws BackupVerificationError on any problem (and removes
 * `dest`). Intermediate files live in `workDir` and are always removed.
 */
export async function materializeBackup(
  store: BackupStore,
  name: string,
  workDir: string,
  dest: string,
): Promise<MaterializedBackup> {
  await mkdir(workDir, { recursive: true });
  const compressed = join(workDir, `dl-${fileTimestamp()}-${name}`);
  try {
    const head = await store.head(name);
    if (!head) throw new BackupVerificationError(name, "not found in store");
    const expected = head.metadata.sha256;
    if (!expected) throw new BackupVerificationError(name, "no sha256 metadata recorded");
    await store.download(name, compressed);
    const size = (await stat(compressed)).size;
    if (size !== head.size) {
      throw new BackupVerificationError(name, `size ${size} does not match stored ${head.size}`);
    }
    const sha256 = await sha256File(compressed);
    if (sha256 !== expected) {
      throw new BackupVerificationError(
        name,
        `sha256 ${sha256} does not match recorded ${expected}`,
      );
    }
    try {
      await decompressFile(compressed, dest);
    } catch (err) {
      throw new BackupVerificationError(
        name,
        `cannot decompress: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const check = await checkDatabaseFileAsync(dest);
    if (!check.ok) throw new BackupVerificationError(name, check.problems.join("; "));
    // The check opens the file, which can leave empty -wal/-shm files beside it. They belong to
    // the temp name, so drop them: a restored database must not inherit a stray journal.
    await removeQuietly(`${dest}-wal`, `${dest}-shm`);
    return { sha256, size, check };
  } catch (err) {
    await removeQuietly(dest, `${dest}-wal`, `${dest}-shm`);
    throw err;
  } finally {
    await removeQuietly(compressed);
  }
}

export interface RestoreOptions {
  store: BackupStore;
  /** Specific backup; when omitted the newest valid one is used, falling back to older ones. */
  name?: string;
  dbPath: string;
  tmpDir: string;
  force: boolean;
  logger: Logger;
}

export interface RestoreResult {
  name: string;
  sha256: string;
  /** Paths the previous database files were moved to (empty if there were none). */
  movedAside: string[];
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Restore a backup into `dbPath`. Works with no database open; never opens `dbPath` itself. */
export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const { store, dbPath, tmpDir, force, logger } = opts;
  if ((await exists(dbPath)) && !force) {
    throw new RestoreError(
      `Database ${dbPath} already exists; refusing to overwrite without force`,
    );
  }

  let candidates: string[];
  if (opts.name) {
    candidates = [opts.name];
  } else {
    candidates = (await store.list()).map((e) => e.name);
    if (candidates.length === 0) throw new RestoreError(`No backups found in ${store.description}`);
  }

  await mkdir(dirname(dbPath), { recursive: true });
  const restoreTmp = `${dbPath}.restore-tmp`;
  let chosen: { name: string; sha256: string } | undefined;
  let lastError: unknown;
  for (const name of candidates) {
    try {
      const res = await materializeBackup(store, name, tmpDir, restoreTmp);
      chosen = { name, sha256: res.sha256 };
      break;
    } catch (err) {
      lastError = err;
      if (opts.name) throw err;
      logger.warn({ backup: name, err: String(err) }, "skipping unusable backup during restore");
    }
  }
  if (!chosen) {
    throw new RestoreError(
      `No valid backup in ${store.description}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  const moves: { src: string; dest: string }[] = [];
  try {
    const ts = fileTimestamp();
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = `${dbPath}${suffix}`;
      if (!(await exists(src))) continue;
      const dest = `${dbPath}.pre-restore-${ts}${suffix}`;
      await rename(src, dest);
      moves.push({ src, dest });
    }
    await rename(restoreTmp, dbPath);
  } catch (err) {
    // Put the previous database back so a failed restore never leaves no (or a mixed) database.
    for (const { src, dest } of moves.reverse()) {
      await rename(dest, src).catch((e: unknown) =>
        logger.error({ from: dest, to: src, err: String(e) }, "could not move database back"),
      );
    }
    await removeQuietly(restoreTmp, `${restoreTmp}-wal`, `${restoreTmp}-shm`);
    throw err;
  }
  const movedAside = moves.map((m) => m.dest);
  logger.info(
    { backup: chosen.name, movedAside: movedAside.map((p) => basename(p)) },
    "restored backup",
  );
  return { name: chosen.name, sha256: chosen.sha256, movedAside };
}
