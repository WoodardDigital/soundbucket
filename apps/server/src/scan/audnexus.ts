import type { ItemMetadata } from "./metadata.js";
import { sortTitle } from "./metadata.js";

export interface AudnexusSettings {
  url: string;
  region: string;
  userAgent: string;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Fill only the fields of `meta` that are still empty from an Audnexus book response. It never
 * changes a title, an author or a cover. Returns the changed copy, or null if nothing was filled.
 */
export function fillFromAudnexus(meta: ItemMetadata, body: unknown): ItemMetadata | null {
  if (!isObj(body)) return null;
  const next: ItemMetadata = { ...meta };
  let changed = false;
  if (!next.description) {
    const d = str(body.summary) ?? str(body.description);
    if (d) {
      next.description = stripHtml(d).slice(0, 10_000);
      changed = true;
    }
  }
  if (next.publishYear === null) {
    const r = str(body.releaseDate);
    if (r && /^\d{4}/.test(r)) {
      next.publishYear = Number(r.slice(0, 4));
      changed = true;
    }
  }
  if (next.narrators.length === 0 && Array.isArray(body.narrators)) {
    const names = body.narrators
      .filter(isObj)
      .map((n) => str(n.name))
      .filter((n): n is string => n !== null);
    if (names.length > 0) {
      next.narrators = names;
      changed = true;
    }
  }
  if (isObj(body.seriesPrimary)) {
    const name = str(body.seriesPrimary.name);
    if (name && !next.series) {
      next.series = { name, sequence: str(body.seriesPrimary.position) };
      changed = true;
    } else if (name && next.series && next.series.sequence === null) {
      const pos = str(body.seriesPrimary.position);
      if (pos && next.series.name === name) {
        next.series = { name, sequence: pos };
        changed = true;
      }
    }
  }
  if (!next.language) {
    const l = str(body.language);
    if (l) {
      next.language = l.toLowerCase();
      changed = true;
    }
  }
  if (!next.subtitle) {
    const sub = str(body.subtitle);
    if (sub) {
      next.subtitle = sub;
      changed = true;
    }
  }
  next.sortTitle = sortTitle(next.title);
  return changed ? next : null;
}

export type Fetcher = typeof fetch;

/** One request at a time, 10 s timeout, no retries. Errors are reported by throwing. */
export function createAudnexus(settings: AudnexusSettings, fetcher: Fetcher = fetch) {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    lookup(asin: string): Promise<unknown> {
      const run = async () => {
        const url = `${settings.url}/books/${encodeURIComponent(asin)}?region=${encodeURIComponent(settings.region)}`;
        const res = await fetcher(url, {
          headers: { "user-agent": settings.userAgent, accept: "application/json" },
          signal: AbortSignal.timeout(settings.timeoutMs ?? 10_000),
        });
        if (!res.ok) throw new Error(`audnexus returned HTTP ${res.status}`);
        return res.json();
      };
      const p = chain.then(run, run);
      chain = p.catch(() => undefined);
      return p;
    },
  };
}
export type Audnexus = ReturnType<typeof createAudnexus>;
