/** What the player engines tell the server when playback has finally failed (see `client-errors.ts`). */
import { describeError, reportClientError } from "../client-errors";

export interface PlaybackFailure {
  /** The text the user sees. */
  userMessage: string;
  target: "book" | "episode" | "track";
  source?: "stream" | "download";
  /** The audio element's `error`, when it has one. */
  media?: { code: number; message?: string } | null;
  /** The exception behind it, when there is one. */
  cause?: unknown;
}

/** Call once, where the final user-facing error is set: not on every retry. */
export function reportPlaybackFailure(f: PlaybackFailure): void {
  const parts = [`Playback failed: ${f.userMessage}`];
  if (f.cause !== undefined) parts.push(`[${describeError(f.cause).message}]`);
  if (f.media?.message) parts.push(`(${f.media.message})`);
  reportClientError("playback", parts.join(" "), {
    target: f.target,
    source: f.source ?? null,
    code: f.media?.code ?? null,
  });
}
