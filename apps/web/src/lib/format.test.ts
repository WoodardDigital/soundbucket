import { describe, expect, it } from "vitest";
import {
  coverColors,
  formatBytes,
  formatClock,
  formatDuration,
  formatLeft,
  formatPercent,
  formatSpoken,
  greeting,
  groupKey,
  initialOf,
  passwordStrength,
  timeAgo,
} from "./format";

describe("format", () => {
  it("durations and left", () => {
    expect(formatDuration(41_700_000)).toBe("11h 35m");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatLeft(22_320_000)).toBe("6h 12m left");
    expect(formatClock(462_000)).toBe("7:42");
    expect(formatClock(3_723_000)).toBe("1:02:03");
    expect(formatSpoken(462_000)).toBe("7 minutes 42 seconds");
    expect(formatPercent(62, 100)).toBe(62);
    expect(formatPercent(1, 0)).toBe(0);
  });
  it("bytes, time ago, greeting, initial", () => {
    expect(formatBytes(1_100_000_000)).toBe("1.1 GB");
    expect(formatBytes(340_000_000)).toBe("340 MB");
    expect(timeAgo(1000, 1000 + 5 * 60_000)).toBe("5 min ago");
    expect(greeting(new Date(2026, 0, 1, 9))).toBe("Good morning");
    expect(greeting(new Date(2026, 0, 1, 14))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 0, 1, 20))).toBe("Good evening");
    expect(initialOf("lee")).toBe("L");
  });
  it("TOTP key grouped by four", () => {
    expect(groupKey("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    expect(groupKey("JBSWY3DPEH")).toBe("JBSW Y3DP EH");
  });
  it("password meter is length-based advice", () => {
    expect(passwordStrength("").score).toBe(0);
    expect(passwordStrength("short").label).toBe("Too short");
    expect(passwordStrength("abcdefghijkl").score).toBe(2);
    expect(passwordStrength("correct horse battery staple").score).toBe(4);
  });
  it("placeholder colours are stable per title", () => {
    expect(coverColors("Dracula")).toEqual(coverColors("Dracula"));
  });
});
