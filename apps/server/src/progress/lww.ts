/** Pure last-write-wins decisions for progress and bookmarks (`PHASE2-SPEC.md` 2a.9). */

export const FUTURE_SKEW_MS = 5 * 60_000;
export const MAX_AGE_MS = 365 * 86_400_000;
export const MAX_LISTENED_MS = 6 * 3_600_000;

export class ProgressInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProgressInputError";
  }
}

export interface StoredProgress {
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  finishedAt: number | null;
  clientUpdatedAt: number;
  serverUpdatedAt: number;
  deviceId: string | null;
}

export interface ProgressInput {
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  clientUpdatedAt: number;
  deviceId?: string | null;
  /** Import only: the finish time reported by the source. */
  finishedAt?: number | null;
}

export interface ProgressDecision {
  applied: boolean;
  /** The winning row: the new one when applied, else the stored one. */
  row: StoredProgress;
}

/**
 * A client clock more than five minutes ahead is clamped to server time (a wrong device clock
 * must not win forever). Older than `maxAgeMs` (a year by default) is refused.
 */
export function clampClientTime(
  clientUpdatedAt: number,
  now: number,
  maxAgeMs = MAX_AGE_MS,
): number {
  if (clientUpdatedAt < now - maxAgeMs) {
    throw new ProgressInputError("timestamp_too_old", "clientUpdatedAt is more than a year old");
  }
  return clientUpdatedAt > now + FUTURE_SKEW_MS ? now : clientUpdatedAt;
}

export function decideProgress(
  existing: StoredProgress | undefined,
  input: ProgressInput,
  now: number,
  opts: { maxAgeMs?: number } = {},
): ProgressDecision {
  if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) {
    throw new ProgressInputError("invalid_duration", "durationMs must be greater than 0");
  }
  const clientUpdatedAt = clampClientTime(input.clientUpdatedAt, now, opts.maxAgeMs);
  if (existing && clientUpdatedAt <= existing.clientUpdatedAt)
    return { applied: false, row: existing };
  const positionMs = Math.min(
    Math.max(Math.round(input.positionMs), 0),
    Math.round(input.durationMs),
  );
  const finishedAt = input.isFinished
    ? (existing?.finishedAt ?? input.finishedAt ?? clientUpdatedAt)
    : null;
  return {
    applied: true,
    row: {
      positionMs,
      durationMs: Math.round(input.durationMs),
      isFinished: input.isFinished,
      finishedAt,
      clientUpdatedAt,
      serverUpdatedAt: now,
      deviceId: input.deviceId ?? null,
    },
  };
}

export interface StoredBookmark {
  positionMs: number;
  note: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  itemId: string;
}

export interface BookmarkInput {
  itemId: string;
  positionMs: number;
  note: string;
  clientUpdatedAt: number;
}

export interface BookmarkDecision {
  applied: boolean;
  row: StoredBookmark;
}

export function decideBookmarkUpsert(
  existing: StoredBookmark | undefined,
  input: BookmarkInput,
  durationMs: number,
  now: number,
  opts: { maxAgeMs?: number } = {},
): BookmarkDecision {
  const t = clampClientTime(input.clientUpdatedAt, now, opts.maxAgeMs);
  if (existing && t <= existing.updatedAt) return { applied: false, row: existing };
  return {
    applied: true,
    row: {
      itemId: input.itemId,
      positionMs: Math.min(Math.max(Math.round(input.positionMs), 0), Math.max(durationMs, 0)),
      note: input.note,
      createdAt: existing?.createdAt ?? t,
      updatedAt: t,
      deletedAt: null,
    },
  };
}

/** A tombstone wins only over an older write (same strict-greater rule). */
export function decideBookmarkDelete(
  existing: StoredBookmark | undefined,
  clientUpdatedAt: number,
  now: number,
): BookmarkDecision | null {
  if (!existing) return null;
  const t = clampClientTime(clientUpdatedAt, now);
  if (t <= existing.updatedAt) return { applied: false, row: existing };
  return { applied: true, row: { ...existing, updatedAt: t, deletedAt: t } };
}
