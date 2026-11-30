import {
  createSafeFetch,
  FetchError,
  type Resolver,
  readAll,
  type SafeFetch,
  type Transport,
} from "../podcasts/safe-fetch.js";

/**
 * Cover proxy for album requests (PHASE7-SPEC 7a.9). The PWA loads no third-party images, so covers
 * come through `GET /api/requests/cover?u=`. Only an exact host allow-list is fetched (through the
 * Phase 4 `safeFetch`, with an https-only policy); redirects may land on `*.archive.org` **(verify)**.
 *
 * Deviation from the spec: the image is served as fetched (jpeg, png or webp, at most 500 KB) and
 * kept in a 24 h in-memory LRU, instead of being resized by the art pipeline and cached on disk.
 */
export const COVER_HOSTS = ["coverartarchive.org", "archive.org"] as const;
export const COVER_REDIRECT_SUFFIXES = [".archive.org"] as const;
export const MAX_COVER_BYTES = 500 * 1024;
export const COVER_TTL_MS = 24 * 3_600_000;
export const COVER_CACHE_ENTRIES = 200;
const COVER_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** The https URL of an allow-listed cover, else null (`http:` is upgraded; no credentials, no odd ports). */
export function allowedCoverUrl(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 600) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || (u.port && u.port !== "443" && u.port !== "80")) return null;
  if (!(COVER_HOSTS as readonly string[]).includes(u.hostname.toLowerCase())) return null;
  u.protocol = "https:";
  u.port = "";
  u.hash = "";
  return u.toString();
}

/** Same-origin URL the PWA can put in an `<img>`; null when the cover is not allow-listed. */
export function coverProxyPath(raw: string | null | undefined): string | null {
  const ok = allowedCoverUrl(raw);
  return ok ? `/api/requests/cover?u=${encodeURIComponent(ok)}` : null;
}

export interface CoverImage {
  contentType: string;
  body: Buffer;
}

export interface CoverFetcherOptions {
  userAgent: string;
  now?: () => number;
  /** Test hooks for the underlying safe fetch. */
  resolver?: Resolver;
  transport?: Transport;
  safeFetch?: SafeFetch;
  ttlMs?: number;
  maxEntries?: number;
}

export interface CoverFetcher {
  /** `null` when the URL is not allow-listed, the fetch failed, or the image is unusable. */
  get(url: string): Promise<CoverImage | null>;
  readonly size: number;
}

export function createCoverFetcher(o: CoverFetcherOptions): CoverFetcher {
  const now = o.now ?? Date.now;
  const ttl = o.ttlMs ?? COVER_TTL_MS;
  const max = o.maxEntries ?? COVER_CACHE_ENTRIES;
  const cache = new Map<string, { at: number; img: CoverImage }>();
  const safeFetch =
    o.safeFetch ??
    createSafeFetch({
      userAgent: o.userAgent,
      resolver: o.resolver,
      transport: o.transport,
      allowHosts: COVER_HOSTS,
      redirectHostSuffixes: COVER_REDIRECT_SUFFIXES,
      httpsOnly: true,
    });
  const inflight = new Map<string, Promise<CoverImage | null>>();

  async function load(url: string): Promise<CoverImage | null> {
    try {
      const res = await safeFetch({
        url,
        purpose: "cover",
        maxBytes: MAX_COVER_BYTES,
        totalTimeoutMs: 15_000,
        headers: { accept: "image/jpeg,image/png,image/webp" },
      });
      if (res.status !== 200) {
        res.destroy();
        return null;
      }
      const type = String(res.headers["content-type"] ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      if (!type || !COVER_TYPES.has(type)) {
        res.destroy();
        return null;
      }
      const body = await readAll(res);
      if (body.length === 0 || body.length > MAX_COVER_BYTES) return null;
      return { contentType: type, body };
    } catch (err) {
      if (err instanceof FetchError) return null;
      return null;
    }
  }

  return {
    get size() {
      return cache.size;
    },
    async get(raw) {
      const url = allowedCoverUrl(raw);
      if (!url) return null;
      const hit = cache.get(url);
      if (hit && now() - hit.at < ttl) {
        // Refresh recency: Map order is the LRU order.
        cache.delete(url);
        cache.set(url, hit);
        return hit.img;
      }
      cache.delete(url);
      let p = inflight.get(url);
      if (!p) {
        p = load(url).finally(() => inflight.delete(url));
        inflight.set(url, p);
      }
      const img = await p;
      if (img) {
        cache.set(url, { at: now(), img });
        while (cache.size > max) {
          const oldest = cache.keys().next();
          if (oldest.done) break;
          cache.delete(oldest.value);
        }
      }
      return img;
    },
  };
}
