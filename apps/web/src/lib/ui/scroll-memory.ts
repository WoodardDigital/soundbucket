/**
 * Scroll position per history entry for the app's scroll container (#main).
 *
 * The app scrolls inside <main>, not the window, so SvelteKit's own scroll restoration never
 * runs. This remembers where each history entry was left (mirrored to sessionStorage so a reload
 * or a PWA resume keeps it), puts it back on back/forward, and starts a fresh link at the top.
 */

const STORE_KEY = "sb.scroll";
const MAX_ENTRIES = 100;
/** Events that mean the user took over: stop restoring so we never fight their finger. */
const USER_EVENTS = ["wheel", "touchmove", "keydown"] as const;

/** The slice of an element this needs; a plain object stands in for it in tests. */
export interface ScrollBox {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  addEventListener(type: string, fn: () => void, opts?: { passive: boolean }): void;
  removeEventListener(type: string, fn: () => void): void;
}

export interface ScrollMemoryOptions {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  /** How long to wait for the page's async content to grow tall enough. */
  giveUpMs?: number;
}

/**
 * The key of one history entry: SvelteKit's history index when it is there (it survives a
 * reload and does not change when a page rewrites its own ?query), else the URL.
 */
export function entryKey(state: unknown, url: Pick<URL, "pathname" | "search">): string {
  const st = state as Record<string, unknown> | null;
  // SvelteKit 2.x keeps it under "sveltekit:metadata".historyIndex; older ones as "sveltekit:history".
  const meta = st?.["sveltekit:metadata"] as { historyIndex?: unknown } | undefined;
  const idx = meta?.historyIndex ?? st?.["sveltekit:history"];
  return typeof idx === "number" ? String(idx) : `u:${url.pathname}${url.search}`;
}

export class ScrollMemory {
  private key: string | null = null;
  private saved: Record<string, number> = {};
  private stop: (() => void) | null = null;
  /** A restore is waiting or gave up and the user has not moved: the saved spot is still right. */
  private holding = false;
  private readonly storage: ScrollMemoryOptions["storage"];
  private readonly giveUpMs: number;

  constructor(
    private readonly box: () => ScrollBox | null,
    opts: ScrollMemoryOptions = {},
  ) {
    this.storage = opts.storage === undefined ? safeSession() : opts.storage;
    this.giveUpMs = opts.giveUpMs ?? 3000;
    try {
      const raw = this.storage?.getItem(STORE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object") this.saved = parsed as Record<string, number>;
    } catch {
      // unreadable or blocked storage: start empty
    }
  }

  /** Remember where the entry we are on is scrolled to. Call before leaving it. */
  leave(): void {
    const el = this.box();
    if (!el || this.key === null) return;
    // The page never reached the saved spot (or is still trying), so scrollTop means nothing.
    if (this.holding) return;
    delete this.saved[this.key];
    this.saved[this.key] = Math.max(0, Math.round(el.scrollTop));
    const keys = Object.keys(this.saved);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete this.saved[k];
    try {
      this.storage?.setItem(STORE_KEY, JSON.stringify(this.saved));
    } catch {
      // quota or private mode: the in-memory copy still works
    }
  }

  /** The new entry is on screen. Back/forward and reloads restore; anything else starts at top. */
  arrive(key: string, restore: boolean): void {
    this.cancel();
    this.key = key;
    const el = this.box();
    if (!el) return;
    const target = this.saved[key];
    if (restore && target !== undefined && target > 0) {
      this.restoreTo(el, target);
      return;
    }
    if (!restore) {
      // A new entry makes any forward entries unreachable: their saved spots are stale.
      const n = Number(key);
      if (Number.isInteger(n)) {
        for (const k of Object.keys(this.saved)) {
          if (/^\d+$/.test(k) && Number(k) >= n) delete this.saved[k];
        }
      }
      delete this.saved[key];
    }
    el.scrollTop = 0;
  }

  /** The entry's key changed without a new page (a page rewriting its own ?query): keep the scroll. */
  rekey(key: string): void {
    this.key = key;
  }

  /** Stop a restore that is still waiting. */
  cancel(): void {
    this.stop?.();
    this.stop = null;
    this.holding = false;
  }

  private restoreTo(el: ScrollBox, target: number): void {
    const started = Date.now();
    let frame = 0;
    const done = () => {
      for (const e of USER_EVENTS) el.removeEventListener(e, userMoved);
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      if (this.stop === done) this.stop = null;
    };
    const userMoved = () => {
      done();
      this.holding = false;
    };
    this.stop = done;
    this.holding = true;
    for (const e of USER_EVENTS) el.addEventListener(e, userMoved, { passive: true });
    const step = () => {
      if (this.stop !== done) return;
      const reach = el.scrollHeight - el.clientHeight;
      if (reach >= target) {
        el.scrollTop = target;
        this.holding = false;
        done();
        return;
      }
      if (Date.now() - started >= this.giveUpMs) {
        done(); // holding stays on: leave() keeps the saved spot until the user scrolls
        return;
      }
      // Not tall enough yet: sit at the end of what exists, which also shows the sentinel of an
      // infinite list so the next page loads, until the page reaches the saved spot.
      el.scrollTop = reach;
      frame = requestAnimationFrame(step);
    };
    step();
  }
}

function safeSession(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}
