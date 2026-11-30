import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { UsageService } from "./service.js";

/** A forward step larger than this is a seek or a catch-up, never listening. */
export const MAX_STEP_MS = 15 * 60_000;

/**
 * Pure: the listening time (ms) a progress write adds, or 0. Counts only a forward move of
 * `0 < delta <= min(2 x wall-clock since the previous accepted write, 15 min)`.
 */
export function listenedDelta(
  prev: { positionMs: number; clientUpdatedAt: number },
  next: { positionMs: number; clientUpdatedAt: number },
): number {
  const delta = next.positionMs - prev.positionMs;
  const wall = next.clientUpdatedAt - prev.clientUpdatedAt;
  if (delta <= 0 || wall <= 0) return 0;
  return delta <= Math.min(2 * wall, MAX_STEP_MS) ? delta : 0;
}

interface RateRow {
  size: number | null;
  file_ms: number | null;
  total_size: number | null;
  total_ms: number | null;
}

const rate = (size: number | null, ms: number | null): number =>
  size !== null && ms !== null && size > 0 && ms > 0 ? size / ms : 0;

/**
 * Estimated bandwidth of direct play: media that listeners fetch from the bucket never touches the
 * server, so it is derived from listening time and the file's average bytes per millisecond. Only
 * S3 libraries count (Drive playback is measured exactly) and only when the client says it streamed.
 */
export class UsageEstimator {
  constructor(
    private readonly db: Db,
    private readonly usage: UsageService,
  ) {}

  /** A progress write that was applied; `prev` is the stored row it replaced (none: first write). */
  progress(
    userId: string,
    targetType: "book" | "episode",
    targetId: string,
    prev: { positionMs: number; clientUpdatedAt: number } | undefined,
    next: { positionMs: number; clientUpdatedAt: number },
    streamed: boolean | undefined,
  ): void {
    if (streamed === false || !prev) return;
    const delta = listenedDelta(prev, next);
    if (delta === 0) return;
    const perMs =
      targetType === "book" ? this.bookRate(targetId, next.positionMs) : this.episodeRate(targetId);
    this.usage.record(userId, "stream_estimated", Math.round(delta * perMs));
  }

  /** A recorded music play: `listenedMs` times the track file's bytes per millisecond. */
  play(
    userId: string,
    track: { libraryId: string; size: number; durationMs: number },
    listenedMs: number,
    streamed: boolean | undefined,
  ): void {
    if (streamed === false || !this.isS3(track.libraryId)) return;
    this.usage.record(
      userId,
      "stream_estimated",
      Math.round(listenedMs * rate(track.size, track.durationMs)),
    );
  }

  private isS3(libraryId: string): boolean {
    return (
      this.db.get<{ n: number }>(
        sql`SELECT count(*) n FROM libraries WHERE id = ${libraryId} AND storage_type = 's3'`,
      )?.n === 1
    );
  }

  /** Bytes per ms of the audio file holding `positionMs`, else of the whole book. 0 off S3. */
  private bookRate(itemId: string, positionMs: number): number {
    const r = this.db.get<RateRow>(
      sql`SELECT f.size AS size, f.duration_ms AS file_ms,
                 (SELECT sum(f2.size) FROM book_files b2 JOIN files f2 ON f2.id = b2.file_id WHERE b2.item_id = i.id) AS total_size,
                 i.duration_ms AS total_ms
          FROM items i
          JOIN libraries l ON l.id = i.library_id AND l.storage_type = 's3'
          JOIN book_files bf ON bf.item_id = i.id AND bf.offset_ms <= ${positionMs}
          JOIN files f ON f.id = bf.file_id
          WHERE i.id = ${itemId}
          ORDER BY bf.offset_ms DESC LIMIT 1`,
    );
    if (!r) return 0;
    return rate(r.size, r.file_ms) || rate(r.total_size, r.total_ms);
  }

  /** Only an episode with a preserved copy in S3 is played from the bucket; anything else is not ours. */
  private episodeRate(episodeId: string): number {
    const r = this.db.get<RateRow>(
      sql`SELECT f.size AS size, coalesce(e.duration_ms, f.duration_ms) AS file_ms, NULL AS total_size, NULL AS total_ms
          FROM episodes e
          JOIN items i ON i.id = e.podcast_item_id
          JOIN libraries l ON l.id = i.library_id AND l.storage_type = 's3'
          JOIN files f ON f.id = e.file_id AND f.missing_since IS NULL
          WHERE e.id = ${episodeId}`,
    );
    return r ? rate(r.size, r.file_ms) : 0;
  }
}
