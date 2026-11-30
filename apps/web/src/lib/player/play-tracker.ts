/**
 * Play accumulation (3a.9, 3b.4). Counts real listening time for the current track and produces at
 * most one history entry per play, when the track ends, is skipped or the context is left. A play
 * needs at least `min(30 s, 50% of the track)` of playback. Pure: the clock and id source are injected.
 */
import type { PlayPut } from "@soundbucket/api";

export const PLAY_MIN_MS = 30_000;
export const MAX_LISTENED_MS = 6 * 3600_000;

/** Listening time that counts as a play for a track of `durationMs`. */
export function playThresholdMs(durationMs: number, minMs = PLAY_MIN_MS): number {
  return Math.min(minMs, durationMs * 0.5);
}

/**
 * Where a play came from: an album, a playlist, Liked Songs (`liked`, id always "liked") or a radio
 * (`radio`, any id, default "radio"). `null` for a context with no server history (Downloaded).
 */
export interface PlayContext {
  contextType: "album" | "playlist" | "liked" | "radio" | null;
  contextId: string | null;
}

export class PlayTracker {
  private track: { id: string; durationMs: number } | null = null;
  private ctx: PlayContext = { contextType: null, contextId: null };
  private startedAt = 0;
  private listened = 0;
  private since: number | null = null;

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
    private readonly deviceId: () => string,
  ) {}

  /** A track became current (not necessarily playing yet). Discards anything unfinished: call `finish` first. */
  begin(track: { id: string; durationMs: number }, ctx: PlayContext): void {
    this.track = track;
    this.ctx = ctx;
    this.startedAt = this.now();
    this.listened = 0;
    this.since = null;
  }

  /** Playback started or resumed. */
  resume(): void {
    if (this.track && this.since === null) this.since = this.now();
  }

  /** Playback paused, stalled or stopped. */
  pause(): void {
    if (this.since !== null) {
      this.listened += Math.max(0, this.now() - this.since);
      this.since = null;
    }
  }

  get listenedMs(): number {
    return this.listened + (this.since !== null ? Math.max(0, this.now() - this.since) : 0);
  }

  /** Close the current track. Returns the entry to queue, or null when it did not count. Idempotent. */
  finish(streamed?: boolean): PlayPut | null {
    const t = this.track;
    if (!t) return null;
    this.pause();
    const listened = Math.min(MAX_LISTENED_MS, Math.round(this.listened));
    const entry: PlayPut | null =
      listened >= playThresholdMs(t.durationMs)
        ? {
            clientId: this.newId(),
            trackId: t.id,
            contextType: this.ctx.contextType,
            contextId: this.ctx.contextId,
            startedAt: this.startedAt,
            listenedMs: listened,
            deviceId: this.deviceId(),
            ...(streamed === undefined ? {} : { streamed }),
          }
        : null;
    this.track = null;
    this.listened = 0;
    this.since = null;
    return entry;
  }
}
