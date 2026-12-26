/**
 * A counting semaphore with a bounded wait queue. `acquire` resolves to a release function, or to
 * null at once when `max` holders are busy and `queue` callers are already waiting (the caller
 * then refuses the request instead of piling up work).
 *
 * With `perKey`, at most that many callers with the same key (the caller's rate-limit key) wait at
 * once: one source flooding the queue is refused early and cannot keep everyone else out.
 */
export function createSemaphore(opts: { max: number; queue: number; perKey?: number }) {
  let active = 0;
  const waiting: { key: string | undefined; resolve: (release: () => void) => void }[] = [];
  const waitingByKey = new Map<string, number>();

  const dropKey = (key: string | undefined) => {
    if (key === undefined) return;
    const n = (waitingByKey.get(key) ?? 1) - 1;
    if (n <= 0) waitingByKey.delete(key);
    else waitingByKey.set(key, n);
  };

  const release = () => {
    const next = waiting.shift();
    if (next) {
      dropKey(next.key);
      next.resolve(once());
    } else active--;
  };
  const once = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };

  return {
    acquire(key?: string): Promise<(() => void) | null> {
      if (active < opts.max) {
        active++;
        return Promise.resolve(once());
      }
      if (waiting.length >= opts.queue) return Promise.resolve(null);
      if (key !== undefined && opts.perKey !== undefined) {
        const n = waitingByKey.get(key) ?? 0;
        if (n >= opts.perKey) return Promise.resolve(null);
        waitingByKey.set(key, n + 1);
      }
      const k = opts.perKey !== undefined ? key : undefined;
      return new Promise((resolve) => waiting.push({ key: k, resolve }));
    },
    get active() {
      return active;
    },
    get waiting() {
      return waiting.length;
    },
  };
}

export type Semaphore = ReturnType<typeof createSemaphore>;
