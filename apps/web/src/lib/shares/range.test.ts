import { describe, expect, it } from "vitest";
import {
  capSentence,
  clampToFile,
  defaultRange,
  FALLBACK_LIMITS,
  hasOverview,
  keyDeltaMs,
  layout,
  maxClipMs,
  moveWindow,
  msAtFraction,
  NUDGES_MS,
  nudgeEnd,
  nudgeStart,
  type Range,
  rangeProblem,
  seconds,
  setEnd,
  setStart,
  startAtPosition,
  WINDOW_MS,
  windowStartAtFraction,
} from "./range";

const MIN = 5000;
const SONG = 3 * 60_000 + 20_000; // 3:20
const PODCAST = 45 * 60_000;
const BOOK = 11 * 3_600_000;

const make = (kind: "track" | "episode" | "book" | "sermon", durationMs: number, pos?: number) => {
  const r = defaultRange({ kind, durationMs, positionMs: pos });
  if (!r) throw new Error("not shareable");
  return r;
};
const len = (r: Range) => r.endMs - r.startMs;

describe("defaults", () => {
  it("a song: 30 s from 0", () => {
    const r = make("track", SONG);
    expect([r.startMs, r.endMs]).toEqual([0, 30_000]);
    expect(r.minMs).toBe(MIN);
    expect(r.maxMs).toBe(60_000);
    expect(hasOverview(r)).toBe(false);
    expect(r.windowStartMs).toBe(0);
    expect(r.windowMs).toBe(SONG);
  });

  it("spoken items: 60 s", () => {
    for (const kind of ["episode", "book", "sermon"] as const) {
      const r = make(kind, 8 * 60_000);
      expect(len(r), kind).toBe(60_000);
      expect(r.maxMs, kind).toBe(300_000);
    }
  });

  it("starts at the player position when given", () => {
    const r = make("track", SONG, 90_500);
    expect([r.startMs, r.endMs]).toEqual([90_500, 120_500]);
  });

  it("near the end the start moves back so the clip keeps its length", () => {
    const r = make("track", SONG, SONG - 3000);
    expect(r.endMs).toBe(SONG);
    expect(len(r)).toBe(30_000);
  });

  it("a short song gets a shorter default but never under 5 s", () => {
    const r = make("track", 12_000);
    expect([r.startMs, r.endMs]).toEqual([0, 12_000]);
    expect(make("track", 5000).endMs).toBe(5000);
  });

  it("an item shorter than 5 s cannot be shared", () => {
    expect(defaultRange({ kind: "track", durationMs: 4999 })).toBeNull();
    expect(defaultRange({ kind: "track", durationMs: 0 })).toBeNull();
    expect(defaultRange({ kind: "track", durationMs: Number.NaN })).toBeNull();
  });

  it("uses the server's limits when they are given", () => {
    const limits = { minMs: 5000, maxMusicMs: 20_000, maxSpokenMs: 40_000 };
    const song = defaultRange({ kind: "track", durationMs: SONG, limits });
    expect(len(song as Range)).toBe(20_000);
    const talk = defaultRange({ kind: "episode", durationMs: PODCAST, limits });
    expect(len(talk as Range)).toBe(40_000);
  });

  it("a long item: the span starts at 0 while the selection is inside it", () => {
    const r = make("book", BOOK, 120_000);
    expect(r.windowStartMs).toBe(0);
    expect(make("book", BOOK).windowStartMs).toBe(0);
  });

  it("a long item: the span is 10 minutes and is centred on a selection outside the first 10", () => {
    const r = make("book", BOOK, 3_600_000);
    expect(hasOverview(r)).toBe(true);
    expect(r.windowMs).toBe(WINDOW_MS);
    expect(r.windowStartMs).toBe(3_630_000 - 300_000);
    expect(r.startMs).toBe(3_600_000);
    expect(r.endMs).toBe(3_660_000);
  });

  it("a long item near the end keeps the span inside the item", () => {
    const r = make("book", BOOK, BOOK - 1000);
    expect(r.windowStartMs + r.windowMs).toBe(BOOK);
    expect(r.endMs).toBe(BOOK);
    expect(len(r)).toBe(60_000);
  });

  it("the cap never exceeds the item, and a cap above 10 minutes widens the span to hold it", () => {
    expect(maxClipMs("episode", 3000, FALLBACK_LIMITS)).toBe(3000);
    const two = { ...FALLBACK_LIMITS, maxMusicMs: 600_000, maxSpokenMs: 7_200_000 };
    expect(maxClipMs("episode", PODCAST, two)).toBe(PODCAST);
    // a 45-minute episode under a two-hour cap: one slider over all of it, the whole thing selectable
    const ep = defaultRange({ kind: "episode", durationMs: PODCAST, limits: two }) as Range;
    expect(ep.windowMs).toBe(PODCAST);
    expect(hasOverview(ep)).toBe(false);
    const all = setEnd(setStart(ep, 0), PODCAST);
    expect([all.startMs, all.endMs]).toEqual([0, PODCAST]);
    expect(rangeProblem(all, "episode", two)).toBeNull();
    // an 11-hour audiobook: a two-hour span with an overview, and a two-hour clip fits
    const book = defaultRange({ kind: "book", durationMs: BOOK, limits: two }) as Range;
    expect(book.windowMs).toBe(7_200_000);
    expect(hasOverview(book)).toBe(true);
    const max = setEnd(book, 7_200_000);
    expect(max.endMs - max.startMs).toBe(7_200_000);
    const moved = moveWindow(max, 3_600_000);
    expect([moved.startMs, moved.endMs]).toEqual([3_600_000, 10_800_000]);
    // a whole ten-minute song
    const song = defaultRange({ kind: "track", durationMs: 600_000, limits: two }) as Range;
    expect(setEnd(song, 600_000).endMs - setEnd(song, 600_000).startMs).toBe(600_000);
  });
});

describe("handles push each other", () => {
  it("the start handle cannot get closer than 5 s: it pushes the end right", () => {
    const r = setStart(make("track", SONG), 28_000);
    expect(r.startMs).toBe(28_000);
    expect(r.endMs).toBe(33_000);
  });

  it("the start handle dragged far left drags the end along at the maximum", () => {
    const r0 = make("track", SONG, 120_000); // 120 to 150
    const r = setStart(r0, 20_000);
    expect(r.startMs).toBe(20_000);
    expect(r.endMs).toBe(80_000); // 60 s
  });

  it("the end handle cannot get closer than 5 s: it pushes the start left", () => {
    const r = setEnd(make("track", SONG, 60_000), 62_000);
    expect(r.endMs).toBe(62_000);
    expect(r.startMs).toBe(57_000);
    const r2 = setEnd(make("track", SONG, 60_000), 60_000 + 2000);
    expect(len(r2)).toBe(MIN);
  });

  it("the end handle dragged far right pulls the start along at the maximum", () => {
    const r = setEnd(make("track", SONG, 10_000), 150_000);
    expect(r.endMs).toBe(150_000);
    expect(r.startMs).toBe(90_000);
  });

  it("handles stop at the ends of the item", () => {
    const r = make("track", SONG);
    expect(setStart(r, -5000).startMs).toBe(0);
    expect(setStart(r, SONG * 2).endMs).toBe(SONG);
    expect(setStart(r, SONG * 2).startMs).toBe(SONG - MIN);
    expect(setEnd(r, SONG * 2).endMs).toBe(SONG);
    expect(setEnd(r, -1).startMs).toBe(0);
    expect(setEnd(r, -1).endMs).toBe(MIN);
  });

  it("always whole milliseconds", () => {
    const r = setStart(make("track", SONG), 10_000.7);
    expect(Number.isInteger(r.startMs)).toBe(true);
    expect(Number.isInteger(setEnd(r, 40_000.2).endMs)).toBe(true);
    expect(setStart(r, Number.NaN).startMs).toBe(0);
  });

  it("holds the rules over a sweep of positions", () => {
    const base = make("episode", PODCAST, 600_000);
    for (let ms = -20_000; ms <= PODCAST + 20_000; ms += 37_300) {
      for (const r of [setStart(base, ms), setEnd(base, ms)]) {
        expect(len(r)).toBeGreaterThanOrEqual(MIN);
        expect(len(r)).toBeLessThanOrEqual(r.maxMs);
        expect(r.startMs).toBeGreaterThanOrEqual(r.windowStartMs);
        expect(r.endMs).toBeLessThanOrEqual(r.windowStartMs + r.windowMs);
        expect(r.endMs).toBeLessThanOrEqual(r.durationMs);
      }
    }
  });
});

describe("nudges", () => {
  it("the four steps are -5 s, -1 s, +1 s, +5 s", () => {
    expect([...NUDGES_MS]).toEqual([-5000, -1000, 1000, 5000]);
  });

  it("move one handle by the step", () => {
    const r = make("track", SONG, 60_000); // 60 to 90
    expect(nudgeStart(r, 5000).startMs).toBe(65_000);
    expect(nudgeStart(r, -1000).startMs).toBe(59_000);
    expect(nudgeEnd(r, 1000).endMs).toBe(91_000);
    expect(nudgeEnd(r, -5000).endMs).toBe(85_000);
  });

  it("a nudge that would break the minimum pushes the other handle", () => {
    const r = setEnd(make("track", SONG, 60_000), 66_000); // 60 to 66
    const n = nudgeEnd(r, -5000);
    expect(len(n)).toBe(MIN);
    expect(n.startMs).toBe(n.endMs - MIN);
    const m = nudgeStart(r, 5000);
    expect(m.startMs).toBe(65_000);
    expect(m.endMs).toBe(70_000);
  });

  it("a nudge that would pass the maximum drags the other handle", () => {
    const r = setEnd(make("track", SONG, 60_000), 120_000); // 60 s exactly
    const n = nudgeEnd(r, 5000);
    expect(len(n)).toBe(60_000);
    expect(n.startMs).toBe(65_000);
    expect(n.endMs).toBe(125_000);
  });

  it("does nothing past the item edge", () => {
    const r = make("track", SONG);
    expect(nudgeStart(r, -5000)).toEqual(r);
    const e = setEnd(setStart(r, SONG - 30_000), SONG);
    expect(nudgeEnd(e, 5000)).toEqual(e);
  });
});

describe("keyboard", () => {
  it("arrows are 1 s, page keys 10 s", () => {
    expect(keyDeltaMs("ArrowRight")).toBe(1000);
    expect(keyDeltaMs("ArrowUp")).toBe(1000);
    expect(keyDeltaMs("ArrowLeft")).toBe(-1000);
    expect(keyDeltaMs("ArrowDown")).toBe(-1000);
    expect(keyDeltaMs("PageUp")).toBe(10_000);
    expect(keyDeltaMs("PageDown")).toBe(-10_000);
    expect(keyDeltaMs("a")).toBeNull();
    expect(keyDeltaMs("Tab")).toBeNull();
  });
});

describe("the 10-minute window", () => {
  const long = () => make("episode", PODCAST, 0);

  it("a 45-minute item gets a 10-minute span and an overview", () => {
    const r = long();
    expect(hasOverview(r)).toBe(true);
    expect(r.windowMs).toBe(WINDOW_MS);
  });

  it("handles stay inside the span", () => {
    const r = long();
    expect(setEnd(r, 20 * 60_000).endMs).toBe(WINDOW_MS);
    const moved = moveWindow(r, 20 * 60_000);
    expect(setStart(moved, 0).startMs).toBe(20 * 60_000);
  });

  it("moving the span moves the selection with it", () => {
    const r = setEnd(setStart(long(), 120_000), 200_000);
    const m = moveWindow(r, 600_000);
    expect(m.windowStartMs).toBe(600_000);
    expect(m.startMs).toBe(720_000);
    expect(m.endMs).toBe(800_000);
    expect(len(m)).toBe(len(r));
  });

  it("the span cannot leave the item", () => {
    const r = long();
    expect(moveWindow(r, -50_000).windowStartMs).toBe(0);
    const end = moveWindow(r, PODCAST * 2);
    expect(end.windowStartMs).toBe(PODCAST - WINDOW_MS);
    expect(end.endMs).toBeLessThanOrEqual(PODCAST);
  });

  it("a pointer on the overview centres the span on it", () => {
    const r = long();
    expect(windowStartAtFraction(r, 0.5)).toBe(PODCAST / 2 - WINDOW_MS / 2);
    const moved = moveWindow(r, windowStartAtFraction(r, 0.5));
    expect(moved.windowStartMs).toBe(PODCAST / 2 - WINDOW_MS / 2);
  });

  it("a pointer on the slider maps to whole seconds inside the span", () => {
    const r = moveWindow(long(), 600_000);
    expect(msAtFraction(r, 0)).toBe(600_000);
    expect(msAtFraction(r, 1)).toBe(1_200_000);
    expect(msAtFraction(r, 0.5)).toBe(900_000);
    expect(msAtFraction(r, -3)).toBe(600_000);
    expect(msAtFraction(r, 4)).toBe(1_200_000);
    expect(msAtFraction(r, 0.12345) % 1000).toBe(0);
  });

  it("a long item can still be shared from its very end", () => {
    const r = long();
    const m = moveWindow(r, PODCAST);
    const e = setEnd(m, PODCAST);
    expect(e.endMs).toBe(PODCAST);
    expect(len(e)).toBeGreaterThanOrEqual(MIN);
  });
});

describe("start at current position", () => {
  it("keeps the length and moves the span when needed", () => {
    const r = setEnd(setStart(make("episode", PODCAST), 30_000), 100_000); // 70 s
    const s = startAtPosition(r, 30 * 60_000);
    expect(s.startMs).toBe(30 * 60_000);
    expect(len(s)).toBe(70_000);
    expect(s.windowStartMs).toBeLessThanOrEqual(s.startMs);
    expect(s.windowStartMs + s.windowMs).toBeGreaterThanOrEqual(s.endMs);
  });

  it("keeps the span where it is while the new selection fits in it", () => {
    const r = moveWindow(make("episode", PODCAST), 600_000);
    const s = startAtPosition(r, 700_000);
    expect(s.windowStartMs).toBe(600_000);
  });

  it("near the end of the item the start moves back", () => {
    const r = make("track", SONG);
    const s = startAtPosition(r, SONG - 1000);
    expect(s.endMs).toBe(SONG);
    expect(len(s)).toBe(len(r));
  });
});

describe("layout", () => {
  it("fractions for drawing", () => {
    const r = moveWindow(make("episode", PODCAST, 0), 600_000);
    const l = layout(r);
    expect(l.winLeft).toBeCloseTo(600_000 / PODCAST);
    expect(l.winWidth).toBeCloseTo(WINDOW_MS / PODCAST);
    expect(l.selLeft).toBeCloseTo(0);
    expect(l.selWidth).toBeCloseTo(60_000 / WINDOW_MS);
    expect(l.overSelWidth).toBeCloseTo(60_000 / PODCAST);
  });
});

describe("rangeProblem", () => {
  it("accepts a legal range and names the rules otherwise", () => {
    const r = make("track", SONG);
    expect(rangeProblem(r, "track", FALLBACK_LIMITS)).toBeNull();
    expect(rangeProblem({ ...r, endMs: 40_000 + 40_000 }, "track", FALLBACK_LIMITS)).toBe(
      "Clips of songs can be up to 60 seconds.",
    );
    expect(rangeProblem({ ...r, endMs: 2000 }, "track", FALLBACK_LIMITS)).toMatch(
      /at least 5 seconds/,
    );
    expect(rangeProblem({ ...r, endMs: SONG + 1000 }, "track", FALLBACK_LIMITS)).not.toBeNull();
    expect(rangeProblem({ ...r, startMs: 0.5 }, "track", FALLBACK_LIMITS)).toBe(
      "Pick whole seconds.",
    );
  });
});

describe("words", () => {
  it("lengths", () => {
    expect(seconds(5000)).toBe("5 seconds");
    expect(seconds(1000)).toBe("1 second");
    expect(seconds(60_000)).toBe("1 minute");
    expect(seconds(90_000)).toBe("1 minute 30 seconds");
    expect(seconds(300_000)).toBe("5 minutes");
  });

  it("the cap sentence", () => {
    expect(capSentence("track", 60_000)).toBe("Clips of songs can be up to 60 seconds.");
    expect(capSentence("episode", 300_000)).toBe("Clips of episodes can be up to 5 minutes.");
    expect(capSentence("book", 300_000)).toBe("Clips of audiobooks can be up to 5 minutes.");
    expect(capSentence("sermon", 90_000)).toBe("Clips of sermons can be up to 90 seconds.");
  });
});

describe("one file of a book or sermon", () => {
  const files = [
    { offsetMs: 0, durationMs: 100_000 },
    { offsetMs: 100_000, durationMs: 100_000 },
  ];

  it("a range inside one file is unchanged", () => {
    expect(clampToFile(files, 10_000, 70_000)).toEqual({ endMs: 70_000, clamped: false });
  });

  it("a range that runs into the next file is cut at the end of its file", () => {
    expect(clampToFile(files, 80_000, 140_000)).toEqual({ endMs: 100_000, clamped: true });
    expect(clampToFile(files, 150_000, 210_000)).toEqual({ endMs: 200_000, clamped: true });
  });

  it("less than 5 s left in the file is refused", () => {
    expect(clampToFile(files, 97_000, 130_000)).toBeNull();
  });

  it("no files (a song or an episode) means no clamp", () => {
    expect(clampToFile([], 1000, 9000)).toEqual({ endMs: 9000, clamped: false });
  });

  it("an unknown last-file length is not a clamp", () => {
    expect(clampToFile([{ offsetMs: 0, durationMs: 0 }], 0, 30_000)).toEqual({
      endMs: 30_000,
      clamped: false,
    });
  });
});
