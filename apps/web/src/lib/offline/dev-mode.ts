/**
 * The service worker's view of the server's dev "zero cache" flag (SB_DEV_NO_CACHE, read from
 * GET /api/web-config). Framework-free so it can be tested without a worker.
 *
 * A page load never waits for it: until the answer is in, the flag counts as off and the precache
 * serves the shell. Worker globals reset every time the browser stops the worker (phones do so after
 * about 30 s idle), so waiting here would put a network round trip in front of almost every cold
 * open. At most one request is in flight at a time, and once the flag is known to be off it is not
 * asked again until the worker restarts. While it is on, it is re-checked at most every 30 s so
 * turning it off is noticed.
 */
export const WEB_CONFIG_RECHECK_MS = 30_000;

export interface DevModeDeps {
  /** Ask the server; resolves true only when it says the flag is on. Must not throw. */
  fetchFlag(): Promise<boolean>;
  /** Called after each answer that says the flag is on (drop the precached shell). */
  onEnabled?(): Promise<void>;
  now?(): number;
}

export class DevMode {
  /** null = not asked yet in this worker's life. */
  private value: boolean | null = null;
  private inflight: Promise<boolean> | null = null;
  private lastCheck = 0;

  constructor(private readonly deps: DevModeDeps) {}

  get known(): boolean | null {
    return this.value;
  }

  /** Ask the server, sharing a request already in flight. */
  refresh(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    this.lastCheck = (this.deps.now ?? Date.now)();
    this.inflight = (async () => {
      let on = false;
      try {
        on = await this.deps.fetchFlag();
      } catch {
        on = false;
      }
      this.value = on;
      if (on) await this.deps.onEnabled?.().catch(() => undefined);
      return on;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * For a route matcher: true only when the flag is known to be on. Never waits; starts a background
   * check when the flag is unknown, or when it is on and the last check is older than 30 s.
   */
  networkFirst(): boolean {
    if (this.value === null) {
      void this.refresh();
      return false;
    }
    if (this.value && (this.deps.now ?? Date.now)() - this.lastCheck > WEB_CONFIG_RECHECK_MS) {
      void this.refresh();
    }
    return this.value;
  }
}
