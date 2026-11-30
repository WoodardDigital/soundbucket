/**
 * Podcast discovery through the iTunes Search API (phase 4 spec 4a.13). The server makes the
 * call, for admins and library admins only, on typed searches only. Apple sees the term and the
 * server's address, nothing about users. No artwork URL is returned or fetched.
 */
import type { DiscoverResponse, DiscoverResult } from "@soundbucket/api";
import { HttpError } from "../http/errors.js";
import { MinIntervalLimiter } from "../lib/ratelimit-min-interval.js";
import { MB, type PodcastEnv } from "./env.js";
import { cleanText, decodeEntities } from "./feed.js";
import { readAll, type SafeFetch } from "./safe-fetch.js";
import { checkUrlSyntax } from "./ssrf.js";

const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE = 200;
const MAX_QUEUED = 3;

export const normaliseTerm = (q: string): string => q.trim().toLowerCase().replace(/\s+/g, " ");

const text = (v: unknown, cap: number): string | null => {
  if (typeof v !== "string") return null;
  const t = cleanText(decodeEntities(v).replace(/\s+/g, " "), cap);
  return t === "" ? null : t;
};

/** Map the raw iTunes JSON to the five fields; `feedUrl` kept only if it passes the syntax policy. */
export function mapResults(json: unknown, limit: number): DiscoverResult[] {
  const rows =
    typeof json === "object" &&
    json !== null &&
    Array.isArray((json as { results?: unknown }).results)
      ? ((json as { results: unknown[] }).results as unknown[])
      : [];
  const out: DiscoverResult[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const o = r as Record<string, unknown>;
    const title = text(o.collectionName ?? o.trackName, 300);
    const feed = typeof o.feedUrl === "string" ? checkUrlSyntax(o.feedUrl.trim()) : null;
    if (!title || !feed?.ok) continue;
    const feedUrl = feed.url.href;
    if (seen.has(feedUrl)) continue;
    seen.add(feedUrl);
    const id = o.collectionId ?? o.trackId;
    const count = o.trackCount;
    out.push({
      title,
      author: text(o.artistName, 300),
      feedUrl,
      itunesId: typeof id === "number" || typeof id === "string" ? String(id).slice(0, 30) : null,
      episodeCount:
        typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function createDiscover(
  env: PodcastEnv,
  deps: { fetch: SafeFetch; limiter?: MinIntervalLimiter },
) {
  const limiter = deps.limiter ?? new MinIntervalLimiter({ minMs: 3000, now: env.now });
  const cache = new Map<string, { at: number; results: DiscoverResult[] }>();
  let queued = 0;

  const unavailable = () =>
    new HttpError(502, "search_unavailable", "podcast search is unavailable right now");

  return {
    async search(rawTerm: string, limit: number): Promise<DiscoverResponse> {
      if (!env.cfg.enabled) {
        throw new HttpError(503, "podcasts_disabled", "podcasts are disabled on this server");
      }
      if (!env.cfg.searchEnabled) throw new HttpError(404, "not_found", "discovery is disabled");
      const term = normaliseTerm(rawTerm);
      const key = `${limit}:${term}`;
      const hit = cache.get(key);
      if (hit && env.now() - hit.at < CACHE_TTL_MS) {
        env.metrics.podcastSearch.inc({ outcome: "cached" });
        return { results: hit.results };
      }
      // Apple documents about 20 calls a minute: one call every 3 s, process-wide.
      if (queued >= MAX_QUEUED) {
        env.metrics.podcastSearch.inc({ outcome: "throttled" });
        throw new HttpError(429, "rate_limited", "too many searches; try again shortly", {
          "retry-after": "3",
        });
      }
      queued++;
      try {
        await limiter.acquire();
      } finally {
        queued--;
      }
      try {
        const base = new URL(env.cfg.searchUrl);
        // https only, host fixed by configuration (a local test fake is reachable only through the
        // allow-list, like every other loopback host).
        if (
          base.protocol !== "https:" &&
          !env.cfg.allowHosts.hostAllowed(base.hostname, Number(base.port || 80))
        ) {
          throw unavailable();
        }
        base.search = new URLSearchParams({
          media: "podcast",
          entity: "podcast",
          limit: String(limit),
          country: env.cfg.searchCountry,
          term,
        }).toString();
        const res = await deps.fetch({
          url: base.href,
          purpose: "search",
          maxBytes: MB,
          totalTimeoutMs: 10_000,
          headers: { accept: "application/json" },
        });
        if (res.status !== 200) {
          res.destroy();
          throw unavailable();
        }
        const json = JSON.parse((await readAll(res)).toString("utf8")) as unknown;
        const results = mapResults(json, limit);
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
        cache.set(key, { at: env.now(), results });
        env.metrics.podcastSearch.inc({ outcome: "ok" });
        return { results };
      } catch (e) {
        env.metrics.podcastSearch.inc({ outcome: "error" });
        if (e instanceof HttpError) throw e;
        env.logger.warn("podcast search failed");
        throw unavailable();
      }
    },
  };
}

export type Discover = ReturnType<typeof createDiscover>;
