import { GoogleError } from "./errors.js";

const BURST = 16;
const PENALTY_MS = 60_000;
const QUOTA_CIRCUIT_MS = 30 * 60_000;

/** Token bucket: `rps` per second, burst 16. A rate-limit answer halves the rate for 60 s. */
export class TokenBucket {
  private tokens = BURST;
  private last: number;
  private penaltyUntil = 0;
  constructor(
    private readonly rps: number,
    private readonly now: () => number,
  ) {
    this.last = now();
  }

  private rate(): number {
    return this.now() < this.penaltyUntil ? this.rps / 2 : this.rps;
  }

  /** Take one token; returns how long the caller must wait before using it (0 = now). */
  reserve(): number {
    const t = this.now();
    this.tokens = Math.min(BURST, this.tokens + ((t - this.last) / 1000) * this.rate());
    this.last = t;
    this.tokens -= 1;
    // Cap the queue so a flood cannot create an unbounded debt.
    if (this.tokens < -BURST) this.tokens = -BURST;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.rate()) * 1000);
  }

  penalise(): void {
    this.penaltyUntil = this.now() + PENALTY_MS;
  }
}

export interface RateDeps {
  rps: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** One bucket (and one daily-quota circuit) per credential, so a noisy library slows its own credential only. */
export class CredentialLimiters {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly open = new Map<string, number>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly deps: RateDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Wait for a token; throws `quota_day` while the credential's circuit is open. */
  async acquire(credentialId: string): Promise<void> {
    const until = this.open.get(credentialId);
    if (until !== undefined) {
      if (this.now() < until) throw new GoogleError("quota_day", "circuit_open");
      this.open.delete(credentialId);
    }
    let b = this.buckets.get(credentialId);
    if (!b) {
      b = new TokenBucket(this.deps.rps, this.now);
      this.buckets.set(credentialId, b);
    }
    const wait = b.reserve();
    if (wait > 0) await this.sleep(wait);
  }

  /** A `rate_limited` answer: halve this credential's rate for a minute. */
  penalise(credentialId: string): void {
    this.buckets.get(credentialId)?.penalise();
  }

  /** `dailyLimitExceeded`: stop calling for 30 minutes. */
  openCircuit(credentialId: string, ms = QUOTA_CIRCUIT_MS): void {
    this.open.set(credentialId, this.now() + ms);
  }

  circuitOpen(credentialId: string): boolean {
    const until = this.open.get(credentialId);
    return until !== undefined && this.now() < until;
  }

  forget(credentialId: string): void {
    this.buckets.delete(credentialId);
    this.open.delete(credentialId);
  }
}
