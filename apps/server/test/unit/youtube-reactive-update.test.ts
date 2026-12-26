import { describe, expect, it } from "vitest";
import { shouldReactiveUpdate } from "../../src/youtube/index.js";

const base = {
  autoUpdate: true,
  operatorBinary: false,
  backend: "ytdlp_local",
  brokenStreak: 3,
  breakThreshold: 3,
  sinceLastMs: 7 * 3_600_000,
};

describe("reactive yt-dlp update", () => {
  it("runs only with auto-update on", () => {
    expect(shouldReactiveUpdate(base)).toBe(true);
    expect(shouldReactiveUpdate({ ...base, autoUpdate: false })).toBe(false);
  });

  it("never replaces an operator's binary, a remote backend, or runs too soon", () => {
    expect(shouldReactiveUpdate({ ...base, operatorBinary: true })).toBe(false);
    expect(shouldReactiveUpdate({ ...base, backend: "ytdlp_remote" })).toBe(false);
    expect(shouldReactiveUpdate({ ...base, brokenStreak: 2 })).toBe(false);
    expect(shouldReactiveUpdate({ ...base, sinceLastMs: 3_600_000 })).toBe(false);
  });
});
