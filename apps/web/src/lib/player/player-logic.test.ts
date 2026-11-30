import { describe, expect, it, vi } from "vitest";
import {
  nextSleepMode,
  nextSpeed,
  SLEEP_OFF,
  sleepLabel,
  sleepStart,
  sleepTick,
  streamNeedsRefresh,
  streamRetryDelay,
} from "./controls";
import { installMediaHandlers, setMetadata, setPositionState } from "./media-session";
import {
  bookPosition,
  chapterIndexAt,
  isFinishedAt,
  mapPosition,
  nextChapterStart,
  previousChapterStart,
  scopeAt,
} from "./position";

const files = [
  { idx: 0, offsetMs: 0, durationMs: 60_000 },
  { idx: 1, offsetMs: 60_000, durationMs: 60_000 },
  { idx: 2, offsetMs: 120_000, durationMs: 30_000 },
];
const chapters = [
  { idx: 0, startMs: 0, endMs: 50_000, title: "One" },
  { idx: 1, startMs: 50_000, endMs: 100_000, title: "Two" },
  { idx: 2, startMs: 100_000, endMs: 150_000, title: "Three" },
];

describe("position mapping", () => {
  it("maps book position to file and offset and back", () => {
    expect(mapPosition(files, 0)).toEqual({ fileIdx: 0, offsetMs: 0 });
    expect(mapPosition(files, 59_999)).toEqual({ fileIdx: 0, offsetMs: 59_999 });
    expect(mapPosition(files, 60_000)).toEqual({ fileIdx: 1, offsetMs: 0 });
    expect(mapPosition(files, 130_000)).toEqual({ fileIdx: 2, offsetMs: 10_000 });
    expect(mapPosition(files, 999_999)).toEqual({ fileIdx: 2, offsetMs: 30_000 });
    expect(bookPosition(files, 1, 12.5)).toBe(72_500);
    expect(bookPosition(files, 1, Number.NaN)).toBe(60_000);
  });
  it("chapter lookup and scope", () => {
    expect(chapterIndexAt(chapters, 0)).toBe(0);
    expect(chapterIndexAt(chapters, 50_000)).toBe(1);
    expect(chapterIndexAt([], 5)).toBe(-1);
    const s = scopeAt(chapters, 70_000, 150_000);
    expect(s).toMatchObject({ positionMs: 20_000, durationMs: 50_000, title: "Two", number: 2 });
    expect(scopeAt([], 5000, 90_000)).toMatchObject({
      number: null,
      durationMs: 90_000,
      positionMs: 5000,
    });
  });
  it("previous chapter restarts the current one after 3 s, else goes back", () => {
    expect(previousChapterStart(chapters, 56_000)).toBe(50_000);
    expect(previousChapterStart(chapters, 51_000)).toBe(0);
    expect(previousChapterStart(chapters, 1000)).toBe(0);
    expect(nextChapterStart(chapters, 10_000)).toBe(50_000);
    expect(nextChapterStart(chapters, 120_000)).toBeNull();
  });
  it("finish detection: within 30 s of the end or the last file ended", () => {
    expect(isFinishedAt(70_000, 100_000)).toBe(true);
    expect(isFinishedAt(69_999, 100_000)).toBe(false);
    expect(isFinishedAt(0, 100_000, true)).toBe(true);
  });
});

describe("speed and sleep timer", () => {
  it("speed cycles 1, 1.2, 1.5, 2 and wraps", () => {
    expect([1, 1.2, 1.5, 2].map(nextSpeed)).toEqual([1.2, 1.5, 2, 1]);
  });
  it("sleep modes cycle off, 15, 30, chapter", () => {
    expect(nextSleepMode("off")).toBe("15");
    expect(nextSleepMode("15")).toBe("30");
    expect(nextSleepMode("30")).toBe("chapter");
    expect(nextSleepMode("chapter")).toBe("off");
  });
  it("timed sleep only counts while playing and fires at zero", () => {
    let s = sleepStart("15", null);
    s = sleepTick(s, 60_000, false, 0).state;
    expect(s.remainingMs).toBe(15 * 60_000);
    s = sleepTick(s, 60_000, true, 0).state;
    expect(s.remainingMs).toBe(14 * 60_000);
    expect(sleepLabel(s)).toBe("Sleep in 14 min");
    const r = sleepTick(s, 14 * 60_000, true, 0);
    expect(r.fire).toBe(true);
    expect(r.state).toEqual(SLEEP_OFF);
  });
  it("end of chapter uses the current chapter end, and falls back to 30 min without chapters", () => {
    const s = sleepStart("chapter", 50_000);
    expect(sleepLabel(s)).toBe("End of chapter");
    expect(sleepTick(s, 1000, true, 40_000).fire).toBe(false);
    expect(sleepTick(s, 1000, true, 49_900).fire).toBe(true);
    expect(sleepStart("chapter", null).remainingMs).toBe(30 * 60_000);
  });
});

describe("stream refresh", () => {
  it("refreshes when expiry is within 5 minutes (injected clock)", () => {
    const now = 1_000_000;
    expect(streamNeedsRefresh(now + 4 * 60_000, now)).toBe(true);
    expect(streamNeedsRefresh(now + 6 * 60_000, now)).toBe(false);
    expect(streamNeedsRefresh(now - 1, now)).toBe(true);
  });
  it("retry backoff 1, 2, 4 s", () => {
    expect([1, 2, 3].map(streamRetryDelay)).toEqual([1000, 2000, 4000]);
  });
});

describe("media session", () => {
  function stubNav() {
    const handlers: Record<string, (d: { seekTime?: number }) => void> = {};
    const mediaSession = {
      metadata: null as unknown,
      playbackState: "none",
      setActionHandler: vi.fn((a: string, h: (d: { seekTime?: number }) => void) => {
        if (a === "nexttrack") throw new Error("unsupported");
        handlers[a] = h;
      }),
      setPositionState: vi.fn(),
    };
    return { nav: { mediaSession }, handlers, mediaSession };
  }

  it("installs handlers, tolerating unsupported actions", () => {
    const { nav, handlers } = stubNav();
    const h = {
      play: vi.fn(),
      pause: vi.fn(),
      seekBackward: vi.fn(),
      seekForward: vi.fn(),
      seekTo: vi.fn(),
      previous: vi.fn(),
      next: vi.fn(),
    };
    installMediaHandlers(h, nav);
    handlers.play?.({});
    handlers.seekbackward?.({});
    handlers.seekto?.({ seekTime: 12 });
    handlers.seekto?.({});
    expect(h.play).toHaveBeenCalled();
    expect(h.seekBackward).toHaveBeenCalled();
    expect(h.seekTo).toHaveBeenCalledTimes(1);
    expect(h.seekTo).toHaveBeenCalledWith(12);
    expect(Object.keys(handlers)).toContain("previoustrack");
  });

  it("sets metadata with artwork only when a cover exists", () => {
    class MM {
      constructor(public init: unknown) {}
    }
    vi.stubGlobal("MediaMetadata", MM);
    const { nav, mediaSession } = stubNav();
    setMetadata({ title: "Ch 2", artist: "Jane", album: "P&P", artworkUrl: "/c" }, nav);
    expect((mediaSession.metadata as MM).init).toMatchObject({
      title: "Ch 2",
      artwork: [{ src: "/c", sizes: "720x720" }],
    });
    setMetadata({ title: "x", artist: "y", album: "z", artworkUrl: null }, nav);
    expect((mediaSession.metadata as MM).init).toMatchObject({ artwork: [] });
    vi.unstubAllGlobals();
  });

  it("guards NaN and Infinity in position state", () => {
    const { nav, mediaSession } = stubNav();
    expect(setPositionState(Number.POSITIVE_INFINITY, 1, 1, nav)).toBe(false);
    expect(setPositionState(100, Number.NaN, 1, nav)).toBe(false);
    expect(setPositionState(0, 0, 1, nav)).toBe(false);
    expect(mediaSession.setPositionState).not.toHaveBeenCalled();
    expect(setPositionState(100, 150, 1.5, nav)).toBe(true);
    expect(mediaSession.setPositionState).toHaveBeenCalledWith({
      duration: 100,
      position: 100,
      playbackRate: 1.5,
    });
    expect(setPositionState(100, 1, 1, {})).toBe(false);
  });
});
