import { describe, expect, it } from "vitest";
import { planFileRelinks } from "../../src/scan/music-relink.js";
import { planRelinks, signature } from "../../src/scan/relink.js";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const GRACE = 72 * HOUR;

const plan = (
  newFiles: { key: string; size: number; etag: string | null }[],
  lost: { id: string; size: number; etag: string | null; missingSince?: number | null }[],
  graceMs = GRACE,
) =>
  planFileRelinks({
    newFiles,
    lost: lost.map((l) => ({ ...l, missingSince: l.missingSince ?? null })),
    now: NOW,
    graceMs,
  });

describe("planFileRelinks", () => {
  it("re-links a new file with the same size and etag as exactly one lost file", () => {
    const p = plan(
      [{ key: "music/A/New Name.mp3", size: 100, etag: "e1" }],
      [{ id: "f1", size: 100, etag: "e1" }],
    );
    expect(p.relinks).toEqual([{ key: "music/A/New Name.mp3", fileId: "f1" }]);
    expect(p.ambiguous).toEqual([]);
  });

  it("is path independent (a move to another album folder matches the same way)", () => {
    const p = plan(
      [{ key: "music/Other/Album/01.mp3", size: 5, etag: "x" }],
      [{ id: "f9", size: 5, etag: "x" }],
    );
    expect(p.relinks).toEqual([{ key: "music/Other/Album/01.mp3", fileId: "f9" }]);
  });

  it("a different etag (re-encode) or size does not match", () => {
    const p = plan(
      [
        { key: "a", size: 100, etag: "e2" },
        { key: "b", size: 101, etag: "e1" },
      ],
      [{ id: "f1", size: 100, etag: "e1" }],
    );
    expect(p.relinks).toEqual([]);
    expect(p.ambiguous).toEqual([]);
  });

  it("a file without an etag can never match, on either side", () => {
    expect(
      plan([{ key: "a", size: 1, etag: null }], [{ id: "f", size: 1, etag: null }]).relinks,
    ).toEqual([]);
    expect(
      plan([{ key: "a", size: 1, etag: null }], [{ id: "f", size: 1, etag: "e" }]).relinks,
    ).toEqual([]);
    expect(
      plan([{ key: "a", size: 1, etag: "e" }], [{ id: "f", size: 1, etag: null }]).relinks,
    ).toEqual([]);
    expect(
      plan([{ key: "a", size: 1, etag: "" }], [{ id: "f", size: 1, etag: "" }]).relinks,
    ).toEqual([]);
  });

  it("ambiguity: two new files for one lost file re-links nothing", () => {
    const p = plan(
      [
        { key: "copy1", size: 10, etag: "e" },
        { key: "copy2", size: 10, etag: "e" },
      ],
      [{ id: "f1", size: 10, etag: "e" }],
    );
    expect(p.relinks).toEqual([]);
    expect(p.ambiguous).toEqual([
      { key: "copy1", lostFiles: 1, newFiles: 2 },
      { key: "copy2", lostFiles: 1, newFiles: 2 },
    ]);
  });

  it("ambiguity: one new file for two lost duplicates re-links nothing", () => {
    const p = plan(
      [{ key: "only", size: 10, etag: "e" }],
      [
        { id: "f1", size: 10, etag: "e" },
        { id: "f2", size: 10, etag: "e" },
      ],
    );
    expect(p.relinks).toEqual([]);
    expect(p.ambiguous).toEqual([{ key: "only", lostFiles: 2, newFiles: 1 }]);
  });

  it("duplicates on both sides are ambiguous, a unique one beside them still re-links", () => {
    const p = plan(
      [
        { key: "d1", size: 10, etag: "dup" },
        { key: "d2", size: 10, etag: "dup" },
        { key: "u", size: 20, etag: "uniq" },
      ],
      [
        { id: "l1", size: 10, etag: "dup" },
        { id: "l2", size: 10, etag: "dup" },
        { id: "lu", size: 20, etag: "uniq" },
      ],
    );
    expect(p.relinks).toEqual([{ key: "u", fileId: "lu" }]);
    expect(p.ambiguous.map((a) => a.key).sort()).toEqual(["d1", "d2"]);
  });

  it("a new file matching no lost file is not reported as ambiguous", () => {
    const p = plan([{ key: "fresh", size: 1, etag: "z" }], []);
    expect(p).toEqual({ relinks: [], ambiguous: [] });
  });

  describe("grace window", () => {
    const newFiles = [{ key: "n", size: 10, etag: "e" }];
    it("a file missing for less than the grace window is eligible", () => {
      const p = plan(newFiles, [{ id: "f", size: 10, etag: "e", missingSince: NOW - GRACE + 1 }]);
      expect(p.relinks).toHaveLength(1);
    });
    it("a file missing for the grace window or longer is not (it is about to be purged)", () => {
      expect(
        plan(newFiles, [{ id: "f", size: 10, etag: "e", missingSince: NOW - GRACE }]).relinks,
      ).toEqual([]);
      expect(
        plan(newFiles, [{ id: "f", size: 10, etag: "e", missingSince: NOW - GRACE - HOUR }])
          .relinks,
      ).toEqual([]);
    });
    it("a null missingSince (only absent from this listing) is eligible", () => {
      expect(
        plan(newFiles, [{ id: "f", size: 10, etag: "e", missingSince: null }]).relinks,
      ).toHaveLength(1);
    });
    it("an expired duplicate does not make an eligible match ambiguous", () => {
      const p = plan(newFiles, [
        { id: "old", size: 10, etag: "e", missingSince: NOW - GRACE - 1 },
        { id: "fresh", size: 10, etag: "e", missingSince: NOW - HOUR },
      ]);
      expect(p.relinks).toEqual([{ key: "n", fileId: "fresh" }]);
      expect(p.ambiguous).toEqual([]);
    });
  });
});

describe("album-level re-link reuses relink.ts planRelinks", () => {
  const files = (...e: [number, string | null][]) => e.map(([size, etag]) => ({ size, etag }));
  it("signature is order-independent over size|etag and null without etags", () => {
    expect(signature(files([2, "b"], [1, "a"]))).toBe(signature(files([1, "a"], [2, "b"])));
    expect(signature(files([1, "a"], [2, null]))).toBeNull();
    expect(signature([])).toBeNull();
  });

  it("re-links a renamed album folder (same file set under a new source_key)", () => {
    const p = planRelinks({
      groups: [{ sourceKey: "music/A/New Title/", files: files([1, "a"], [2, "b"]) }],
      lost: [
        {
          itemId: "item1",
          files: [
            { size: 2, etag: "b", missingSince: null },
            { size: 1, etag: "a", missingSince: null },
          ],
        },
      ],
      now: NOW,
      graceMs: GRACE,
    });
    expect(p.relinks).toEqual([{ sourceKey: "music/A/New Title/", itemId: "item1" }]);
  });

  it("two new groups matching one lost album are ambiguous", () => {
    const p = planRelinks({
      groups: [
        { sourceKey: "g1/", files: files([1, "a"]) },
        { sourceKey: "g2/", files: files([1, "a"]) },
      ],
      lost: [{ itemId: "i", files: [{ size: 1, etag: "a", missingSince: null }] }],
      now: NOW,
      graceMs: GRACE,
    });
    expect(p.relinks).toEqual([]);
    expect(p.ambiguous).toHaveLength(2);
  });

  it("an album with a file past the grace window is not eligible", () => {
    const p = planRelinks({
      groups: [{ sourceKey: "g/", files: files([1, "a"]) }],
      lost: [{ itemId: "i", files: [{ size: 1, etag: "a", missingSince: NOW - GRACE }] }],
      now: NOW,
      graceMs: GRACE,
    });
    expect(p).toEqual({ relinks: [], ambiguous: [] });
  });

  it("a group with a changed or etag-less file cannot match", () => {
    const lost = [{ itemId: "i", files: [{ size: 1, etag: "a", missingSince: null }] }];
    expect(
      planRelinks({
        groups: [{ sourceKey: "g/", files: files([1, "b"]) }],
        lost,
        now: NOW,
        graceMs: GRACE,
      }).relinks,
    ).toEqual([]);
    expect(
      planRelinks({
        groups: [{ sourceKey: "g/", files: files([1, null]) }],
        lost,
        now: NOW,
        graceMs: GRACE,
      }).relinks,
    ).toEqual([]);
  });
});
