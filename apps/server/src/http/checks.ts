import type { Sqlite } from "../db/client.js";

export interface CheckResult {
  ok: boolean;
  required: boolean;
  detail: string;
}

export interface ReadinessReport {
  /** ok: all pass; degraded: only non-required checks fail (still 200); unavailable: a required check fails (503). */
  status: "ok" | "degraded" | "unavailable";
  checks: Record<"db" | "storage" | "ffprobe" | "backups", CheckResult> &
    Partial<Record<"userLibraries", CheckResult>>;
}

export interface ReadinessDeps {
  sqlite: Sqlite;
  media: { headBucket(): Promise<void> };
  /** Result of the one-off `ffprobe -version` probe at startup. */
  ffprobe: { ok: boolean; detail: string };
  /** Phase 5: the user-library bucket when it differs from the media bucket (never required). */
  userLibraries?: { headBucket(): Promise<void> };
  /** Newest-first backup dates. */
  listBackups: () => Promise<{ date: Date }[]>;
  maxAgeHours: number;
  now?: () => number;
  storageTtlMs?: number;
  backupsTtlMs?: number;
  /** Upper bound for one S3 call made by a check (the SDK has no default timeout). */
  checkTimeoutMs?: number;
}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Reject after `ms` so a hung backend cannot hang /readyz (and every caller queued behind it). */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Memoise an async check for `ttlMs` (failures are cached too, so a dead backend isn't hammered). */
function cached(ttlMs: number, now: () => number, fn: () => Promise<CheckResult>) {
  let at = Number.NEGATIVE_INFINITY;
  let value: CheckResult | undefined;
  let pending: Promise<CheckResult> | undefined;
  return async (): Promise<CheckResult> => {
    if (value && now() - at < ttlMs) return value;
    pending ??= fn()
      .then((v) => {
        value = v;
        at = now();
        return v;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

export function createReadiness(deps: ReadinessDeps): () => Promise<ReadinessReport> {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.checkTimeoutMs ?? 5_000;

  const db = async (): Promise<CheckResult> => {
    try {
      deps.sqlite.prepare("SELECT 1").get();
      deps.sqlite.exec("BEGIN IMMEDIATE; ROLLBACK;");
      return { ok: true, required: true, detail: "database writable" };
    } catch (err) {
      return { ok: false, required: true, detail: msg(err) };
    }
  };

  const storage = cached(deps.storageTtlMs ?? 30_000, now, async () => {
    try {
      await withTimeout(deps.media.headBucket(), timeoutMs, "HeadBucket");
      return { ok: true, required: false, detail: "media bucket reachable" };
    } catch (err) {
      return { ok: false, required: false, detail: msg(err) };
    }
  });

  const ffprobe = async (): Promise<CheckResult> => ({ required: true, ...deps.ffprobe });

  const backups = cached(deps.backupsTtlMs ?? 60_000, now, async () => {
    try {
      const newest = (await withTimeout(deps.listBackups(), timeoutMs, "listing backups"))[0];
      const problems: string[] = [];
      let detail = "no backups yet";
      if (newest) {
        const ageH = (now() - newest.date.getTime()) / 3_600_000;
        detail = `newest backup ${ageH.toFixed(1)}h old`;
        if (deps.maxAgeHours > 0 && ageH > deps.maxAgeHours * 2) {
          problems.push(`newest backup is older than ${deps.maxAgeHours * 2}h`);
        }
      } else if (deps.maxAgeHours > 0) {
        problems.push("no backups exist");
      }
      const verify = deps.sqlite
        .prepare("SELECT ok FROM backup_runs WHERE kind = 'verify' ORDER BY id DESC LIMIT 1")
        .get() as { ok: number } | undefined;
      if (verify && !verify.ok) problems.push("last backup verification failed");
      return {
        ok: problems.length === 0,
        required: false,
        detail: problems.length ? problems.join("; ") : detail,
      };
    } catch (err) {
      return { ok: false, required: false, detail: msg(err) };
    }
  });

  const userBucket = deps.userLibraries;
  const userLibraries = userBucket
    ? cached(deps.storageTtlMs ?? 30_000, now, async () => {
        try {
          await withTimeout(userBucket.headBucket(), timeoutMs, "HeadBucket");
          return { ok: true, required: false, detail: "user-library bucket reachable" };
        } catch (err) {
          return { ok: false, required: false, detail: msg(err) };
        }
      })
    : null;

  return async () => {
    const [d, s, f, b, u] = await Promise.all([
      db(),
      storage(),
      ffprobe(),
      backups(),
      userLibraries?.(),
    ]);
    const checks: ReadinessReport["checks"] = {
      db: d,
      storage: s,
      ffprobe: f,
      backups: b,
      ...(u ? { userLibraries: u } : {}),
    };
    const all = Object.values(checks);
    const status = all.some((x) => !x.ok && x.required)
      ? "unavailable"
      : all.some((x) => !x.ok)
        ? "degraded"
        : "ok";
    return { status, checks };
  };
}
