/** Offset-paged list with abort-on-reset, used by the Albums, Songs and Artists tabs. */
import { ApiError } from "../api/client";

export type PageFetcher<T> = (
  offset: number,
  signal: AbortSignal,
) => Promise<{ items: T[]; total: number }>;

/**
 * What each cached list had loaded, by key, for the life of the page. A list given a cache key
 * draws from here on reset, so coming back to it renders at once (and a saved scroll position
 * can be restored) while a quiet refresh runs behind it.
 */
const cache = new Map<string, { items: unknown[]; total: number }>();
const CACHE_MAX = 40;

export function clearPagedCache(): void {
  cache.clear();
}

export class Paged<T> {
  items = $state<T[]>([]);
  total = $state(0);
  loading = $state(false);
  error = $state<string | null>(null);
  private ctl: AbortController | null = null;
  private key: string | undefined;
  private refreshing = false;

  /** `cacheKey` names this list's current view (user, library, sort); omit it for no caching. */
  constructor(
    private readonly fetcher: PageFetcher<T>,
    private readonly what: string,
    private readonly cacheKey?: () => string,
  ) {}

  get done(): boolean {
    return this.items.length >= this.total;
  }

  /** Throw away what is loaded and fetch page one (or show the cached copy and refresh it). */
  reset(): void {
    this.ctl?.abort();
    this.error = null;
    this.key = this.cacheKey?.();
    const hit = this.key === undefined ? undefined : cache.get(this.key);
    if (hit) {
      this.items = hit.items as T[];
      this.total = hit.total;
      void this.refresh(hit.items.length);
      return;
    }
    this.items = [];
    this.total = 0;
    void this.load(0);
  }

  /**
   * Show the cached copy of the current view without touching the network (offline). Returns false
   * when nothing was cached (the list is then empty).
   */
  restore(): boolean {
    this.ctl?.abort();
    this.loading = false;
    this.refreshing = false;
    this.error = null;
    this.key = this.cacheKey?.();
    const hit = this.key === undefined ? undefined : cache.get(this.key);
    this.items = (hit?.items ?? []) as T[];
    this.total = hit?.total ?? 0;
    return !!hit;
  }

  stop(): void {
    this.ctl?.abort();
    this.loading = false;
    this.refreshing = false;
  }

  more(): void {
    if (this.loading || this.refreshing || this.error || this.items.length === 0 || this.done) {
      return;
    }
    void this.load(this.items.length);
  }

  retry(): void {
    this.error = null;
    void this.load(this.items.length);
  }

  private remember(): void {
    if (this.key === undefined) return;
    cache.delete(this.key);
    cache.set(this.key, { items: this.items, total: this.total });
    for (const old of [...cache.keys()].slice(0, Math.max(0, cache.size - CACHE_MAX))) {
      cache.delete(old);
    }
  }

  /** Re-fetch as many pages as the cached copy had, then swap them in at once. Errors are quiet. */
  private async refresh(want: number): Promise<void> {
    const mine = new AbortController();
    this.ctl = mine;
    this.refreshing = true;
    try {
      let items: T[] = [];
      let total = 0;
      do {
        const r = await this.fetcher(items.length, mine.signal);
        if (mine.signal.aborted) return;
        items = [...items, ...r.items];
        total = r.total;
        if (r.items.length === 0) break;
      } while (items.length < want && items.length < total);
      this.items = items;
      this.total = total;
      this.remember();
    } catch {
      // the cached copy stays on screen; scrolling for more or reopening retries
    } finally {
      if (this.ctl === mine) this.refreshing = false;
    }
  }

  private async load(offset: number): Promise<void> {
    this.ctl?.abort();
    this.refreshing = false; // a refresh this aborts never gets to clear it
    const mine = new AbortController();
    this.ctl = mine;
    this.loading = true;
    this.error = null;
    try {
      const r = await this.fetcher(offset, mine.signal);
      if (mine.signal.aborted) return;
      this.items = offset === 0 ? r.items : [...this.items, ...r.items];
      this.total = r.total;
      this.remember();
    } catch (err) {
      if (mine.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      this.error =
        err instanceof ApiError && err.isNetwork
          ? "Can't reach the server."
          : `Couldn't load ${this.what}.`;
    } finally {
      if (this.ctl === mine) this.loading = false;
    }
  }
}
