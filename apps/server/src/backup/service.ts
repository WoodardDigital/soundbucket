import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkSnapshotCounts } from "../db/check.js";
import type { Sqlite } from "../db/client.js";
import type { BackupRunKind } from "../db/schema.js";
import { compressFile, fileTimestamp, removeQuietly, sha256File } from "../lib/files.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import { checkDatabaseFileAsync } from "./check-async.js";
import {
  type CountsFile,
  findShrinks,
  MAX_HELD_PRUNES,
  readCounts,
  writeCounts,
} from "./counts.js";
import { formatBackupName } from "./names.js";
import { materializeBackup } from "./restore.js";
import { type RetentionPolicy, selectBackupsToKeep } from "./retention.js";
import type { BackupEntry, BackupStore } from "./store.js";

export type BackupMetrics = Pick<
  Metrics,
  | "backupLastSuccessTimestamp"
  | "backupLastSizeBytes"
  | "backupFailures"
  | "backupLastVerifyOk"
  | "backupLastVerifyTimestamp"
  | "backupDurationSeconds"
  | "backupShrinkTotal"
>;

export interface BackupServiceDeps {
  sqlite: Sqlite;
  store: BackupStore;
  logger: Logger;
  metrics: BackupMetrics;
  now: () => Date;
  tmpDir: string;
  appVersion: string;
  retention: RetentionPolicy;
}

export interface BackupResult {
  name: string;
  sizeBytes: number;
  sha256: string;
}

export interface VerifyResult {
  ok: boolean;
  name: string;
  error?: string;
}

export interface PruneResult {
  kept: string[];
  deleted: string[];
}

export class NoBackupsError extends Error {
  constructor(description: string) {
    super(`No backups found in ${description}`);
    this.name = "NoBackupsError";
  }
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class BackupShutdownError extends Error {
  constructor() {
    super("Backup service is shutting down");
    this.name = "BackupShutdownError";
  }
}

export class BackupService {
  private inflight: Promise<BackupResult> | undefined;
  /** Every running create/verify/prune, so shutdown can wait for them before closing the DB. */
  private readonly running = new Set<Promise<unknown>>();
  private closing = false;

  constructor(private readonly deps: BackupServiceDeps) {}

  get description(): string {
    return this.deps.store.description;
  }

  private record(row: {
    kind: BackupRunKind;
    reason?: string;
    startedAt: number;
    ok: boolean;
    name?: string;
    sizeBytes?: number;
    sha256?: string;
    error?: string;
  }): void {
    try {
      this.deps.sqlite
        .prepare(
          `INSERT INTO backup_runs (kind, reason, started_at, finished_at, ok, name, size_bytes, sha256, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.kind,
          row.reason ?? null,
          row.startedAt,
          this.deps.now().getTime(),
          row.ok ? 1 : 0,
          row.name ?? null,
          row.sizeBytes ?? null,
          row.sha256 ?? null,
          row.error ?? null,
        );
    } catch (err) {
      this.deps.logger.error({ err: errMsg(err) }, "failed to record backup_runs row");
    }
  }

  list(): Promise<BackupEntry[]> {
    return this.deps.store.list();
  }

  private track<T>(start: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new BackupShutdownError());
    const p = start();
    this.running.add(p);
    const done = () => this.running.delete(p);
    p.then(done, done);
    return p;
  }

  /**
   * Refuse new work and wait (at most `timeoutMs`) for running backups/verifies to finish, so the
   * database can be closed safely afterwards. Resolves true if everything finished in time.
   */
  async close(timeoutMs: number): Promise<boolean> {
    this.closing = true;
    if (this.running.size === 0) return true;
    this.deps.logger.info({ running: this.running.size }, "waiting for backup work to finish");
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      Promise.allSettled([...this.running]).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!finished) {
      this.deps.logger.warn({ timeoutMs }, "backup work still running at shutdown; abandoning it");
    }
    return finished;
  }

  /** Single-flight: a concurrent call awaits and shares the in-flight backup's result. */
  create(reason: string): Promise<BackupResult> {
    if (this.inflight) {
      this.deps.logger.info({ reason }, "backup already running; awaiting it");
      return this.inflight;
    }
    const p = this.track(() => this.doCreate(reason)).finally(() => {
      this.inflight = undefined;
    });
    this.inflight = p;
    return p;
  }

  private async doCreate(reason: string): Promise<BackupResult> {
    const { sqlite, store, logger, metrics, now, tmpDir } = this.deps;
    const startedAt = now().getTime();
    const stamp = now();
    const name = formatBackupName(stamp);
    const snap = join(tmpDir, `snap-${fileTimestamp(stamp)}.sqlite`);
    const packed = `${snap}.zst`;
    const t0 = performance.now();
    try {
      await mkdir(tmpDir, { recursive: true });
      await removeQuietly(snap, packed);
      // Online backup copies in steps and yields to the event loop between them; the checks run
      // in a worker against the copy, never against the live database.
      await sqlite.backup(snap);
      const check = await checkDatabaseFileAsync(snap);
      if (!check.ok)
        throw new Error(`snapshot failed integrity check: ${check.problems.join("; ")}`);
      const insane = checkSnapshotCounts(sqlite, check.tableCounts);
      if (insane.length > 0) throw new Error(`snapshot failed sanity check: ${insane.join("; ")}`);
      await compressFile(snap, packed);
      const sha256 = await sha256File(packed);
      await store.put(name, packed, {
        sha256,
        "app-version": this.deps.appVersion,
        "migration-count": String(check.migrationCount),
      });
      const head = await store.head(name);
      const { size } = await stat(packed);
      if (!head) throw new Error("uploaded backup not found afterwards");
      if (head.size !== size) throw new Error(`stored size ${head.size} != local size ${size}`);
      if (head.metadata.sha256 !== sha256) throw new Error("stored sha256 metadata mismatch");

      metrics.backupLastSuccessTimestamp.set(now().getTime() / 1000);
      metrics.backupLastSizeBytes.set(size);
      this.record({ kind: "backup", reason, startedAt, ok: true, name, sizeBytes: size, sha256 });
      logger.info({ name, sizeBytes: size, reason, store: store.description }, "backup created");
      await removeQuietly(snap, packed);
      try {
        if (await this.shrinkGuard(check.tableCounts)) {
          logger.error("pruning old backups skipped: a watched table shrank since the last backup");
        } else {
          await this.doPrune(); // part of this create (already tracked)
        }
      } catch (err) {
        logger.error({ err: errMsg(err) }, "prune after backup failed");
      }
      return { name, sizeBytes: size, sha256 };
    } catch (err) {
      metrics.backupFailures.inc({ kind: "backup" });
      this.record({ kind: "backup", reason, startedAt, ok: false, name, error: errMsg(err) });
      logger.error({ err: errMsg(err), reason }, "backup failed");
      throw err;
    } finally {
      metrics.backupDurationSeconds.observe((performance.now() - t0) / 1000);
      await removeQuietly(snap, packed, `${snap}-wal`, `${snap}-shm`);
    }
  }

  /**
   * Compare the new backup's table counts with the last healthy backup (kept in a small file next
   * to the backups). Returns true when a watched table shrank sharply: the caller then keeps the
   * older backups, which may be the only copies from before the loss. The hold lasts about a week
   * of runs, then the smaller counts become the new baseline (a deliberate big delete).
   */
  private async shrinkGuard(counts: Record<string, number>): Promise<boolean> {
    const { store, logger, metrics, tmpDir } = this.deps;
    let prev: CountsFile | null = null;
    try {
      prev = await readCounts(store, tmpDir);
    } catch (err) {
      logger.warn({ err: errMsg(err) }, "could not read backup counts; skipping the shrink check");
    }
    const shrinks = prev ? findShrinks(prev.baseline, counts) : [];
    const hold = shrinks.length > 0 && (prev?.held ?? 0) < MAX_HELD_PRUNES;
    if (shrinks.length > 0) {
      for (const s of shrinks) metrics.backupShrinkTotal.inc({ table: s.table });
      logger.error({ shrinks, held: prev?.held, baseline: prev?.baselineName }, "backup shrank");
    }
    try {
      await writeCounts(
        store,
        tmpDir,
        hold && prev
          ? { ...prev, held: prev.held + 1 }
          : { baseline: counts, baselineName: formatBackupName(this.deps.now()), held: 0 },
      );
    } catch (err) {
      logger.warn({ err: errMsg(err) }, "could not write backup counts");
    }
    return hold;
  }

  /** Verify `name` (default: newest). Verification failures are reported, not thrown. */
  verify(name?: string): Promise<VerifyResult> {
    return this.track(() => this.doVerify(name));
  }

  private async doVerify(name?: string): Promise<VerifyResult> {
    const { store, logger, metrics, now, tmpDir } = this.deps;
    const target = name ?? (await store.list())[0]?.name;
    if (!target) throw new NoBackupsError(store.description);
    const startedAt = now().getTime();
    const dest = join(tmpDir, `verify-${fileTimestamp(now())}.sqlite`);
    try {
      const res = await materializeBackup(store, target, tmpDir, dest);
      metrics.backupLastVerifyOk.set(1);
      metrics.backupLastVerifyTimestamp.set(now().getTime() / 1000);
      this.record({
        kind: "verify",
        startedAt,
        ok: true,
        name: target,
        sizeBytes: res.size,
        sha256: res.sha256,
      });
      logger.info({ name: target }, "backup verified");
      return { ok: true, name: target };
    } catch (err) {
      metrics.backupLastVerifyOk.set(0);
      metrics.backupLastVerifyTimestamp.set(now().getTime() / 1000);
      metrics.backupFailures.inc({ kind: "verify" });
      this.record({ kind: "verify", startedAt, ok: false, name: target, error: errMsg(err) });
      logger.error({ name: target, err: errMsg(err) }, "backup verification failed");
      return { ok: false, name: target, error: errMsg(err) };
    } finally {
      await removeQuietly(dest, `${dest}-wal`, `${dest}-shm`);
    }
  }

  prune(): Promise<PruneResult> {
    return this.track(() => this.doPrune());
  }

  private async doPrune(): Promise<PruneResult> {
    const { store, logger, metrics, now, retention } = this.deps;
    const startedAt = now().getTime();
    const entries = await store.list();
    const keep = selectBackupsToKeep(
      entries.map((e) => e.date),
      retention,
    );
    const kept: string[] = [];
    const deleted: string[] = [];
    let failure: unknown;
    for (const e of entries) {
      if (keep.has(e.date.getTime())) {
        kept.push(e.name);
        continue;
      }
      try {
        await store.delete(e.name);
        deleted.push(e.name);
      } catch (err) {
        failure ??= err;
        kept.push(e.name);
        logger.error({ name: e.name, err: errMsg(err) }, "failed to delete old backup");
      }
    }
    if (failure) {
      metrics.backupFailures.inc({ kind: "prune" });
      this.record({ kind: "prune", startedAt, ok: false, error: errMsg(failure) });
    } else if (deleted.length > 0) {
      this.record({ kind: "prune", startedAt, ok: true, reason: `deleted ${deleted.length}` });
      logger.info({ deleted }, "pruned old backups");
    }
    return { kept, deleted };
  }
}

/** Seed the backup gauges from backup_runs (call once at startup, after migrations). */
export function seedBackupMetrics(sqlite: Sqlite, metrics: BackupMetrics): void {
  type Row = {
    finished_at: number | null;
    started_at: number;
    ok: number;
    size_bytes: number | null;
  };
  const lastBackup = sqlite
    .prepare(
      "SELECT finished_at, started_at, ok, size_bytes FROM backup_runs WHERE kind = 'backup' AND ok = 1 ORDER BY id DESC LIMIT 1",
    )
    .get() as Row | undefined;
  if (lastBackup) {
    metrics.backupLastSuccessTimestamp.set(
      (lastBackup.finished_at ?? lastBackup.started_at) / 1000,
    );
    if (lastBackup.size_bytes !== null) metrics.backupLastSizeBytes.set(lastBackup.size_bytes);
  }
  const lastVerify = sqlite
    .prepare(
      "SELECT finished_at, started_at, ok, size_bytes FROM backup_runs WHERE kind = 'verify' ORDER BY id DESC LIMIT 1",
    )
    .get() as Row | undefined;
  if (lastVerify) {
    metrics.backupLastVerifyOk.set(lastVerify.ok ? 1 : 0);
    metrics.backupLastVerifyTimestamp.set((lastVerify.finished_at ?? lastVerify.started_at) / 1000);
  }
}
