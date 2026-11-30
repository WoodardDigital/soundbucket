/**
 * Retention decisions and preserved-copy key building (phase 4 spec 4a.8). Pure.
 *
 * Retention applies only to episodes that have a preserved copy and are not pinned. It sets or
 * clears `retention_expired_at`; a copy is deleted only once it has been expired for the grace
 * period (hide-then-purge, as for scanned files), so a mistaken policy change is reversible.
 */
import type { RetentionKindValue, StorageModeValue } from "../db/schema.js";

const DAY = 86_400_000;

export interface RetentionEpisode {
  id: string;
  pubDate: number;
  pinned: boolean;
  hasCopy: boolean;
  retentionExpiredAt: number | null;
}

export interface RetentionPolicy {
  mode: StorageModeValue;
  kind: RetentionKindValue;
  value: number | null;
}

export interface RetentionDecision {
  /** Copies that became eligible now: set `retention_expired_at = now`. */
  expire: string[];
  /** Copies that are no longer eligible (policy loosened, pinned): clear the mark. */
  clear: string[];
  /** Copies whose grace has passed: delete the recorded object. */
  purge: string[];
}

/**
 * - `all` expires nothing; `last_n` keeps the N newest episodes of the feed by `pub_date` (copy or
 *   not) and expires copies of older ones; `days` expires copies older than N days.
 * - In a `stream` feed nothing becomes eligible by policy: a copy there exists only because of a pin
 *   (or because the feed used to preserve), and is expired only by an explicit unpin or clear. Such
 *   marks are kept, then purged after the grace.
 */
export function decideRetention(
  episodes: readonly RetentionEpisode[],
  policy: RetentionPolicy,
  now: number,
  graceMs: number,
): RetentionDecision {
  const eligible = new Set<string>();
  if (policy.mode === "preserve" && policy.value !== null) {
    if (policy.kind === "last_n") {
      const ranked = [...episodes].sort((a, b) => b.pubDate - a.pubDate || (a.id < b.id ? -1 : 1));
      for (const [i, e] of ranked.entries()) {
        if (i >= policy.value && e.hasCopy && !e.pinned) eligible.add(e.id);
      }
    } else if (policy.kind === "days") {
      const cutoff = now - policy.value * DAY;
      for (const e of episodes) {
        if (e.hasCopy && !e.pinned && e.pubDate < cutoff) eligible.add(e.id);
      }
    }
  }
  const out: RetentionDecision = { expire: [], clear: [], purge: [] };
  for (const e of episodes) {
    if (!e.hasCopy) continue;
    if (e.pinned) {
      if (e.retentionExpiredAt !== null) out.clear.push(e.id);
      continue;
    }
    if (policy.mode === "preserve") {
      if (eligible.has(e.id)) {
        if (e.retentionExpiredAt === null) out.expire.push(e.id);
      } else if (e.retentionExpiredAt !== null) {
        out.clear.push(e.id);
        continue;
      }
    }
    const marked = e.retentionExpiredAt ?? (eligible.has(e.id) ? now : null);
    if (marked !== null && marked <= now - graceMs) out.purge.push(e.id);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are stripped on purpose
const FORBIDDEN = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;

/** Cut to at most `maxBytes` of UTF-8 without splitting a character. */
export function capBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, "utf8");
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/**
 * A key segment from free text: drops `/ \ : * ? " < > |` and control characters, collapses
 * whitespace and runs of dots (so `..` cannot appear), trims dots and spaces, caps at 100 bytes.
 */
export function slug(s: string, maxBytes = 100): string {
  const t = s
    .replace(FORBIDDEN, "")
    .replace(/\s+/g, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/^[. ]+|[. ]+$/g, "");
  const capped = capBytes(t, maxBytes).replace(/^[. ]+|[. ]+$/g, "");
  return capped === "" ? "untitled" : capped;
}

const pad = (n: number) => String(n).padStart(2, "0");
export function ymd(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const hex8 = (id: string) =>
  id
    .replace(/[^0-9a-fA-F]/g, "")
    .slice(0, 8)
    .toLowerCase();

export interface KeyParts {
  prefix: string;
  showTitle: string;
  podcastId: string;
  pubDate: number;
  episodeTitle: string;
  episodeId: string;
  ext: string;
}

/** Throws when the key could leave the library prefix. */
export function assertSafeKey(key: string, prefix: string): void {
  if (!key.startsWith(prefix) || key.startsWith("/")) throw new Error("unsafe key");
  if (key.includes("..")) throw new Error("unsafe key");
  const segments = key.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) throw new Error("unsafe key");
}

/** `<prefix><show> [<8 hex>]/<yyyy-mm-dd> <title> [<8 hex>].<ext>`; validated before use. */
export function buildPreserveKey(p: KeyParts): string {
  const show = `${slug(p.showTitle)} [${hex8(p.podcastId)}]`;
  const file = `${ymd(p.pubDate)} ${slug(p.episodeTitle)} [${hex8(p.episodeId)}].${p.ext}`;
  const key = `${p.prefix}${show}/${file}`;
  assertSafeKey(key, p.prefix);
  return key;
}

/** Collision suffix: `name [id].mp3` → `name [id]-2.mp3`. */
export function withCollisionSuffix(key: string, n: number): string {
  const dot = key.lastIndexOf(".");
  return `${key.slice(0, dot)}-${n}${key.slice(dot)}`;
}
