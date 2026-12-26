/**
 * A component loaded with `import()` on first need, so it stays out of the startup bundle. The
 * chunk is in the service worker's precache, so it loads offline too. `component` is null until it
 * has loaded; after that a render is synchronous (no flash when an overlay opens).
 */
export class Lazy<T> {
  component = $state.raw<T | null>(null);
  private promise: Promise<T> | null = null;

  constructor(private readonly loader: () => Promise<{ default: T }>) {}

  load(): Promise<T> {
    this.promise ??= this.loader().then(
      (m) => {
        this.component = m.default;
        return m.default;
      },
      (err) => {
        this.promise = null; // a failed fetch may be retried on the next need
        throw err;
      },
    );
    return this.promise;
  }
}

/** Run `fn` once the browser is idle (or after a short delay where idle callbacks are missing). */
export function whenIdle(fn: () => void, timeout = 3000): void {
  const w = globalThis as { requestIdleCallback?: (cb: () => void, o?: object) => number };
  if (typeof w.requestIdleCallback === "function") w.requestIdleCallback(fn, { timeout });
  else setTimeout(fn, 1500);
}
