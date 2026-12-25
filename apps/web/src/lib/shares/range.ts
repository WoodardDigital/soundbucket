/**
 * The range rules of a snippet share (SHARES-SPEC 7), pure so they can be tested to the millisecond.
 * The Android app implements the same rules; keep the two in step.
 *
 * - A clip is at least 5 s and at most the cap of its kind (songs: the server's music cap, everything
 *   else: the spoken cap). The cap never exceeds the item.
 * - The slider's window is 10 minutes, or the cap of the kind when that is longer (so a clip can
 *   always reach its cap). Items up to the window: the slider spans the whole item. Longer items:
 *   the slider spans the window and a thin overview bar moves it (the selection moves with it).
 * - A handle that would break the minimum or the maximum length pushes the other handle along.
 * - Defaults: 30 s for songs, 60 s for spoken items, starting at the player position when this item
 *   is the one loaded, else at 0.
 * - Whole milliseconds everywhere (the server rejects anything else).
 */
import type { ShareKind, ShareLimits } from "@soundbucket/api";

export const MIN_CLIP_MS = 5000;
/** The shortest span of the two-handle slider for long items; a cap above it widens the span. */
export const WINDOW_MS = 10 * 60_000;
export const DEFAULT_MUSIC_MS = 30_000;
export const DEFAULT_SPOKEN_MS = 60_000;
/** Arrow keys. */
export const KEY_STEP_MS = 1000;
/** PageUp / PageDown. */
export const KEY_PAGE_MS = 10_000;
/** The nudge buttons, in the order they are shown. */
export const NUDGES_MS = [-5000, -1000, 1000, 5000] as const;

/** The numbers the rules need: the server's limits, or the spec's defaults before they are known. */
export type RangeLimits = Pick<ShareLimits, "minMs" | "maxMusicMs" | "maxSpokenMs">;

export const FALLBACK_LIMITS: RangeLimits = {
  minMs: MIN_CLIP_MS,
  maxMusicMs: 60_000,
  maxSpokenMs: 300_000,
};

export interface Range {
  /** Whole item, in ms (the track, the episode, the whole audiobook or sermon). */
  durationMs: number;
  /** Shortest and longest clip for this item (the cap already limited by the item and the window). */
  minMs: number;
  maxMs: number;
  /** The selection, item-level. */
  startMs: number;
  endMs: number;
  /** Left edge of the slider's span; the span is `windowMs` long. */
  windowStartMs: number;
  windowMs: number;
}

export const isSpoken = (kind: ShareKind): boolean => kind !== "track" && kind !== "playlist";

/** The server's cap for the kind. */
export function capFor(kind: ShareKind, limits: RangeLimits): number {
  return kind === "track" || kind === "playlist" ? limits.maxMusicMs : limits.maxSpokenMs;
}

/** The longest clip the picker can make: the cap, never more than the item. */
export function maxClipMs(kind: ShareKind, durationMs: number, limits: RangeLimits): number {
  return Math.max(0, Math.min(capFor(kind, limits), durationMs));
}

/** An item shorter than the minimum clip cannot be shared. */
export function isShareable(durationMs: number, limits: RangeLimits = FALLBACK_LIMITS): boolean {
  return Number.isFinite(durationMs) && durationMs >= limits.minMs;
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(Math.max(n, lo), hi);

/** Whole milliseconds, never NaN. */
const whole = (n: number): number => (Number.isFinite(n) ? Math.round(n) : 0);

/** True when the item is longer than the slider's span: the overview bar is shown. */
export const hasOverview = (r: Pick<Range, "durationMs" | "windowMs">): boolean =>
  r.durationMs > r.windowMs;

/** The slider's span for an item: all of it, or a window of 10 minutes or the cap, whichever is longer. */
export const windowSpan = (durationMs: number, capMs = 0): number =>
  Math.min(durationMs, Math.max(WINDOW_MS, capMs));

/** Largest legal left edge of the span. */
const maxWindowStart = (r: Pick<Range, "durationMs" | "windowMs">): number =>
  Math.max(0, r.durationMs - r.windowMs);

/**
 * The starting selection: `positionMs` (the player, when this item is loaded) or 0, 30 s for songs
 * and 60 s for spoken items, cut to the cap and the end of the item. Near the end of the item the
 * start moves back so the clip is never shorter than the minimum.
 * Null: the item is too short to share.
 */
export function defaultRange(opts: {
  kind: ShareKind;
  durationMs: number;
  limits?: RangeLimits;
  positionMs?: number | null;
}): Range | null {
  const limits = opts.limits ?? FALLBACK_LIMITS;
  const durationMs = Math.max(0, whole(opts.durationMs));
  if (!isShareable(durationMs, limits)) return null;
  const maxMs = maxClipMs(opts.kind, durationMs, limits);
  const minMs = Math.min(limits.minMs, maxMs);
  const wanted = isSpoken(opts.kind) ? DEFAULT_SPOKEN_MS : DEFAULT_MUSIC_MS;
  const len = clamp(wanted, minMs, maxMs);
  const pos = opts.positionMs == null ? 0 : whole(opts.positionMs);
  const startMs = clamp(pos, 0, Math.max(0, durationMs - len));
  const base: Range = {
    durationMs,
    minMs,
    maxMs,
    startMs,
    endMs: startMs + len,
    windowStartMs: 0,
    windowMs: windowSpan(durationMs, capFor(opts.kind, limits)),
  };
  return { ...base, windowStartMs: windowStartFor(base) };
}

/**
 * The span starts at 0 and only moves when the selection lies outside it: then it is centred on the
 * selection and kept inside the item. (Same rule as the Android app.)
 */
function windowStartFor(r: Range, currentStartMs = 0): number {
  const inside = r.startMs >= currentStartMs && r.endMs <= currentStartMs + r.windowMs;
  if (inside) return currentStartMs;
  const mid = (r.startMs + r.endMs) / 2;
  return clamp(Math.round(mid - r.windowMs / 2), 0, maxWindowStart(r));
}

export const clipLengthMs = (r: Pick<Range, "startMs" | "endMs">): number => r.endMs - r.startMs;
export const windowEndMs = (r: Range): number => r.windowStartMs + r.windowMs;

/**
 * Move the start handle. The other handle is pushed along when the clip would get shorter than the
 * minimum (end moves right) or longer than the maximum (end moves left, following the start).
 */
export function setStart(r: Range, ms: number): Range {
  const startMs = clamp(whole(ms), r.windowStartMs, windowEndMs(r) - r.minMs);
  let endMs = r.endMs;
  if (endMs - startMs < r.minMs) endMs = startMs + r.minMs;
  if (endMs - startMs > r.maxMs) endMs = startMs + r.maxMs;
  return { ...r, startMs, endMs };
}

/** Move the end handle; the start handle is pushed the same way. */
export function setEnd(r: Range, ms: number): Range {
  const endMs = clamp(whole(ms), r.windowStartMs + r.minMs, windowEndMs(r));
  let startMs = r.startMs;
  if (endMs - startMs < r.minMs) startMs = endMs - r.minMs;
  if (endMs - startMs > r.maxMs) startMs = endMs - r.maxMs;
  return { ...r, startMs, endMs };
}

export const nudgeStart = (r: Range, deltaMs: number): Range => setStart(r, r.startMs + deltaMs);
export const nudgeEnd = (r: Range, deltaMs: number): Range => setEnd(r, r.endMs + deltaMs);

/** Keyboard on a handle: arrows 1 s, PageUp / PageDown 10 s. Home and End jump to the ends of the span. */
export function keyDeltaMs(key: string): number | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return KEY_STEP_MS;
    case "ArrowLeft":
    case "ArrowDown":
      return -KEY_STEP_MS;
    case "PageUp":
      return KEY_PAGE_MS;
    case "PageDown":
      return -KEY_PAGE_MS;
    default:
      return null;
  }
}

/** A pointer at `fraction` (0 to 1) of the slider's width, snapped to whole seconds. */
export function msAtFraction(r: Range, fraction: number): number {
  const ms = r.windowStartMs + clamp(fraction, 0, 1) * r.windowMs;
  return Math.round(ms / 1000) * 1000;
}

/** Slide the span (the overview bar). The selection travels with it, so it stays inside the item. */
export function moveWindow(r: Range, windowStartMs: number): Range {
  const next = clamp(whole(windowStartMs), 0, maxWindowStart(r));
  const delta = next - r.windowStartMs;
  return { ...r, windowStartMs: next, startMs: r.startMs + delta, endMs: r.endMs + delta };
}

/** The overview bar's pointer position to a span position: the span is centred on the pointer. */
export function windowStartAtFraction(r: Range, fraction: number): number {
  const centre = clamp(fraction, 0, 1) * r.durationMs;
  return Math.round((centre - r.windowMs / 2) / 1000) * 1000;
}

/**
 * "Start at current position": the clip starts at `positionMs` and keeps its length, cut to the end of
 * the item (the start moves back when there is not enough left). The span follows.
 */
export function startAtPosition(r: Range, positionMs: number): Range {
  const len = clipLengthMs(r);
  const startMs = clamp(whole(positionMs), 0, Math.max(0, r.durationMs - len));
  const moved: Range = { ...r, startMs, endMs: startMs + len };
  return { ...moved, windowStartMs: windowStartFor(moved, r.windowStartMs) };
}

/** Selection and span as fractions of the slider and of the overview bar (for drawing). */
export function layout(r: Range): {
  selLeft: number;
  selWidth: number;
  winLeft: number;
  winWidth: number;
  overSelLeft: number;
  overSelWidth: number;
} {
  const sel = (ms: number) => (r.windowMs > 0 ? (ms - r.windowStartMs) / r.windowMs : 0);
  const over = (ms: number) => (r.durationMs > 0 ? ms / r.durationMs : 0);
  return {
    selLeft: sel(r.startMs),
    selWidth: (r.endMs - r.startMs) / r.windowMs,
    winLeft: over(r.windowStartMs),
    winWidth: r.windowMs / r.durationMs,
    overSelLeft: over(r.startMs),
    overSelWidth: (r.endMs - r.startMs) / r.durationMs,
  };
}

/** Why a range cannot be sent, or null when it can (the checks the server makes, before the trip). */
export function rangeProblem(r: Range, kind: ShareKind, limits: RangeLimits): string | null {
  const len = r.endMs - r.startMs;
  const cap = capFor(kind, limits);
  if (!Number.isInteger(r.startMs) || !Number.isInteger(r.endMs)) return "Pick whole seconds.";
  if (r.startMs < 0 || r.endMs > r.durationMs || len <= 0) return "Pick a part of the item.";
  if (len < limits.minMs) return `Clips must be at least ${seconds(limits.minMs)}.`;
  if (len > cap) return capSentence(kind, cap);
  return null;
}

// ---- words ---------------------------------------------------------------------------------------

/** 5000 -> "5 seconds", 60000 -> "1 minute", 90000 -> "1 minute 30 seconds", 7200000 -> "2 hours". */
export function seconds(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
  if (m) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
  if (s || parts.length === 0) parts.push(`${s} ${s === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

/** "Clips of songs can be up to 60 seconds". Whole minutes read as minutes. */
export function capSentence(kind: ShareKind, capMs: number): string {
  const what =
    kind === "track" || kind === "playlist"
      ? "songs"
      : kind === "episode"
        ? "episodes"
        : kind === "book"
          ? "audiobooks"
          : "sermons";
  return `Clips of ${what} can be up to ${capLength(capMs)}.`;
}

/** 60000 -> "60 seconds", 600000 -> "10 minutes". */
function capLength(capMs: number): string {
  const total = Math.round(capMs / 1000);
  return total % 60 === 0 && total >= 120 ? seconds(capMs) : `${total} seconds`;
}

/**
 * Said on a playlist link when at least one song is longer than the cap. `longestMs` is the longest
 * song, or null when the page does not know every duration: then it is said whenever the cap is below
 * ten minutes (the largest the server allows), since a song could be longer.
 */
export function songCapNote(capMs: number, longestMs: number | null): string | null {
  const applies = longestMs === null ? capMs < 600_000 : longestMs > capMs;
  return applies ? `Each song plays for up to ${capLength(capMs)}.` : null;
}

// ---- books and sermons: one file only ----------------------------------------------------------------

export interface FileSpan {
  offsetMs: number;
  durationMs: number;
}

/**
 * The server cuts an audiobook or sermon clip from the one file that holds its start and ends it at
 * the end of that file. The end the server will use, or null when less than the minimum is left there.
 * Single-file items (all tracks and episodes) return the range as given.
 */
export function clampToFile(
  files: FileSpan[],
  startMs: number,
  endMs: number,
  minMs: number = MIN_CLIP_MS,
): { endMs: number; clamped: boolean } | null {
  if (files.length === 0) return { endMs, clamped: false };
  let at = -1;
  for (let i = 0; i < files.length; i++) if ((files[i] as FileSpan).offsetMs <= startMs) at = i;
  const file = files[at];
  if (!file) return null;
  const next = files[at + 1];
  const fileEnd = next
    ? next.offsetMs
    : file.durationMs > 0
      ? file.offsetMs + file.durationMs
      : Number.POSITIVE_INFINITY;
  const end = Math.min(endMs, fileEnd);
  if (end - startMs < minMs) return null;
  return { endMs: end, clamped: end < endMs };
}
