import { describe, expect, it } from "vitest";
import { isoWeekKey, selectBackupsToKeep } from "../../src/backup/retention.js";

const d = (iso: string) => new Date(iso);
const keepIso = (dates: Date[], p: { recent: number; weekly: number; monthly: number }) =>
  [...selectBackupsToKeep(dates, p)].sort((a, b) => b - a).map((t) => new Date(t).toISOString());

describe("isoWeekKey", () => {
  it("handles year boundaries and week 53", () => {
    expect(isoWeekKey(d("2026-01-01T00:00:00Z"))).toBe("2026-W01"); // Thursday
    expect(isoWeekKey(d("2020-12-31T23:00:00Z"))).toBe("2020-W53");
    expect(isoWeekKey(d("2021-01-03T10:00:00Z"))).toBe("2020-W53"); // Sunday
    expect(isoWeekKey(d("2021-01-04T00:00:00Z"))).toBe("2021-W01");
    expect(isoWeekKey(d("2024-12-30T00:00:00Z"))).toBe("2025-W01");
  });
});

describe("selectBackupsToKeep", () => {
  const p = { recent: 3, weekly: 2, monthly: 2 };

  it("returns empty for no input", () => {
    expect(selectBackupsToKeep([], p).size).toBe(0);
  });

  it("keeps everything when fewer than the limits", () => {
    const dates = [d("2026-03-01T00:00:00Z"), d("2026-03-02T00:00:00Z")];
    expect(selectBackupsToKeep(dates, p).size).toBe(2);
  });

  it("keeps the newest N recent", () => {
    const dates = Array.from({ length: 10 }, (_, i) => new Date(Date.UTC(2026, 5, 1 + i)));
    const kept = selectBackupsToKeep(dates, { recent: 3, weekly: 0, monthly: 0 });
    expect(kept.size).toBe(3);
    expect(kept.has(dates[9]?.getTime() ?? 0)).toBe(true);
    expect(kept.has(dates[7]?.getTime() ?? 0)).toBe(true);
    expect(kept.has(dates[6]?.getTime() ?? 0)).toBe(false);
  });

  it("adds the newest of each of the newest weekly buckets, skipping gaps", () => {
    const dates = [
      d("2026-06-30T12:00:00Z"), // W27 newest
      d("2026-06-29T12:00:00Z"), // W27
      d("2026-06-10T12:00:00Z"), // W24 (gap)
      d("2026-06-09T12:00:00Z"), // W24
      d("2026-05-20T12:00:00Z"), // W21
    ];
    expect(keepIso(dates, { recent: 1, weekly: 2, monthly: 0 })).toEqual([
      "2026-06-30T12:00:00.000Z",
      "2026-06-10T12:00:00.000Z",
    ]);
  });

  it("year boundary: Dec 31 and Jan 3 share ISO week 53", () => {
    const dates = [d("2021-01-03T10:00:00Z"), d("2020-12-31T10:00:00Z"), d("2020-12-20T10:00:00Z")];
    expect(keepIso(dates, { recent: 1, weekly: 1, monthly: 0 })).toEqual([
      "2021-01-03T10:00:00.000Z",
    ]);
    expect(keepIso(dates, { recent: 1, weekly: 2, monthly: 0 })).toEqual([
      "2021-01-03T10:00:00.000Z",
      "2020-12-20T10:00:00.000Z",
    ]);
  });

  it("monthly buckets are UTC months", () => {
    const dates = [
      d("2026-03-31T23:30:00Z"),
      d("2026-03-01T00:30:00Z"),
      d("2026-02-28T23:59:00Z"),
      d("2026-02-01T00:00:00Z"),
      d("2026-01-15T00:00:00Z"),
    ];
    expect(keepIso(dates, { recent: 1, weekly: 0, monthly: 2 })).toEqual([
      "2026-03-31T23:30:00.000Z",
      "2026-02-28T23:59:00.000Z",
    ]);
  });

  it("duplicates in one week collapse to the newest", () => {
    const dates = [
      d("2026-06-03T00:00:00Z"),
      d("2026-06-02T00:00:00Z"),
      d("2026-06-01T00:00:00Z"),
      d("2026-06-01T00:00:00Z"),
    ];
    expect(keepIso(dates, { recent: 1, weekly: 1, monthly: 0 })).toEqual([
      "2026-06-03T00:00:00.000Z",
    ]);
  });

  it("always keeps the newest even with zero limits and regardless of input order", () => {
    const dates = [d("2026-01-01T00:00:00Z"), d("2026-06-01T00:00:00Z"), d("2026-03-01T00:00:00Z")];
    expect(keepIso(dates, { recent: 0, weekly: 0, monthly: 0 })).toEqual([
      "2026-06-01T00:00:00.000Z",
    ]);
  });

  it("a realistic daily series stays bounded", () => {
    const dates = Array.from({ length: 400 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i, 3)));
    const kept = selectBackupsToKeep(dates, { recent: 14, weekly: 8, monthly: 6 });
    expect(kept.size).toBeGreaterThanOrEqual(14);
    expect(kept.size).toBeLessThanOrEqual(14 + 8 + 6);
    expect(kept.has(Math.max(...dates.map((x) => x.getTime())))).toBe(true);
  });
});
