/**
 * Process-wide minimum interval between request starts (MusicBrainz asks for one request per
 * second; we keep 1100 ms). Serialised: `acquire()` callers are released one at a time. The clock
 * and the sleeper are injectable so tests can use fake time.
 */
export interface MinIntervalOptions {
  minMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class MinIntervalLimiter {
  private next = Number.NEGATIVE_INFINITY;
  private chain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minMs: number;

  constructor(opts: MinIntervalOptions) {
    this.minMs = opts.minMs;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Resolves when the caller may start a request. Calls are served in order. */
  acquire(): Promise<void> {
    const run = this.chain.then(async () => {
      const wait = this.next - this.now();
      if (wait > 0) await this.sleep(wait);
      this.next = this.now() + this.minMs;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Do not start another request before `ms` from now (a `Retry-After`). */
  penalize(ms: number): void {
    this.next = Math.max(this.next, this.now() + ms);
  }
}

/** Stops a pass after `max` failures in a row. A success resets it. */
export class ConsecutiveFailures {
  private n = 0;
  constructor(private readonly max = 3) {}
  success(): void {
    this.n = 0;
  }
  failure(): void {
    this.n++;
  }
  get tripped(): boolean {
    return this.n >= this.max;
  }
}

/** `Retry-After` seconds (or an HTTP date) as milliseconds; `fallbackMs` when absent or unusable. */
export function retryAfterMs(
  header: string | null | undefined,
  now: number,
  fallbackMs = 30_000,
): number {
  if (!header) return fallbackMs;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 3_600_000);
  // A number that is not a valid delay (negative, NaN) must not be reparsed as a date.
  if (/^\s*[-+]?[\d.]+\s*$/.test(header)) return fallbackMs;
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(Math.max(at - now, 0), 3_600_000);
  return fallbackMs;
}
