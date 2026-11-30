import { describe, expect, it } from "vitest";
import { MAX_LISTENED_MS, PLAY_MIN_MS, PlayTracker, playThresholdMs } from "./play-tracker";

function make() {
  let now = 1_000_000;
  let n = 0;
  const t = new PlayTracker(
    () => now,
    () => `play-${++n}`,
    () => "dev",
  );
  return {
    t,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const ctx = { contextType: "album" as const, contextId: "alb1" };

describe("playThresholdMs", () => {
  it("is min(30 s, half the track)", () => {
    expect(playThresholdMs(300_000)).toBe(PLAY_MIN_MS);
    expect(playThresholdMs(40_000)).toBe(20_000);
    expect(playThresholdMs(10_000)).toBe(5_000);
  });
});

describe("PlayTracker", () => {
  it("a track heard for 10 s is never recorded", () => {
    const { t, advance } = make();
    t.begin({ id: "a", durationMs: 200_000 }, ctx);
    t.resume();
    advance(10_000);
    expect(t.finish()).toBeNull();
  });

  it("writes one entry once the threshold is passed, then nothing more (idempotent)", () => {
    const { t, advance } = make();
    t.begin({ id: "a", durationMs: 200_000 }, ctx);
    t.resume();
    advance(31_000);
    const e = t.finish();
    expect(e).toMatchObject({
      clientId: "play-1",
      trackId: "a",
      contextType: "album",
      contextId: "alb1",
      listenedMs: 31_000,
      deviceId: "dev",
    });
    expect(e?.startedAt).toBe(1_000_000);
    expect(t.finish()).toBeNull();
  });

  it("accumulates across pause and resume and ignores paused time", () => {
    const { t, advance } = make();
    t.begin({ id: "a", durationMs: 200_000 }, ctx);
    t.resume();
    advance(20_000);
    t.pause();
    advance(500_000);
    t.resume();
    advance(15_000);
    expect(t.listenedMs).toBe(35_000);
    expect(t.finish()?.listenedMs).toBe(35_000);
  });

  it("a short track counts at half its length", () => {
    const { t, advance } = make();
    t.begin({ id: "s", durationMs: 20_000 }, { contextType: null, contextId: null });
    t.resume();
    advance(10_000);
    expect(t.finish()).toMatchObject({ trackId: "s", contextType: null, contextId: null });
  });

  it("carries the liked and radio context types into the entry", () => {
    for (const c of [
      { contextType: "liked" as const, contextId: "liked" },
      { contextType: "radio" as const, contextId: "radio" },
      { contextType: "radio" as const, contextId: "session-xyz" },
    ]) {
      const { t, advance } = make();
      t.begin({ id: "a", durationMs: 200_000 }, c);
      t.resume();
      advance(31_000);
      expect(t.finish()).toMatchObject(c);
    }
  });

  it("clamps listened time to 6 h", () => {
    const { t, advance } = make();
    t.begin({ id: "a", durationMs: 200_000 }, ctx);
    t.resume();
    advance(MAX_LISTENED_MS + 5_000_000);
    expect(t.finish()?.listenedMs).toBe(MAX_LISTENED_MS);
  });

  it("begin discards an unfinished track", () => {
    const { t, advance } = make();
    t.begin({ id: "a", durationMs: 200_000 }, ctx);
    t.resume();
    advance(5_000);
    t.begin({ id: "b", durationMs: 200_000 }, ctx);
    t.resume();
    advance(40_000);
    expect(t.finish()?.trackId).toBe("b");
  });
});
