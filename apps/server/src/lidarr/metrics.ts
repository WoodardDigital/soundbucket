import { Counter, Gauge, Histogram, type Registry } from "prom-client";
import { MUSIC_REQUEST_STATUSES } from "../db/schema.js";

/** Phase 7 metrics (own registry). Labels are fixed vocabularies: never a user, title, key or URL. */
export interface LidarrMetrics {
  requests: Counter<"call" | "outcome">;
  latency: Histogram<"call">;
  webhooks: Counter<"event" | "outcome">;
  /**
   * 1 when the last poll or status check reached Lidarr, 0 when not. The series only exists after
   * the first check, so an instance with Lidarr disabled never exports `sb_lidarr_up 0` (which
   * would fire the `sb_lidarr_up == 0` alert).
   */
  up: { set(value: number): void };
  /** How `sb_music_requests{status}` is read at scrape time. */
  setRequestStats(fn: () => { status: string; n: number }[]): void;
}

export function createLidarrMetrics(registry: Registry): LidarrMetrics {
  let stats: (() => { status: string; n: number }[]) | undefined;
  const requests = new Counter({
    name: "sb_lidarr_requests_total",
    help: "Calls to Lidarr by endpoint and outcome",
    labelNames: ["call", "outcome"] as const,
    registers: [registry],
  });
  const latency = new Histogram({
    name: "sb_lidarr_latency_seconds",
    help: "Lidarr call latency",
    labelNames: ["call"] as const,
    buckets: [0.05, 0.2, 0.5, 1, 2, 5, 10, 20],
    registers: [registry],
  });
  const webhooks = new Counter({
    name: "sb_lidarr_webhooks_total",
    help: "Lidarr webhook deliveries by event and outcome",
    labelNames: ["event", "outcome"] as const,
    registers: [registry],
  });
  let upGauge: Gauge | undefined;
  const up = {
    set(value: number) {
      upGauge ??= new Gauge({
        name: "sb_lidarr_up",
        help: "1 when Lidarr answered the last poll or status check",
        registers: [registry],
      });
      upGauge.set(value);
    },
  };
  new Gauge({
    name: "sb_music_requests",
    help: "Album requests by status",
    labelNames: ["status"] as const,
    registers: [registry],
    collect() {
      this.reset();
      if (!stats) return;
      const by = new Map(stats().map((r) => [r.status, r.n]));
      for (const status of MUSIC_REQUEST_STATUSES) this.set({ status }, by.get(status) ?? 0);
    },
  });
  return {
    requests,
    latency,
    webhooks,
    up,
    setRequestStats(fn) {
      stats = fn;
    },
  };
}
