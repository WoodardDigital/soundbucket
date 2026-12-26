import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type Library, libraries, type ScanTrigger, scanRuns } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import {
  cancelPurgeHolds,
  listPurgeHolds,
  type PurgeHold,
  releasePurgeHolds,
} from "./purge-hold.js";
import {
  emptyCounts,
  type LibraryScanner,
  MAX_SCOPES,
  normalizeScope,
  type ScanCounts,
} from "./scanner.js";

export interface ScanRunView {
  id: string;
  libraryId: string;
  trigger: ScanTrigger;
  full: boolean;
  /** Library-relative folder prefixes of a targeted ("folder") scan; `null` for a whole-library run. */
  scope: string[] | null;
  status: "running" | "ok" | "failed" | "interrupted";
  startedAt: number;
  finishedAt: number | null;
  counts: ScanCounts;
  error: string | null;
  /** `missing_guard` when the run stopped at the missing-files safety guard (a forced scan overrides it). */
  errorCode: "missing_guard" | null;
  warnings: string[];
}

type Row = typeof scanRuns.$inferSelect;

export function toRunView(r: Row): ScanRunView {
  let warnings: string[] = [];
  if (r.warningsJson) {
    try {
      warnings = JSON.parse(r.warningsJson) as string[];
    } catch {
      warnings = [];
    }
  }
  let scope: string[] | null = null;
  if (r.scopeJson) {
    try {
      const parsed = JSON.parse(r.scopeJson) as unknown;
      if (Array.isArray(parsed)) scope = parsed.filter((s): s is string => typeof s === "string");
    } catch {
      scope = null;
    }
  }
  return {
    id: r.id,
    libraryId: r.libraryId,
    trigger: r.trigger,
    full: r.full,
    scope,
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    counts: {
      listed: r.listed ?? 0,
      new: r.filesNew ?? 0,
      changed: r.filesChanged ?? 0,
      unchanged: r.filesUnchanged ?? 0,
      missing: r.filesMissing ?? 0,
      purged: r.filesPurged ?? 0,
      probed: r.probed ?? 0,
      probeFailed: r.probeFailed ?? 0,
      relinked: r.relinked,
      filesRelinked: r.filesRelinked,
      items: r.itemsTotal ?? 0,
    },
    error: r.error,
    errorCode: r.error?.startsWith("refusing to mark ") ? "missing_guard" : null,
    warnings,
  };
}

export interface ScanServiceDeps {
  db: Db;
  scanner: Pick<LibraryScanner, "scan">;
  /** Scanner for `music` libraries; without one they are scanned by `scanner`. */
  musicScanner?: Pick<LibraryScanner, "scan">;
  logger: Logger;
  metrics: Pick<
    Metrics,
    "scanRuns" | "scanDuration" | "scanRunning" | "scanLastSuccess" | "scanObjectsListed"
  >;
  now: () => number;
}

/** One run of a library: queued, or (once `started`) executing. */
interface Slot {
  runId: string;
  trigger: ScanTrigger;
  /** `null` = whole library. */
  scope: Set<string> | null;
  full: boolean;
  force: boolean;
  /** Full keys the Drive change feed reported removed; they accumulate until the scan starts. */
  confirmedGone: Set<string>;
  /** True once the scan has begun (the scope is frozen from then on). */
  started: boolean;
}

/** What a prepare hook may report back: keys its refresh saw removed. */
export interface PrepareOutcome {
  confirmedGone?: string[];
}

export type RunFinishedListener = (run: ScanRunView) => void;

/**
 * Background scan jobs: at most one run per library, library scans one after another (a global
 * queue). Starting returns at once with the run row; a run row is created `running` when queued.
 *
 * Per library there is the current run (`cur`: queued or running) and at most one queued run
 * behind it (`next`). Targeted scans (5a.8) requested while a run is executing are unioned into one
 * queued scoped run; a queued whole-library run absorbs them.
 */
export class ScanService {
  private readonly cur = new Map<string, Slot>();
  private readonly next = new Map<string, Slot>();
  private readonly listeners: RunFinishedListener[] = [];
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  private prepareHook:
    | ((
        lib: Library,
        ctx: { trigger: ScanTrigger; full: boolean; scoped: boolean },
      ) => Promise<PrepareOutcome | undefined>)
    | null = null;

  constructor(private readonly d: ScanServiceDeps) {}

  /** Work to do before a run lists its library (Drive refreshes its node cache here). */
  setPrepare(
    fn: (
      lib: Library,
      ctx: { trigger: ScanTrigger; full: boolean; scoped: boolean },
    ) => Promise<PrepareOutcome | undefined>,
  ): void {
    this.prepareHook = fn;
  }

  /** Mark rows left `running` by a previous process as `interrupted`. */
  recoverInterrupted(): number {
    return this.d.db
      .update(scanRuns)
      .set({ status: "interrupted", finishedAt: this.d.now() })
      .where(eq(scanRuns.status, "running"))
      .run().changes;
  }

  /**
   * Call `cb` after a run's row is final (`ok`, `failed` or `interrupted`). Errors in `cb` are
   * swallowed. Returns the function that removes the listener.
   */
  onRunFinished(cb: RunFinishedListener): () => void {
    this.listeners.push(cb);
    return () => {
      const i = this.listeners.indexOf(cb);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  private view(runId: string): ScanRunView {
    return toRunView(this.d.db.select().from(scanRuns).where(eq(scanRuns.id, runId)).get() as Row);
  }

  private notify(runId: string): void {
    if (this.listeners.length === 0) return;
    const row = this.d.db.select().from(scanRuns).where(eq(scanRuns.id, runId)).get();
    if (!row) return;
    const run = toRunView(row);
    for (const cb of [...this.listeners]) {
      try {
        cb(run);
      } catch (err) {
        this.d.logger.warn(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "scan listener failed",
        );
      }
    }
  }

  private scopeJson(scope: Set<string> | null): string | null {
    return scope ? JSON.stringify([...scope].sort()) : null;
  }

  private create(
    libraryId: string,
    trigger: ScanTrigger,
    slot: Omit<Slot, "runId" | "started" | "trigger" | "confirmedGone"> & {
      confirmedGone?: Iterable<string>;
    },
  ): Slot {
    const runId = randomUUID();
    this.d.db
      .insert(scanRuns)
      .values({
        id: runId,
        libraryId,
        trigger,
        full: slot.full,
        scopeJson: this.scopeJson(slot.scope),
        status: "running",
        startedAt: this.d.now(),
      })
      .run();
    return {
      ...slot,
      confirmedGone: new Set(slot.confirmedGone ?? []),
      runId,
      trigger,
      started: false,
    };
  }

  private enqueue(libraryId: string, slot: Slot): void {
    this.cur.set(libraryId, slot);
    this.chain = this.chain.then(() => this.execute(libraryId, slot)).catch(() => undefined);
  }

  /** Turn a queued run into a whole-library run (it absorbs every scope). */
  private absorb(slot: Slot, trigger: ScanTrigger, opts: { full?: boolean }): void {
    slot.scope = null;
    slot.full = opts.full ?? false;
    // A forced scoped run (a delete) must not become a forced whole-library run.
    slot.force = false;
    slot.trigger = trigger;
    this.d.db
      .update(scanRuns)
      .set({ scopeJson: null, full: slot.full, trigger })
      .where(eq(scanRuns.id, slot.runId))
      .run();
  }

  start(
    library: Pick<Library, "id">,
    opts: {
      trigger: ScanTrigger;
      full?: boolean;
      force?: boolean;
      confirmedGone?: Iterable<string>;
    },
  ): { run: ScanRunView; alreadyRunning: boolean } {
    const id = library.id;
    const cur = this.cur.get(id);
    if (!cur) {
      const slot = this.create(id, opts.trigger, {
        scope: null,
        full: opts.full ?? false,
        force: opts.force ?? false,
        confirmedGone: opts.confirmedGone,
      });
      this.enqueue(id, slot);
      return { run: this.view(slot.runId), alreadyRunning: false };
    }
    if (cur.scope === null) {
      if (!cur.started) {
        for (const k of opts.confirmedGone ?? []) cur.confirmedGone.add(k);
        if (opts.full && !cur.full) {
          cur.full = true;
          this.d.db.update(scanRuns).set({ full: true }).where(eq(scanRuns.id, cur.runId)).run();
        }
      }
      return { run: this.view(cur.runId), alreadyRunning: true };
    }
    if (!cur.started && cur.scope !== null) {
      // Queued scoped run that has not listed yet: the whole-library run replaces it.
      this.absorb(cur, opts.trigger, opts);
      for (const k of opts.confirmedGone ?? []) cur.confirmedGone.add(k);
      cur.force = opts.force ?? false;
      return { run: this.view(cur.runId), alreadyRunning: false };
    }
    // A scoped run is executing: the whole-library run waits behind it.
    const nxt = this.next.get(id);
    if (!nxt) {
      const slot = this.create(id, opts.trigger, {
        scope: null,
        full: opts.full ?? false,
        force: opts.force ?? false,
        confirmedGone: opts.confirmedGone,
      });
      this.next.set(id, slot);
      return { run: this.view(slot.runId), alreadyRunning: false };
    }
    if (nxt.scope === null) {
      for (const k of opts.confirmedGone ?? []) nxt.confirmedGone.add(k);
      if (opts.full && !nxt.full) {
        nxt.full = true;
        this.d.db.update(scanRuns).set({ full: true }).where(eq(scanRuns.id, nxt.runId)).run();
      }
      return { run: this.view(nxt.runId), alreadyRunning: true };
    }
    this.absorb(nxt, opts.trigger, opts);
    for (const k of opts.confirmedGone ?? []) nxt.confirmedGone.add(k);
    nxt.force = opts.force ?? false;
    return { run: this.view(nxt.runId), alreadyRunning: false };
  }

  /**
   * Targeted scan of library-relative folder prefixes (each ending `/`). More than `MAX_SCOPES`
   * folders (or an empty or invalid scope) becomes a whole-library run. Scopes requested while a run
   * is executing are unioned into one queued scoped run; a queued whole-library run absorbs them.
   * `alreadyRunning` is true when the request joined a run that was already queued.
   */
  startScoped(
    library: Pick<Library, "id">,
    scope: string[],
    opts: { trigger: ScanTrigger; force?: boolean; confirmedGone?: Iterable<string> },
  ): { run: ScanRunView; alreadyRunning: boolean } {
    const id = library.id;
    const norm = scope.length > MAX_SCOPES ? null : normalizeScope(scope);
    if (norm === null)
      return this.start(library, {
        trigger: opts.trigger,
        force: opts.force,
        confirmedGone: opts.confirmedGone,
      });
    const force = opts.force ?? false;
    const join = (slot: Slot): { run: ScanRunView; alreadyRunning: boolean } => {
      if (!slot.started) for (const k of opts.confirmedGone ?? []) slot.confirmedGone.add(k);
      if (slot.scope === null) return { run: this.view(slot.runId), alreadyRunning: true };
      const merged = normalizeScope([...slot.scope, ...norm]);
      if (merged === null) {
        // Over the limit: the queued run becomes a whole-library run.
        this.absorb(slot, opts.trigger, {});
        return { run: this.view(slot.runId), alreadyRunning: true };
      }
      slot.scope = new Set(merged);
      slot.force = slot.force || force;
      this.d.db
        .update(scanRuns)
        .set({ scopeJson: this.scopeJson(slot.scope) })
        .where(eq(scanRuns.id, slot.runId))
        .run();
      return { run: this.view(slot.runId), alreadyRunning: true };
    };
    const cur = this.cur.get(id);
    if (!cur) {
      const slot = this.create(id, opts.trigger, {
        scope: new Set(norm),
        full: false,
        force,
        confirmedGone: opts.confirmedGone,
      });
      this.enqueue(id, slot);
      return { run: this.view(slot.runId), alreadyRunning: false };
    }
    // Not started yet: it has not listed, so the new scopes can still ride along.
    if (!cur.started) return join(cur);
    const nxt = this.next.get(id);
    if (nxt) return join(nxt);
    const slot = this.create(id, opts.trigger, {
      scope: new Set(norm),
      full: false,
      force,
      confirmedGone: opts.confirmedGone,
    });
    this.next.set(id, slot);
    return { run: this.view(slot.runId), alreadyRunning: false };
  }

  private async execute(libraryId: string, slot: Slot): Promise<void> {
    const { db, logger, metrics, now } = this.d;
    const runId = slot.runId;
    slot.started = true;
    const t0 = now();
    try {
      if (this.closed) {
        db.update(scanRuns)
          .set({ status: "interrupted", finishedAt: now() })
          .where(eq(scanRuns.id, runId))
          .run();
        this.notify(runId);
        return;
      }
      const lib = db.select().from(libraries).where(eq(libraries.id, libraryId)).get();
      if (!lib) return; // deleted while queued: the run row went with it
      metrics.scanRunning.set(1);
      if (this.prepareHook) {
        try {
          const out = await this.prepareHook(lib, {
            trigger: slot.trigger,
            full: slot.full,
            scoped: slot.scope !== null,
          });
          for (const k of out?.confirmedGone ?? []) slot.confirmedGone.add(k);
        } catch (err) {
          // A refresh that could not run (credential, quota, too many files): the run fails with a
          // plain reason and the library is left exactly as it was.
          const message =
            err instanceof Error && err.name === "PrepareError" ? err.message : "internal error";
          const finishedAt = now();
          db.update(scanRuns)
            .set({ status: "failed", finishedAt, error: message })
            .where(eq(scanRuns.id, runId))
            .run();
          metrics.scanRuns.inc({ library: libraryId, outcome: "failed" });
          logger.warn({ libraryId, runId, error: message }, "scan could not start");
          this.notify(runId);
          return;
        }
      }
      const scanner =
        lib.kind === "music" ? (this.d.musicScanner ?? this.d.scanner) : this.d.scanner;
      const scope = slot.scope ? [...slot.scope].sort() : undefined;
      const res = await scanner.scan(lib, {
        runId,
        full: slot.full,
        force: slot.force,
        ...(slot.confirmedGone.size > 0 ? { confirmedGone: slot.confirmedGone } : {}),
        ...(scope ? { scope } : {}),
      });
      const finishedAt = now();
      const c = res.counts;
      db.update(scanRuns)
        .set({
          status: res.ok ? "ok" : "failed",
          finishedAt,
          listed: c.listed,
          filesNew: c.new,
          filesChanged: c.changed,
          filesUnchanged: c.unchanged,
          filesMissing: c.missing,
          filesPurged: c.purged,
          probed: c.probed,
          probeFailed: c.probeFailed,
          relinked: c.relinked,
          filesRelinked: c.filesRelinked ?? 0,
          itemsTotal: c.items,
          error: res.ok ? null : res.error,
          warningsJson: res.warnings.length > 0 ? JSON.stringify(res.warnings) : null,
        })
        .where(eq(scanRuns.id, runId))
        .run();
      metrics.scanRuns.inc({ library: libraryId, outcome: res.ok ? "ok" : "failed" });
      metrics.scanDuration.observe({ library: libraryId }, (finishedAt - t0) / 1000);
      metrics.scanObjectsListed.set({ library: libraryId }, c.listed);
      if (res.ok) metrics.scanLastSuccess.set({ library: libraryId }, finishedAt / 1000);
      const log = { libraryId, runId, ms: finishedAt - t0, scope, ...c };
      if (res.ok) logger.info(log, "scan finished");
      else logger.warn({ ...log, error: res.error }, "scan failed");
      this.notify(runId);
    } catch (err) {
      // The library may have been deleted mid-scan (the run row cascades away with it).
      metrics.scanRuns.inc({ library: libraryId, outcome: "failed" });
      logger.error(
        { libraryId, runId, err: err instanceof Error ? err.message : String(err) },
        "scan crashed",
      );
      try {
        db.update(scanRuns)
          .set({ status: "failed", finishedAt: now(), error: "internal error" })
          .where(eq(scanRuns.id, runId))
          .run();
        this.notify(runId);
      } catch {
        // ignore
      }
    } finally {
      metrics.scanRunning.set(0);
      this.cur.delete(libraryId);
      const queued = this.next.get(libraryId);
      if (queued) {
        this.next.delete(libraryId);
        this.enqueue(libraryId, queued);
      }
    }
  }

  get(libraryId: string, runId: string): ScanRunView | undefined {
    const r = this.d.db.select().from(scanRuns).where(eq(scanRuns.id, runId)).get();
    return r && r.libraryId === libraryId ? toRunView(r) : undefined;
  }

  list(libraryId: string, limit: number): ScanRunView[] {
    return this.d.db
      .select()
      .from(scanRuns)
      .where(eq(scanRuns.libraryId, libraryId))
      .orderBy(desc(scanRuns.startedAt), desc(scanRuns.id))
      .limit(limit)
      .all()
      .map(toRunView);
  }

  /** Large purges waiting for an admin (see purge-hold.ts). */
  purgeHolds(libraryId: string): PurgeHold[] {
    return listPurgeHolds(this.d.db, libraryId);
  }

  /** Let the held files be purged by the next scan. Returns the files released. */
  releasePurgeHold(libraryId: string): number {
    return releasePurgeHolds(this.d.db, libraryId);
  }

  /** Keep the held files (clears their missing flag). Returns the files restored. */
  cancelPurgeHold(libraryId: string): number {
    return cancelPurgeHolds(this.d.db, libraryId);
  }

  lastRun(libraryId: string): ScanRunView | undefined {
    return this.list(libraryId, 1)[0];
  }

  /** True while any scan is queued or running. */
  busy(): boolean {
    return this.cur.size > 0;
  }

  /** Resolves when every queued scan (including runs queued behind a running one) has finished. */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c;
      if (c === this.chain) return;
    }
  }

  /** Stop starting queued work and wait for the running scan (bounded by the caller). */
  async close(): Promise<void> {
    this.closed = true;
    await this.idle();
  }
}

export { emptyCounts };
