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

/** A book record is a few KB; anything near this is not Audnexus. */
const MAX_BODY_BYTES = 1024 * 1024;

/** Read a body, stopping once it passes `max` bytes. */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error("audnexus response too large");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > max) {
        await res.body.cancel().catch(() => undefined);
        throw new Error("audnexus response too large");
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One request at a time, 10 s timeout, no retries. Errors are reported by throwing. Redirects are
 * not followed blindly (one hop to the same origin at most) and the body is capped at 1 MB.
 */
export function createAudnexus(settings: AudnexusSettings, fetcher: Fetcher = fetch) {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    lookup(asin: string): Promise<unknown> {
      const run = async () => {
        const first = new URL(
          `${settings.url}/books/${encodeURIComponent(asin)}?region=${encodeURIComponent(settings.region)}`,
        );
        let target = first;
        let res: Response | undefined;
        for (let hop = 0; hop < 2; hop++) {
          res = await fetcher(target, {
            redirect: "manual",
            credentials: "omit",
            headers: { "user-agent": settings.userAgent, accept: "application/json" },
            signal: AbortSignal.timeout(settings.timeoutMs ?? 10_000),
          });
          if (res.status >= 300 && res.status < 400 && hop === 0) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => undefined);
            if (!loc) throw new Error("audnexus redirect without a location");
            target = new URL(loc, target);
            if (target.origin !== first.origin) throw new Error("audnexus redirected elsewhere");
            continue;
          }
          break;
        }
        if (!res) throw new Error("audnexus gave no response");
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`audnexus returned HTTP ${res.status}`);
        }
        return JSON.parse(await readCapped(res, MAX_BODY_BYTES)) as unknown;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => undefined);
      return p;
    },
  };
}
export type Audnexus = ReturnType<typeof createAudnexus>;
