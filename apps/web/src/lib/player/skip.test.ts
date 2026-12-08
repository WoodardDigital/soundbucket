import type { EpisodeSegment, EpisodeSegmentsResponse } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { END_SNAP_MS, SkipTracker, segmentsApply, skipTarget } from "./skip";

const seg = (over: Partial<EpisodeSegment> = {}): EpisodeSegment => ({
  id: "s1",
  startMs: 100_000,
  endMs: 130_000,
  category: "sponsor",
  source: "sponsorblock",
  confidence: 0.9,
  action: "auto",
  ...over,
});
const resp = (
  segments: EpisodeSegment[],
  over: Partial<EpisodeSegmentsResponse> = {},
): EpisodeSegmentsResponse => ({ fileId: "f1", durationMs: 3_600_000, segments, ...over });

function tracker(segments: EpisodeSegment[], over: Partial<EpisodeSegmentsResponse> = {}) {
  const t = new SkipTracker();
  t.set(resp(segments, over));
  return t;
}

describe("SkipTracker auto skip", () => {
  it("skips to the end when the position enters an auto segment, with a 0.3 s look-ahead", () => {
    const t = tracker([seg()]);
    expect(t.tick(99_000)).toBeNull();
    expect(t.tick(99_600)).toBeNull();
    expect(t.tick(99_750)?.toMs).toBe(130_000);
    expect(t.tick(110_000)?.segment.id).toBe("s1");
    expect(t.tick(130_000)).toBeNull(); // the end is exclusive
  });

  it("never auto-skips a button segment", () => {
    const t = tracker([seg({ action: "button" })]);
    expect(t.tick(110_000)).toBeNull();
    expect(t.active(110_000)?.id).toBe("s1");
    expect(t.active(130_000)).toBeNull();
  });

  it("a segment ending within a second of the end seeks to the end of the file", () => {
    const s = seg({ startMs: 3_500_000, endMs: 3_600_000 - END_SNAP_MS + 1 });
    expect(skipTarget(s, 3_600_000)).toBe(3_600_000);
    expect(skipTarget(seg({ endMs: 3_000_000 }), 3_600_000)).toBe(3_000_000);
    expect(skipTarget(s, null)).toBe(s.endMs);
    expect(tracker([s]).tick(3_550_000)?.toMs).toBe(3_600_000);
  });

  it("does not skip a segment the member sought into until the position leaves it", () => {
    const t = tracker([seg()]);
    t.userSeeked(110_000);
    expect(t.tick(110_100)).toBeNull();
    expect(t.tick(125_000)).toBeNull();
    expect(t.active(125_000)?.id).toBe("s1"); // the button still shows
    expect(t.tick(140_000)).toBeNull(); // left it: the hold is released
    t.userSeeked(50_000);
    expect(t.tick(99_800)?.toMs).toBe(130_000); // normal playback into it skips again
  });

  it("ignores the seeked event of its own skip", () => {
    const t = tracker([seg(), seg({ id: "s2", startMs: 130_000, endMs: 150_000 })]);
    expect(t.tick(99_800)?.toMs).toBe(130_000);
    t.userSeeked(130_000); // our own seek lands on the start of the next segment
    expect(t.tick(130_050)?.segment.id).toBe("s2");
  });

  it("Undo makes the segment user-allowed for the session", () => {
    const t = tracker([seg()]);
    t.allow("s1");
    expect(t.tick(99_800)).toBeNull();
    expect(t.tick(110_000)).toBeNull();
    // and survives a refetch of the same segment
    t.set(resp([seg()]));
    expect(t.tick(110_000)).toBeNull();
  });

  it("applies nothing when the response has no file", () => {
    const t = tracker([seg()], { fileId: null });
    expect(t.segments).toEqual([]);
    expect(t.tick(110_000)).toBeNull();
  });

  it("drops a flagged segment", () => {
    const t = tracker([seg()]);
    t.remove("s1");
    expect(t.tick(110_000)).toBeNull();
    expect(t.active(110_000)).toBeNull();
  });

  it("clear forgets the segments and the per-segment memory", () => {
    const t = tracker([seg()]);
    t.allow("s1");
    t.clear();
    t.set(resp([seg()]));
    expect(t.tick(110_000)?.toMs).toBe(130_000);
  });

  it("keeps segments ordered by start", () => {
    const t = tracker([seg({ id: "b", startMs: 500_000, endMs: 510_000 }), seg({ id: "a" })]);
    expect(t.segments.map((s) => s.id)).toEqual(["a", "b"]);
  });
});

describe("segmentsApply", () => {
  it("needs equal ids only when both are known", () => {
    expect(segmentsApply("f1", "f1")).toBe(true);
    expect(segmentsApply("f1", "f2")).toBe(false);
    expect(segmentsApply(null, "f2")).toBe(true);
    expect(segmentsApply(undefined, "f2")).toBe(true);
    expect(segmentsApply("f1", null)).toBe(true);
  });
});
