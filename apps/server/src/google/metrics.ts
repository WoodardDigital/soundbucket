import { Counter, Gauge, Histogram, type Registry } from "prom-client";

export type DriveOp =
  | "about"
  | "files.get"
  | "files.list"
  | "drives.list"
  | "files.create"
  | "files.update"
  | "changes.list"
  | "media"
  | "upload"
  | "token"
  | "revoke";
export type DriveOutcome =
  | "ok"
  | "rate_limited"
  | "quota"
  | "auth"
  | "not_found"
  | "transient"
  | "refused";

/** Phase 6 metrics (own registry, no label ever holds a user, library, file, folder, email or token). */
export interface DriveMetrics {
  requests: Counter<"op" | "outcome">;
  duration: Histogram<"op">;
  rateLimited: Counter<"reason">;
  tokenRefresh: Counter<"outcome">;
  ssrfBlocked: Counter<"stage">;
  writeRefused: Counter;
  uploadParts: Counter<"outcome">;
  streamsActive: Gauge;
  streamBytes: Counter<"source">;
  cacheBlocks: Counter<"result">;
  scans: Counter<"mode" | "result">;
  changesApplied: Counter<"effect">;
  /** How `sb_drive_cache_bytes` is read at scrape time. */
  setCacheBytes(fn: () => number): void;
  /** How `sb_drive_credentials{status}` is read at scrape time. */
  setCredentialStats(fn: () => { status: string; n: number }[]): void;
}

const STATUSES = ["pending", "connected", "needs_reconnect", "revoked", "error"];

export function createDriveMetrics(registry: Registry): DriveMetrics {
  let stats: (() => { status: string; n: number }[]) | undefined;
  let cacheBytes: (() => number) | undefined;
  new Gauge({
    name: "sb_drive_cache_bytes",
    help: "Bytes held by the Drive block cache",
    registers: [registry],
    collect() {
      this.set(cacheBytes?.() ?? 0);
    },
  });
  new Gauge({
    name: "sb_drive_credentials",
    help: "Drive credentials by status",
    labelNames: ["status"],
    registers: [registry],
    collect() {
      this.reset();
      for (const s of STATUSES) this.set({ status: s }, 0);
      try {
        for (const r of stats?.() ?? []) this.set({ status: r.status }, r.n);
      } catch {
        // A scrape must not fail because the database is busy.
      }
    },
  });
  return {
    requests: new Counter({
      name: "sb_drive_requests_total",
      help: "Google calls by operation and outcome",
      labelNames: ["op", "outcome"],
      registers: [registry],
    }),
    duration: new Histogram({
      name: "sb_drive_request_duration_seconds",
      help: "Google call duration",
      labelNames: ["op"],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers: [registry],
    }),
    rateLimited: new Counter({
      name: "sb_drive_rate_limited_total",
      help: "Rate-limit events (rate, user_rate, daily, download, local_bucket)",
      labelNames: ["reason"],
      registers: [registry],
    }),
    tokenRefresh: new Counter({
      name: "sb_drive_token_refresh_total",
      help: "Access-token refreshes (ok, invalid_grant, client_invalid, error)",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    ssrfBlocked: new Counter({
      name: "sb_drive_ssrf_blocked_total",
      help: "Google egress refusals (host, redirect, address, session_uri)",
      labelNames: ["stage"],
      registers: [registry],
    }),
    writeRefused: new Counter({
      name: "sb_drive_write_refused_total",
      help: "Drive write-guard refusals (a bug or an attack)",
      registers: [registry],
    }),
    uploadParts: new Counter({
      name: "sb_drive_upload_parts_total",
      help: "Drive upload parts by outcome (ok, duplicate, out_of_order, upstream_error, restart)",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    streamsActive: new Gauge({
      name: "sb_drive_streams_active",
      help: "Concurrent Drive playback streams",
      registers: [registry],
    }),
    streamBytes: new Counter({
      name: "sb_drive_stream_bytes_total",
      help: "Playback bytes by source (cache, upstream)",
      labelNames: ["source"],
      registers: [registry],
    }),
    cacheBlocks: new Counter({
      name: "sb_drive_cache_blocks_total",
      help: "Block cache events (hit, miss, evict)",
      labelNames: ["result"],
      registers: [registry],
    }),
    scans: new Counter({
      name: "sb_drive_scans_total",
      help: "Drive refreshes by mode (full, incremental, scoped) and result",
      labelNames: ["mode", "result"],
      registers: [registry],
    }),
    changesApplied: new Counter({
      name: "sb_drive_changes_applied_total",
      help: "Changes-feed entries by effect (upsert, remove, ignored)",
      labelNames: ["effect"],
      registers: [registry],
    }),
    setCacheBytes(fn) {
      cacheBytes = fn;
    },
    setCredentialStats(fn) {
      stats = fn;
    },
  };
}
