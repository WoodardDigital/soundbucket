/** Pure rules of skip segments (YOUTUBE-ADSKIP-SPEC 5.3, 5.4 and 6): no I/O, no database. */
import { createHash } from "node:crypto";
import type { SegmentCategory, SegmentSource, SkipMode } from "../db/schema.js";

/** Built-in per-category modes (D6): sponsor and self-promo ask, intro and outro stay off. */
export const BUILTIN_MODES: Record<SegmentCategory, SkipMode> = {
  sponsor: "button",
  selfpromo: "button",
  intro: "off",
  outro: "off",
};

export type ModeMap = Partial<Record<SegmentCategory, SkipMode>>;

/**
 * The behaviour of one segment for one member: the show's override, else the member's default, else
 * the built-in. `off` means the segment is omitted. An AI segment below `aiAutoMin` confidence
 * never auto-skips (`auto` becomes `button`).
 */
export function resolveAction(
  category: SegmentCategory,
  source: SegmentSource,
  confidence: number,
  show: ModeMap | undefined,
  member: ModeMap | undefined,
  aiAutoMin: number,
): "auto" | "button" | "off" {
  const mode = show?.[category] ?? member?.[category] ?? BUILTIN_MODES[category];
  if (mode === "auto" && source === "ai" && confidence < aiAutoMin) return "button";
  return mode;
}

// --- SponsorBlock ---------------------------------------------------------------------------

export const SB_CATEGORIES: readonly SegmentCategory[] = ["sponsor", "selfpromo", "intro", "outro"];
const MIN_SEGMENT_MS = 1000;
const MERGE_GAP_MS = 1000;

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** A YouTube video id: 11 characters of `[A-Za-z0-9_-]`. */
export const isVideoId = (s: string): boolean => /^[A-Za-z0-9_-]{11}$/.test(s);

/** One segment of a SponsorBlock entry, as kept in the cache. Times are seconds. */
export interface SbSegment {
  id: string;
  category: SegmentCategory;
  start: number;
  end: number;
  votes: number;
  locked: boolean;
  /** SponsorBlock's `videoDuration` for this submission, seconds; 0 when it did not know. */
  videoDuration: number;
}

export interface MappedSegment {
  upstreamId: string;
  category: SegmentCategory;
  startMs: number;
  endMs: number;
  confidence: number;
}

/** `locked` 1.0; otherwise clamp(0.6 + 0.05 * votes, 0.5, 0.95). */
export const sbConfidence = (votes: number, locked: boolean): number =>
  locked ? 1 : Math.min(0.95, Math.max(0.5, 0.6 + 0.05 * votes));

export interface MapResult {
  segments: MappedSegment[];
  /** Every submission carried a duration that does not fit this file: nothing is stored. */
  mismatch: boolean;
}

/** Timeline guard: `|a - b| <= max(2000 ms, 0.5 % of the duration)`. */
export function durationsAgree(videoDurationMs: number, fileDurationMs: number): boolean {
  const tol = Math.max(2000, fileDurationMs * 0.005);
  return Math.abs(videoDurationMs - fileDurationMs) <= tol;
}

/**
 * Turn cached SponsorBlock segments into ranges on this file: drop low votes, apply the timeline
 * guard, convert to ms and clamp to the file, merge same-category overlaps and gaps under 1 s, drop
 * anything under 1 s. A submission that reports no video duration cannot be checked and is kept.
 */
export function mapSegments(
  raw: readonly SbSegment[],
  fileDurationMs: number,
  minVotes: number,
): MapResult {
  const wanted = raw.filter((s) => SB_CATEGORIES.includes(s.category) && s.votes >= minVotes);
  let checked = 0;
  const fits = wanted.filter((s) => {
    if (!(s.videoDuration > 0)) return true;
    checked++;
    return durationsAgree(Math.round(s.videoDuration * 1000), fileDurationMs);
  });
  const mismatch = wanted.length > 0 && fits.length === 0 && checked > 0;
  const rows = fits
    .map((s) => ({
      upstreamId: s.id,
      category: s.category,
      startMs: Math.max(0, Math.min(fileDurationMs, Math.round(s.start * 1000))),
      endMs: Math.max(0, Math.min(fileDurationMs, Math.round(s.end * 1000))),
      confidence: sbConfidence(s.votes, s.locked),
    }))
    .filter((s) => s.endMs - s.startMs >= MIN_SEGMENT_MS)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: MappedSegment[] = [];
  for (const r of rows) {
    const prev = [...out].reverse().find((o) => o.category === r.category);
    if (prev && r.startMs <= prev.endMs + MERGE_GAP_MS) {
      prev.endMs = Math.max(prev.endMs, r.endMs);
      prev.confidence = Math.min(prev.confidence, r.confidence);
    } else {
      out.push({ ...r });
    }
  }
  return { segments: out.sort((a, b) => a.startMs - b.startMs), mismatch };
}

// --- cache TTLs (5.4) -----------------------------------------------------------------------

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const FOUND_TTL_MS = 7 * DAY;
const ERROR_BASE_MS = 15 * 60_000;
const ERROR_MAX_MS = 6 * HOUR;

/** `none` expires after 24 h for a video under 7 days old (segments arrive late), else 7 days. */
export function noneTtlMs(now: number, uploadedAt: number | null): number {
  return uploadedAt !== null && now - uploadedAt < 7 * DAY ? DAY : 7 * DAY;
}

/** Exponential backoff 15 min, 30 min, ... capped at 6 h; a `Retry-After` (ms) can only lengthen it. */
export function errorBackoffMs(attempts: number, retryAfterMs: number | null): number {
  const exp = Math.min(ERROR_MAX_MS, ERROR_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.max(exp, Math.min(retryAfterMs ?? 0, 24 * HOUR));
}

/** `Retry-After` as ms: delta-seconds or an HTTP date; null when absent or unusable. */
export function parseRetryAfter(v: string | string[] | undefined, now: number): number | null {
  const s = (Array.isArray(v) ? v[0] : v)?.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Math.min(Number(s), 86_400) * 1000;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}
