/** Range rules of a share (SHARES-SPEC 3 and 4), kept pure so they are easy to test. */
import { HttpError } from "../http/errors.js";
import type { ShareKindName } from "./targets.js";

/** Shortest clip, fixed. */
export const MIN_CLIP_MS = 5000;

export interface ClipCaps {
  maxMusicMs: number;
  maxSpokenMs: number;
}

export const capFor = (kind: ShareKindName, caps: ClipCaps): number =>
  kind === "track" ? caps.maxMusicMs : caps.maxSpokenMs;

const invalid = (message: string, caps: { maxMs: number }) =>
  new HttpError(400, "invalid_range", message, {}, { maxMs: caps.maxMs, minMs: MIN_CLIP_MS });

/**
 * `0 <= start < end <= duration` (end is clamped to the duration), whole milliseconds, at least 5 s
 * and at most the cap of the kind. `durationMs` null means the duration is unknown: nothing to clamp to.
 */
export function validateRange(
  kind: ShareKindName,
  durationMs: number | null,
  startMs: unknown,
  endMs: unknown,
  caps: ClipCaps,
): { startMs: number; endMs: number } {
  const maxMs = capFor(kind, caps);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) {
    throw invalid("startMs and endMs must be whole milliseconds", { maxMs });
  }
  const start = startMs as number;
  let end = endMs as number;
  if (start < 0 || start >= end) throw invalid("the clip must start before it ends", { maxMs });
  if (durationMs !== null) {
    if (start >= durationMs) throw invalid("the clip starts after the end of the item", { maxMs });
    end = Math.min(end, durationMs);
  }
  if (end - start < MIN_CLIP_MS) {
    throw invalid(`a clip must be at least ${MIN_CLIP_MS / 1000} seconds`, { maxMs });
  }
  if (end - start > maxMs) {
    throw invalid(`a clip can be up to ${Math.round(maxMs / 1000)} seconds`, { maxMs });
  }
  return { startMs: start, endMs: end };
}

export interface BookFile {
  id: string;
  key: string;
  offsetMs: number;
  durationMs: number;
}

export interface BookPlan {
  file: BookFile;
  /** Range inside the file. */
  relStartMs: number;
  relEndMs: number;
  /** The item-level range actually used (the end is clamped to the end of the file). */
  startMs: number;
  endMs: number;
}

/**
 * Audiobook and sermon positions are item-level (`book_files.offset_ms`). The clip comes from the file
 * that holds `startMs`; one that runs past it is cut at the end of that file. Null: less than 5 s of
 * that file is left, or there is no file for that position.
 */
export function planBookRange(
  files: BookFile[],
  itemDurationMs: number,
  startMs: number,
  endMs: number,
): BookPlan | null {
  let at = -1;
  for (let i = 0; i < files.length; i++) {
    if ((files[i] as BookFile).offsetMs <= startMs) at = i;
  }
  const file = files[at];
  if (!file) return null;
  const next = files[at + 1];
  // The end of this file: the next one's offset or its own length, whichever comes first.
  const gap = next ? next.offsetMs : Number.POSITIVE_INFINITY;
  const own = file.durationMs > 0 ? file.offsetMs + file.durationMs : Number.POSITIVE_INFINITY;
  const known = Math.min(gap, own);
  const fileEnd = Number.isFinite(known) ? known : itemDurationMs;
  const end = Math.min(endMs, fileEnd);
  if (end - startMs < MIN_CLIP_MS) return null;
  return {
    file,
    relStartMs: startMs - file.offsetMs,
    relEndMs: end - file.offsetMs,
    startMs,
    endMs: end,
  };
}
