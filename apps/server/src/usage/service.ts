import { Transform } from "node:stream";
import type { AdminUsageResponse, UsageBySource, UsageTotals } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { USAGE_SOURCES, type UsageSource } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";

export const FLUSH_INTERVAL_MS = 30_000;
export const PRUNE_INTERVAL_MS = 86_400_000;
export const RETENTION_DAYS = 400;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of an epoch-ms instant, in UTC. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const emptyBySource = (): UsageBySource => ({
  stream_proxied: 0,
  download: 0,
  podcast_proxy: 0,
  stream_estimated: 0,
});

const emptyTotals = (): UsageTotals => ({
  today: 0,
  last7d: 0,
  last30d: 0,
  allTime: 0,
  bySource: emptyBySource(),
});

export interface UsageDeps {
  db: Db;
  now: () => number;
  logger?: Pick<Logger, "warn" | "debug">;
  /** Called with every counted increment (the `sb_served_bytes_total{source}` counter). */
  onBytes?: (source: UsageSource, bytes: number) => void;
}

/** The writable end of a response, as far as the meter needs it. */
export interface MeterTarget {
  raw: { once(ev: "close", fn: () => void): unknown; writableLength: number };
}

/**
 * Per-user bandwidth, kept in memory and written to `usage_daily` in batches. The day is the UTC
 * day of the moment the bytes were counted. Nothing here logs per-user numbers above debug.
 */
export class UsageService {
  private pending = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly deps: UsageDeps) {}

  /** Add `bytes` for a user from `source` (ignored unless a positive integer-ish number). */
  record(userId: string, source: UsageSource, bytes: number): void {
    const n = Math.floor(bytes);
    if (!(n > 0)) return;
    const key = `${userId}\u0000${utcDay(this.deps.now())}\u0000${source}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + n);
    this.deps.onBytes?.(source, n);
  }

  /**
   * A pass-through counter for a response body: counts what flows to the client without touching
   * back-pressure (no buffering of its own). Its total is recorded once, when the response closes;
   * if the client aborted, bytes still queued in the counter or the socket are not counted.
   */
  meter(
    reply: MeterTarget,
    userId: string,
    source: UsageSource,
    onChunk?: (bytes: number) => void,
  ): Transform {
    let counted = 0;
    let reported = false;
    const t = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        counted += chunk.length;
        onChunk?.(chunk.length);
        cb(null, chunk);
      },
    });
    const report = () => {
      if (reported) return;
      reported = true;
      // A body that was read to its end was handed over whole; otherwise (client gone mid-way)
      // what is still queued in this counter or in the response never reached the client.
      const queued = t.readableEnded ? 0 : t.readableLength + reply.raw.writableLength;
      this.record(userId, source, counted - queued);
    };
    reply.raw.once("close", report);
    return t;
  }

  /** Write the in-memory increments to the database (additive upserts). Never throws. */
  flush(): void {
    if (this.pending.size === 0) return;
    const batch = this.pending;
    this.pending = new Map();
    try {
      immediate(this.deps.db, (tx) => {
        for (const [key, bytes] of batch) {
          const [userId, day, source] = key.split("\u0000") as [string, string, string];
          // Skips a user deleted in the meantime instead of failing the whole batch on the FK.
          tx.run(
            sql`INSERT INTO usage_daily (user_id, day, source, bytes)
                SELECT ${userId}, ${day}, ${source}, ${bytes} WHERE EXISTS (SELECT 1 FROM users WHERE id = ${userId})
                ON CONFLICT (user_id, day, source) DO UPDATE SET bytes = bytes + excluded.bytes`,
          );
        }
      });
    } catch (err) {
      // Keep the increments for the next flush.
      for (const [key, bytes] of batch) this.pending.set(key, (this.pending.get(key) ?? 0) + bytes);
      this.deps.logger?.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "usage flush failed",
      );
    }
  }

  /** Delete rows older than the retention window; returns the number removed. */
  prune(): number {
    const cutoff = utcDay(this.deps.now() - RETENTION_DAYS * DAY_MS);
    try {
      const r = this.deps.db.run(sql`DELETE FROM usage_daily WHERE day < ${cutoff}`);
      return r.changes;
    } catch (err) {
      this.deps.logger?.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "usage prune failed",
      );
      return 0;
    }
  }

  /** Flush every 30 s and prune once now and then daily. Timers do not keep the process alive. */
  start(): void {
    if (this.timers.length > 0) return;
    this.prune();
    this.timers.push(setInterval(() => this.flush(), FLUSH_INTERVAL_MS).unref());
    this.timers.push(setInterval(() => this.prune(), PRUNE_INTERVAL_MS).unref());
  }

  /** Stop the timers and write what is left (the shutdown path). */
  close(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.flush();
  }

  /** Overall and per-user totals, the stored rows plus increments not yet flushed. */
  report(): AdminUsageResponse {
    const nowMs = this.deps.now();
    const today = utcDay(nowMs);
    const d7 = utcDay(nowMs - 6 * DAY_MS);
    const d30 = utcDay(nowMs - 29 * DAY_MS);

    const rows = this.deps.db.all<{ user_id: string; day: string; source: string; bytes: number }>(
      sql`SELECT user_id, day, source, bytes FROM usage_daily`,
    );
    for (const [key, bytes] of this.pending) {
      const [user_id, day, source] = key.split("\u0000") as [string, string, string];
      rows.push({ user_id, day, source, bytes });
    }

    const overall = emptyTotals();
    const perUser = new Map<string, UsageTotals>();
    const perDay = new Map<string, number>();
    for (const r of rows) {
      if (!(USAGE_SOURCES as readonly string[]).includes(r.source)) continue;
      const source = r.source as UsageSource;
      const u = perUser.get(r.user_id) ?? emptyTotals();
      perUser.set(r.user_id, u);
      for (const t of [overall, u]) {
        t.allTime += r.bytes;
        if (r.day === today) t.today += r.bytes;
        if (r.day >= d7 && r.day <= today) t.last7d += r.bytes;
        if (r.day >= d30 && r.day <= today) {
          t.last30d += r.bytes;
          t.bySource[source] += r.bytes;
        }
      }
      if (r.day >= d30 && r.day <= today) perDay.set(r.day, (perDay.get(r.day) ?? 0) + r.bytes);
    }

    const daily: { day: string; bytes: number }[] = [];
    for (let i = 29; i >= 0; i--) {
      const day = utcDay(nowMs - i * DAY_MS);
      daily.push({ day, bytes: perDay.get(day) ?? 0 });
    }

    const accounts = this.deps.db.all<{ id: string; username: string; admin_label: string | null }>(
      sql`SELECT id, username, admin_label FROM users`,
    );
    const users = accounts
      .map((a) => ({
        userId: a.id,
        username: a.username,
        adminLabel: a.admin_label,
        ...(perUser.get(a.id) ?? emptyTotals()),
      }))
      .sort((a, b) => b.last30d - a.last30d || a.username.localeCompare(b.username));

    return { generatedAt: nowMs, overall, daily, users };
  }
}
