/**
 * Concurrency limits for Drive playback (PHASE6-SPEC 6a.8 point 7), modelled on `DownloadLimiter`:
 * every `acquire` returns a release function that is idempotent, and callers release in `finally`
 * and on disconnect. In memory only (it lives as long as the streams do).
 */
export interface DriveLimits {
  perUser: number;
  perLibrary: number;
  global: number;
}

export class DriveLimiter {
  private readonly users = new Map<string, number>();
  private readonly libs = new Map<string, number>();
  private globalCount = 0;

  constructor(private readonly limits: DriveLimits) {}

  private static once(fn: () => void): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      fn();
    };
  }

  /**
   * One client media stream of a listener (cache hits count). The signature matches
   * `DownloadLimiter.acquire`, so the download route can use either; `background` is not special here.
   */
  acquire(userId: string, _background = false): (() => void) | null {
    const n = this.users.get(userId) ?? 0;
    if (n >= this.limits.perUser) return null;
    this.users.set(userId, n + 1);
    return DriveLimiter.once(() => {
      const c = (this.users.get(userId) ?? 1) - 1;
      if (c <= 0) this.users.delete(userId);
      else this.users.set(userId, c);
    });
  }

  /** One upstream read of a library (a cache hit takes none). Null at the library or global cap. */
  upstream(libraryId: string): (() => void) | null {
    const n = this.libs.get(libraryId) ?? 0;
    if (n >= this.limits.perLibrary || this.globalCount >= this.limits.global) return null;
    this.libs.set(libraryId, n + 1);
    this.globalCount++;
    return DriveLimiter.once(() => {
      const c = (this.libs.get(libraryId) ?? 1) - 1;
      if (c <= 0) this.libs.delete(libraryId);
      else this.libs.set(libraryId, c);
      this.globalCount--;
    });
  }

  /** Open upstream reads of one library (tests). */
  upstreamOpen(libraryId: string): number {
    return this.libs.get(libraryId) ?? 0;
  }

  get globalOpen(): number {
    return this.globalCount;
  }

  userOpen(userId: string): number {
    return this.users.get(userId) ?? 0;
  }
}
