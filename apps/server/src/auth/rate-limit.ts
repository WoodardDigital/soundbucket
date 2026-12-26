export interface RateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
}

export interface RateLimiterOptions {
  /** Events allowed per window. */
  limit: number;
  windowMs: number;
  now?: () => number;
  /** Upper bound on tracked keys; expired keys are evicted first, then the oldest. */
  maxKeys?: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window counter per key, in memory (the one piece of state allowed to be lost on restart).
 * `check` peeks, `hit` records an event; `allowed` means "this event is within the limit" for
 * `hit` and "another event would be within the limit" for `check`.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly maxKeys: number;
  private nextSweep = 0;

  constructor(private readonly opts: RateLimiterOptions) {
    this.now = opts.now ?? Date.now;
    this.maxKeys = opts.maxKeys ?? 10_000;
  }

  get size(): number {
    return this.buckets.size;
  }

  private live(key: string, t: number): Bucket | undefined {
    const b = this.buckets.get(key);
    if (b && b.resetAt <= t) {
      this.buckets.delete(key);
      return undefined;
    }
    return b;
  }

  private retryAfter(b: Bucket, t: number): number {
    return Math.max(1, Math.ceil((b.resetAt - t) / 1000));
  }

  check(key: string): RateLimitResult {
    const t = this.now();
    const b = this.live(key, t);
    if (!b || b.count < this.opts.limit) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: this.retryAfter(b, t) };
  }

  hit(key: string): RateLimitResult {
    const t = this.now();
    this.sweep(t);
    let b = this.live(key, t);
    if (!b) {
      b = { count: 0, resetAt: t + this.opts.windowMs };
      this.buckets.set(key, b);
      this.evictOverflow();
    }
    b.count++;
    if (b.count > this.opts.limit) return { allowed: false, retryAfterSec: this.retryAfter(b, t) };
    return { allowed: true, retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  /**
   * Give back one event recorded by `hit` (e.g. an attempt reserved before an async check that
   * then succeeded). Reserving first means parallel requests cannot all pass `check` before any
   * of them is counted.
   */
  release(key: string): void {
    const b = this.live(key, this.now());
    if (b && b.count > 0) b.count--;
  }

  /** Drop expired keys (called opportunistically; at most once per second unless over capacity). */
  sweep(t = this.now()): void {
    if (t < this.nextSweep && this.buckets.size <= this.maxKeys) return;
    this.nextSweep = t + 1000;
    for (const [k, b] of this.buckets) if (b.resetAt <= t) this.buckets.delete(k);
  }

  private evictOverflow(): void {
    this.sweep();
    // Map iterates in insertion order, so this drops the oldest windows first.
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
  }
}

export interface AuthRateLimiters {
  /** Failed logins per (client address, username): 10 per 15 min. Addresses are IPv6 /64 keys. */
  loginPair: RateLimiter;
  /** Failed logins per client address: 50 per 15 min. Also used for failed MFA attempts. */
  loginIp: RateLimiter;
  /**
   * Wrong passwords per username from any address: `LOGIN_ACCOUNT_LIMIT` per 10 min, then password
   * login for that name is refused until the window ends. Counted for unknown names too, so it does
   * not tell whether an account exists. Only `POST /api/auth/login` uses it: reset links, invites,
   * signed-in sessions and other sign-in methods are not affected.
   */
  loginAccount: RateLimiter;
  /** Setup, invite accept and password reset share a per-IP limit. */
  publicIp: RateLimiter;
  /** Wrong TOTP codes per account (not per IP): 10 per 15 min. Recovery codes are not counted. */
  totpAccount: RateLimiter;
  /**
   * Failed step-ups and password re-checks per account, from any address or session:
   * `STEP_UP_ACCOUNT_LIMIT` per 15 min. A signed-in caller cannot get fresh guesses by changing
   * address (the per-address bucket is `loginPair` under a `~sensitive:` key).
   */
  stepUpAccount: RateLimiter;
  /** Progress, bookmark and sync writes per session: 120 per minute (players write about every 10 s). */
  progressWrite: RateLimiter;
  /** Phase 8: radio batches per member: 30 per minute. */
  radio: RateLimiter;
  /** Podcast management writes per session: 20 per minute. */
  feedWrite: RateLimiter;
  /** `POST /api/youtube/resolve` per user (not per session, so extra sessions don't multiply it): 20 per minute. */
  youtubeResolve: RateLimiter;
  /** Podcast discovery searches per session: 20 per minute. */
  discoverSearch: RateLimiter;
  /** Audio-cache builds started per session (`POST /api/episodes/:id/audio`): 10 per minute. */
  audioBuild: RateLimiter;
  /** Phase 5: session starts and completes per user: 20 per 15 min. */
  uploadStart: RateLimiter;
  /** Phase 5: upload status and "uploaded" reads per session: 300 per minute. */
  uploadRead: RateLimiter;
  /** Phase 5: user library creations per user: 10 per hour. */
  libraryCreate: RateLimiter;
  /** Phase 6: connection create, authorize, key upload, test per user: 10 per hour. */
  driveConnect: RateLimiter;
  /** Drive sign-in: folder-browser listings per user: 120 per hour. */
  driveBrowse: RateLimiter;
  /** Phase 6: OAuth callbacks per IP: 30 per 15 min. */
  driveCallback: RateLimiter;
  /** Phase 6: manual Drive rescans per library: 6 per hour. */
  driveScan: RateLimiter;
  /** Phase 6: grants/revokes by Drive library owners per user: 30 per hour. */
  driveShare: RateLimiter;
  /** Phase 6c: Picker tokens per user: 30 per hour. */
  drivePicker: RateLimiter;
  /** Client error reports (`POST /api/client-errors`) per session, or per IP when signed out: 30 per 10 min. */
  clientErrors: RateLimiter;
  /** Failed fetch-worker token checks per clientIp: 30 per 15 min. */
  workerAuthFail: RateLimiter;
  /** Public share pages, clips and covers (`/s/...`) per clientIp: 120 per minute. */
  sharePublic: RateLimiter;
  /** Share links created per user: 20 per hour. */
  shareCreate: RateLimiter;
  /** Phase 9a: OAuth dynamic client registrations per IP: 10 per hour. */
  oauthRegister: RateLimiter;
  /** OAuth client metadata document fetches (unauthenticated `/oauth/authorize`) per IP: 20 per hour. */
  oauthMetadata: RateLimiter;
  /** Unauthenticated `/oauth/token` and `/oauth/revoke` requests per client address: 60 per 15 min. */
  oauthToken: RateLimiter;
  /** Passkey sign-in and step-up options per client address: 60 per 15 min, every request. */
  passkeyOptionsIp: RateLimiter;
  /**
   * Failed passkey sign-ins per client address: 30 per 15 min. Passkey sign-in never reads or
   * writes the password limiters (`loginPair`, `loginIp`, `loginAccount`).
   */
  passkeyVerifyIp: RateLimiter;
  /** Passkey registrations started per user: 10 per hour, every request. */
  passkeyRegister: RateLimiter;
}

/** Wrong passwords per username (any address) before password login for it pauses. */
export const LOGIN_ACCOUNT_LIMIT = 20;
export const LOGIN_ACCOUNT_WINDOW_MS = 10 * 60_000;

/** Wrong TOTP codes allowed per account per window; once reached, TOTP checks are refused. */
export const TOTP_ACCOUNT_LIMIT = 10;
export const TOTP_ACCOUNT_WINDOW_MS = 15 * 60_000;

/** Failed step-ups per account (any address) per window, on top of the per-address limit. */
export const STEP_UP_ACCOUNT_LIMIT = 20;

const FIFTEEN_MIN = 15 * 60_000;

export function createAuthRateLimiters(now?: () => number): AuthRateLimiters {
  return {
    loginPair: new RateLimiter({ limit: 10, windowMs: FIFTEEN_MIN, now }),
    loginIp: new RateLimiter({ limit: 50, windowMs: FIFTEEN_MIN, now }),
    // More keys than the default: names an attacker invents must not evict a real account's bucket.
    loginAccount: new RateLimiter({
      limit: LOGIN_ACCOUNT_LIMIT,
      windowMs: LOGIN_ACCOUNT_WINDOW_MS,
      now,
      maxKeys: 50_000,
    }),
    publicIp: new RateLimiter({ limit: 20, windowMs: FIFTEEN_MIN, now }),
    totpAccount: new RateLimiter({
      limit: TOTP_ACCOUNT_LIMIT,
      windowMs: TOTP_ACCOUNT_WINDOW_MS,
      now,
    }),
    stepUpAccount: new RateLimiter({ limit: STEP_UP_ACCOUNT_LIMIT, windowMs: FIFTEEN_MIN, now }),
    progressWrite: new RateLimiter({ limit: 120, windowMs: 60_000, now }),
    radio: new RateLimiter({ limit: 30, windowMs: 60_000, now }),
    feedWrite: new RateLimiter({ limit: 20, windowMs: 60_000, now }),
    youtubeResolve: new RateLimiter({ limit: 20, windowMs: 60_000, now }),
    discoverSearch: new RateLimiter({ limit: 20, windowMs: 60_000, now }),
    audioBuild: new RateLimiter({ limit: 10, windowMs: 60_000, now }),
    uploadStart: new RateLimiter({ limit: 20, windowMs: FIFTEEN_MIN, now }),
    uploadRead: new RateLimiter({ limit: 300, windowMs: 60_000, now }),
    libraryCreate: new RateLimiter({ limit: 10, windowMs: 3_600_000, now }),
    driveConnect: new RateLimiter({ limit: 10, windowMs: 3_600_000, now }),
    driveBrowse: new RateLimiter({ limit: 120, windowMs: 3_600_000, now }),
    driveCallback: new RateLimiter({ limit: 30, windowMs: FIFTEEN_MIN, now }),
    driveScan: new RateLimiter({ limit: 6, windowMs: 3_600_000, now }),
    driveShare: new RateLimiter({ limit: 30, windowMs: 3_600_000, now }),
    drivePicker: new RateLimiter({ limit: 30, windowMs: 3_600_000, now }),
    clientErrors: new RateLimiter({ limit: 30, windowMs: 10 * 60_000, now }),
    workerAuthFail: new RateLimiter({ limit: 30, windowMs: FIFTEEN_MIN, now }),
    sharePublic: new RateLimiter({ limit: 120, windowMs: 60_000, now }),
    shareCreate: new RateLimiter({ limit: 20, windowMs: 3_600_000, now }),
    oauthRegister: new RateLimiter({ limit: 10, windowMs: 3_600_000, now }),
    oauthMetadata: new RateLimiter({ limit: 20, windowMs: 3_600_000, now }),
    oauthToken: new RateLimiter({ limit: 60, windowMs: FIFTEEN_MIN, now }),
    passkeyOptionsIp: new RateLimiter({ limit: 60, windowMs: FIFTEEN_MIN, now }),
    passkeyVerifyIp: new RateLimiter({ limit: 30, windowMs: FIFTEEN_MIN, now }),
    passkeyRegister: new RateLimiter({ limit: 10, windowMs: 3_600_000, now }),
  };
}

/** Bucket key for the (address key, username) pair; the username is lower-cased and the pair delimited. */
export const loginPairKey = (ip: string, username: string) =>
  `${ip}\u0000${loginAccountKey(username)}`;

/** Bucket key for a typed username (trimmed, lower-cased, capped), whether or not it exists. */
export const loginAccountKey = (username: string) => username.trim().toLowerCase().slice(0, 64);
