/** Media Session API wiring (lock-screen controls). Takes the `navigator` so tests can stub it. */

export interface MediaHandlers {
  play(): void;
  pause(): void;
  /** Omit both seek handlers (music) and they are cleared so Android shows previous/next. */
  seekBackward?(): void;
  seekForward?(): void;
  seekTo(seconds: number): void;
  /** Omit both (podcast episodes) and they are cleared: the lock screen shows seek buttons only. */
  previous?(): void;
  next?(): void;
}

type MS = {
  metadata: unknown;
  playbackState: "none" | "paused" | "playing";
  setActionHandler(action: string, handler: ((d: { seekTime?: number }) => void) | null): void;
  setPositionState?(state?: { duration: number; position: number; playbackRate: number }): void;
};

function getSession(nav: unknown): MS | null {
  const ms = (nav as { mediaSession?: MS } | undefined)?.mediaSession;
  return ms ?? null;
}

export function installMediaHandlers(h: MediaHandlers, nav: unknown = globalThis.navigator): void {
  const ms = getSession(nav);
  if (!ms) return;
  const set = (a: string, fn: (d: { seekTime?: number }) => void) => {
    try {
      ms.setActionHandler(a, fn);
    } catch {
      // action not supported by this browser
    }
  };
  set("play", () => h.play());
  set("pause", () => h.pause());
  const clear = (a: string) => {
    try {
      ms.setActionHandler(a, null);
    } catch {
      // action not supported by this browser
    }
  };
  const back = h.seekBackward;
  const fwd = h.seekForward;
  if (back) set("seekbackward", () => back.call(h));
  else clear("seekbackward");
  if (fwd) set("seekforward", () => fwd.call(h));
  else clear("seekforward");
  set("seekto", (d) => {
    if (typeof d.seekTime === "number" && Number.isFinite(d.seekTime)) h.seekTo(d.seekTime);
  });
  const prev = h.previous;
  const next = h.next;
  if (prev) set("previoustrack", () => prev.call(h));
  else clear("previoustrack");
  if (next) set("nexttrack", () => next.call(h));
  else clear("nexttrack");
}

export interface MetaInput {
  title: string;
  artist: string;
  album: string;
  /** Cover `full` URL; omit artwork when unavailable. */
  artworkUrl: string | null;
}

export function setMetadata(m: MetaInput, nav: unknown = globalThis.navigator): void {
  const ms = getSession(nav);
  if (!ms) return;
  const Ctor = (globalThis as { MediaMetadata?: new (init: unknown) => unknown }).MediaMetadata;
  if (!Ctor) return;
  try {
    ms.metadata = new Ctor({
      title: m.title,
      artist: m.artist,
      album: m.album,
      artwork: m.artworkUrl ? [{ src: m.artworkUrl, sizes: "720x720", type: "image/jpeg" }] : [],
    });
  } catch {
    // ignore
  }
}

export function setPlaybackState(
  state: "none" | "paused" | "playing",
  nav: unknown = globalThis.navigator,
): void {
  const ms = getSession(nav);
  if (ms) ms.playbackState = state;
}

/** Chapter (or book) duration and position in seconds; guards NaN/Infinity so the call never throws. */
export function setPositionState(
  durationSec: number,
  positionSec: number,
  rate: number,
  nav: unknown = globalThis.navigator,
): boolean {
  const ms = getSession(nav);
  if (!ms?.setPositionState) return false;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return false;
  if (!Number.isFinite(positionSec) || !Number.isFinite(rate) || rate <= 0) return false;
  const position = Math.min(Math.max(0, positionSec), durationSec);
  try {
    ms.setPositionState({ duration: durationSec, position, playbackRate: rate });
    return true;
  } catch {
    return false;
  }
}

export function clearMediaSession(nav: unknown = globalThis.navigator): void {
  const ms = getSession(nav);
  if (!ms) return;
  try {
    ms.metadata = null;
    ms.playbackState = "none";
  } catch {
    // ignore
  }
}
