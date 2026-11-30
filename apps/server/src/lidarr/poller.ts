import type { Logger } from "../lib/logger.js";
import type { LidarrService } from "./service.js";

export const BACKOFF_AFTER = 3;
export const BACKOFF_MS = 10 * 60_000;

export interface LidarrPollerOptions {
  service: Pick<LidarrService, "pollOnce">;
  logger: Logger;
  /** Normal interval between polls (`SB_LIDARR_POLL_SECONDS`). */
  intervalMs: number;
  /** Test hooks. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * Status poller (PHASE7-SPEC 7a.7). It only calls Lidarr while a request is `sent` or `downloading`,
 * and backs off to 10 minutes after three unreachable polls in a row. One instance (SoundBucket is a
 * singleton). `tick` is public so tests drive it without timers.
 */
export class LidarrPoller {
  private timer: unknown = null;
  private stopped = true;
  private running: Promise<void> | null = null;
  private failures = 0;

  constructor(private readonly o: LidarrPollerOptions) {}

  get consecutiveFailures(): number {
    return this.failures;
  }

  /** The delay before the next poll. */
  nextDelayMs(): number {
    return this.failures >= BACKOFF_AFTER ? BACKOFF_MS : this.o.intervalMs;
  }

  /** One poll; never throws. */
  async tick(): Promise<void> {
    try {
      const r = await this.o.service.pollOnce();
      if (!r.ran) return;
      this.failures = r.unavailable ? this.failures + 1 : 0;
    } catch (err) {
      this.o.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Lidarr poll crashed",
      );
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const set = this.o.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.timer = set(() => {
      this.running = this.tick().finally(() => {
        this.running = null;
        this.schedule();
      });
    }, this.nextDelayMs());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const clear = this.o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    if (this.timer !== null) clear(this.timer);
    this.timer = null;
    await this.running;
  }
}
