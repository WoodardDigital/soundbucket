import { describe, expect, it } from "vitest";
import { DownloadLimiter } from "../../src/playback/limiter.js";
import { encodeFilename, ifRangeMatches, parseRange } from "../../src/playback/range.js";
import {
  decideBookmarkDelete,
  decideBookmarkUpsert,
  decideProgress,
  FUTURE_SKEW_MS,
  ProgressInputError,
} from "../../src/progress/lww.js";

describe("parseRange", () => {
  it("handles single ranges", () => {
    expect(parseRange("bytes=0-9", 100)).toEqual({ kind: "partial", start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ kind: "partial", start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ kind: "partial", start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ kind: "partial", start: 0, end: 99 });
    expect(parseRange("bytes=50-500", 100)).toEqual({ kind: "partial", start: 50, end: 99 });
  });
  it("ignores multi-range and malformed headers", () => {
    expect(parseRange("bytes=0-1,5-6", 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=a-b", 100)).toEqual({ kind: "full" });
    expect(parseRange("items=0-1", 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=9-3", 100)).toEqual({ kind: "full" });
    expect(parseRange("bytes=-", 100)).toEqual({ kind: "full" });
    expect(parseRange(undefined, 100)).toEqual({ kind: "full" });
  });
  it("flags unsatisfiable ranges", () => {
    expect(parseRange("bytes=100-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=500-600", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=-0", 100)).toEqual({ kind: "unsatisfiable" });
  });
  it("If-Range needs the strong etag", () => {
    expect(ifRangeMatches(undefined, "x")).toBe(true);
    expect(ifRangeMatches('"x"', "x")).toBe(true);
    expect(ifRangeMatches('"y"', "x")).toBe(false);
    expect(ifRangeMatches("Wed, 21 Oct 2015 07:28:00 GMT", "x")).toBe(false);
  });
  it("encodes filenames for Content-Disposition", () => {
    expect(encodeFilename("Ünï (1).m4b")).toBe("%C3%9Cn%C3%AF%20%281%29.m4b");
  });
});

describe("DownloadLimiter", () => {
  it("caps per user and per kind and releases once", () => {
    const l = new DownloadLimiter(2, 3);
    const a = l.acquire("u", false);
    const b = l.acquire("u", false);
    expect(a && b).toBeTruthy();
    expect(l.acquire("u", false)).toBeNull();
    expect(l.acquire("other", false)).not.toBeNull();
    // Background requests have their own budget.
    const bg = [l.acquire("u", true), l.acquire("u", true), l.acquire("u", true)];
    expect(bg.every(Boolean)).toBe(true);
    expect(l.acquire("u", true)).toBeNull();
    a?.();
    a?.();
    expect(l.acquire("u", false)).not.toBeNull();
    expect(l.acquire("u", false)).toBeNull();
  });
});

describe("decideProgress", () => {
  const now = 2_000_000_000_000;
  const base = {
    positionMs: 1000,
    durationMs: 10_000,
    isFinished: false,
    clientUpdatedAt: now - 1000,
    deviceId: "a",
  };

  it("applies when there is no row", () => {
    const d = decideProgress(undefined, base, now);
    expect(d.applied).toBe(true);
    expect(d.row).toMatchObject({ positionMs: 1000, serverUpdatedAt: now, finishedAt: null });
  });
  it("newer wins, equal keeps the stored row, older returns the winner", () => {
    const stored = decideProgress(undefined, base, now).row;
    const newer = decideProgress(
      stored,
      { ...base, positionMs: 5000, clientUpdatedAt: now - 500 },
      now,
    );
    expect(newer.applied).toBe(true);
    expect(newer.row.positionMs).toBe(5000);
    expect(decideProgress(stored, { ...base, positionMs: 9000 }, now)).toEqual({
      applied: false,
      row: stored,
    });
    const stale = decideProgress(
      newer.row,
      { ...base, positionMs: 9000, clientUpdatedAt: now - 5000 },
      now,
    );
    expect(stale.applied).toBe(false);
    expect(stale.row.positionMs).toBe(5000);
  });
  it("clamps future timestamps to server time", () => {
    const d = decideProgress(
      undefined,
      { ...base, clientUpdatedAt: now + FUTURE_SKEW_MS + 1 },
      now,
    );
    expect(d.row.clientUpdatedAt).toBe(now);
    const ok = decideProgress(undefined, { ...base, clientUpdatedAt: now + 1000 }, now);
    expect(ok.row.clientUpdatedAt).toBe(now + 1000);
  });
  it("rejects timestamps older than a year and bad durations", () => {
    expect(() =>
      decideProgress(undefined, { ...base, clientUpdatedAt: now - 366 * 86_400_000 }, now),
    ).toThrow(ProgressInputError);
    expect(() => decideProgress(undefined, { ...base, durationMs: 0 }, now)).toThrow(/duration/);
  });
  it("clamps the position", () => {
    expect(decideProgress(undefined, { ...base, positionMs: 99_999 }, now).row.positionMs).toBe(
      10_000,
    );
    expect(decideProgress(undefined, { ...base, positionMs: -5 }, now).row.positionMs).toBe(0);
  });
  it("sets finished_at once and clears it on restart", () => {
    const fin = decideProgress(undefined, { ...base, isFinished: true }, now).row;
    expect(fin.finishedAt).toBe(base.clientUpdatedAt);
    const again = decideProgress(
      fin,
      { ...base, isFinished: true, clientUpdatedAt: now - 10 },
      now,
    ).row;
    expect(again.finishedAt).toBe(base.clientUpdatedAt);
    const restarted = decideProgress(
      again,
      { ...base, isFinished: false, positionMs: 0, clientUpdatedAt: now - 5 },
      now,
    ).row;
    expect(restarted.isFinished).toBe(false);
    expect(restarted.finishedAt).toBeNull();
  });
});

describe("bookmark decisions", () => {
  const now = 2_000_000_000_000;
  const input = { itemId: "i", positionMs: 500, note: "n", clientUpdatedAt: now - 100 };
  it("upserts with LWW and clamps the position", () => {
    const first = decideBookmarkUpsert(undefined, { ...input, positionMs: 99_999 }, 1000, now);
    expect(first.row.positionMs).toBe(1000);
    expect(
      decideBookmarkUpsert(first.row, { ...input, clientUpdatedAt: now - 100 }, 1000, now).applied,
    ).toBe(false);
    const edited = decideBookmarkUpsert(
      first.row,
      { ...input, note: "x", clientUpdatedAt: now - 50 },
      1000,
      now,
    );
    expect(edited.applied).toBe(true);
    expect(edited.row.createdAt).toBe(first.row.createdAt);
  });
  it("tombstones only when newer; deleting a missing id is a no-op", () => {
    const row = decideBookmarkUpsert(undefined, input, 1000, now).row;
    expect(decideBookmarkDelete(undefined, now, now)).toBeNull();
    expect(decideBookmarkDelete(row, now - 200, now)?.applied).toBe(false);
    const gone = decideBookmarkDelete(row, now - 10, now);
    expect(gone?.applied).toBe(true);
    expect(gone?.row.deletedAt).toBe(now - 10);
    // An upsert older than the tombstone does not resurrect it.
    expect(
      decideBookmarkUpsert(gone?.row, { ...input, clientUpdatedAt: now - 50 }, 1000, now).applied,
    ).toBe(false);
  });
});
