import type {
  ItemSummary,
  MusicSearchResponse,
  PodcastSearchResponse,
  RequestSearchResult,
  SermonSummary,
} from "@soundbucket/api";

/**
 * The last few results per search term, kept in memory for the life of the page. Coming back to
 * Search from an album shows them at once; the page then refreshes them quietly.
 */
export class TermCache<T> {
  private readonly map = new Map<string, T>();

  constructor(private readonly max = 20) {}

  /** `scope` (the signed-in user) keeps one account's results from showing for another. */
  private key(scope: string, term: string): string {
    return `${scope}\u0000${term.trim().toLowerCase()}`;
  }

  get(scope: string, term: string): T | undefined {
    return this.map.get(this.key(scope, term));
  }

  set(scope: string, term: string, value: T): void {
    const k = this.key(scope, term);
    this.map.delete(k); // re-insert so the newest term is last
    this.map.set(k, value);
    for (const old of [...this.map.keys()].slice(0, Math.max(0, this.map.size - this.max))) {
      this.map.delete(old);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export const requestSearches = new TermCache<RequestSearchResult[]>();
export const bookSearches = new TermCache<{ items: ItemSummary[]; total: number }>();
export const sermonSearches = new TermCache<SermonSummary[]>();
export const musicSearches = new TermCache<MusicSearchResponse>();
export const podcastSearches = new TermCache<PodcastSearchResponse>();
