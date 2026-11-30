/** Small pure state machines for the player: speed, sleep timer, stream refresh. */

export const SPEEDS = [1, 1.2, 1.5, 2] as const;
export const SKIP_BACK_MS = 15_000;
export const SKIP_FORWARD_MS = 30_000;

export function nextSpeed(cur: number): number {
  const i = SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.001);
  return SPEEDS[(i + 1) % SPEEDS.length] as number;
}

export function speedLabel(s: number): string {
  return `${s}×`;
}

export type SleepMode = "off" | "15" | "30" | "chapter";
const ORDER: SleepMode[] = ["off", "15", "30", "chapter"];

export function nextSleepMode(m: SleepMode): SleepMode {
  return ORDER[(ORDER.indexOf(m) + 1) % ORDER.length] as SleepMode;
}

export interface SleepState {
  mode: SleepMode;
  /** For timed modes: ms of playing time left. */
  remainingMs: number;
  /** For "chapter": book position (ms) where it fires. */
  untilBookMs: number | null;
}

export const SLEEP_OFF: SleepState = { mode: "off", remainingMs: 0, untilBookMs: null };

/**
 * Start a mode. "End of chapter" uses the chapter that is current now (`chapterEndMs`), and falls
 * back to 30 minutes when the book has no chapters.
 */
export function sleepStart(mode: SleepMode, chapterEndMs: number | null): SleepState {
  switch (mode) {
    case "off":
      return SLEEP_OFF;
    case "15":
      return { mode, remainingMs: 15 * 60_000, untilBookMs: null };
    case "30":
      return { mode, remainingMs: 30 * 60_000, untilBookMs: null };
    case "chapter":
      if (chapterEndMs === null)
        return { mode: "chapter", remainingMs: 30 * 60_000, untilBookMs: null };
      return { mode, remainingMs: 0, untilBookMs: chapterEndMs };
  }
}

/** Advance by `dtMs` of wall time. The timer only counts while playing. */
export function sleepTick(
  s: SleepState,
  dtMs: number,
  playing: boolean,
  bookPositionMs: number,
): { state: SleepState; fire: boolean } {
  if (s.mode === "off" || !playing) return { state: s, fire: false };
  if (s.untilBookMs !== null) {
    return bookPositionMs >= s.untilBookMs - 250
      ? { state: SLEEP_OFF, fire: true }
      : { state: s, fire: false };
  }
  const remainingMs = s.remainingMs - dtMs;
  if (remainingMs <= 0) return { state: SLEEP_OFF, fire: true };
  return { state: { ...s, remainingMs }, fire: false };
}

export function sleepLabel(s: SleepState): string {
  switch (s.mode) {
    case "off":
      return "Sleep timer off";
    case "chapter":
      return s.untilBookMs === null
        ? `Sleep in ${Math.ceil(s.remainingMs / 60_000)} min`
        : "End of chapter";
    default:
      return `Sleep in ${Math.max(1, Math.ceil(s.remainingMs / 60_000))} min`;
  }
}

export const STREAM_REFRESH_WINDOW_MS = 5 * 60_000;
export const MAX_STREAM_RETRIES = 3;

/** True when a presigned URL set should be re-fetched before a play or seek. */
export function streamNeedsRefresh(expiresAt: number, now: number): boolean {
  return expiresAt - now < STREAM_REFRESH_WINDOW_MS;
}

/** 1 s, 2 s, 4 s. `attempt` starts at 1. */
export function streamRetryDelay(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}
