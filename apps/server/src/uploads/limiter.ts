/**
 * Concurrent part-PUT counter (in memory, like `DownloadLimiter`): per user and for the process.
 * The per-user cap is checked first, so one user cannot starve the global pool.
 */
export class UploadLimiter {
  private readonly perUser = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly userLimit: number,
    private readonly globalLimit: number,
  ) {}

  /** A release function, or null when the user or the process is at its cap. */
  acquire(userId: string): (() => void) | null {
    const n = this.perUser.get(userId) ?? 0;
    if (n >= this.userLimit || this.total >= this.globalLimit) return null;
    this.perUser.set(userId, n + 1);
    this.total++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      const cur = (this.perUser.get(userId) ?? 1) - 1;
      if (cur <= 0) this.perUser.delete(userId);
      else this.perUser.set(userId, cur);
    };
  }

  active(): number {
    return this.total;
  }
}

/** Serialises async work per key (quota per user, commit per library folder, multipart creation per file). */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
