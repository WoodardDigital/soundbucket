/** Concurrent-stream counter per user (in memory: it only has to live as long as the streams). */
export class DownloadLimiter {
  private readonly counts = new Map<string, number>();

  constructor(
    private readonly limit: number,
    private readonly bgLimit: number,
  ) {}

  /** A release function, or null when the user is at the cap for this kind of request. */
  acquire(userId: string, background: boolean): (() => void) | null {
    const key = `${background ? "bg" : "fg"}:${userId}`;
    const n = this.counts.get(key) ?? 0;
    if (n >= (background ? this.bgLimit : this.limit)) return null;
    this.counts.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = (this.counts.get(key) ?? 1) - 1;
      if (cur <= 0) this.counts.delete(key);
      else this.counts.set(key, cur);
    };
  }
}
