import type { ItemSummary } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { groupByPreacher, UNKNOWN_PREACHER } from "./sermons";

function s(id: string, author: string | null, publishYear: number | null, addedAt: number) {
  return {
    id,
    libraryId: "l",
    kind: "book",
    title: id,
    subtitle: null,
    authors: author ? [{ id: author, name: author }] : [],
    narrators: [],
    series: [],
    durationMs: 1,
    coverHash: null,
    addedAt,
    publishYear,
    progress: null,
  } as ItemSummary;
}

describe("groupByPreacher", () => {
  it("sorts preachers by name and messages newest first (year, then added)", () => {
    const g = groupByPreacher([
      s("a-old", "Zed", 2019, 5),
      s("b1", "Alan", null, 1),
      s("a-new", "Zed", 2024, 1),
      s("a-same-late", "Zed", 2019, 9),
      s("b2", "Alan", null, 7),
    ]);
    expect(g.map((x) => x.name)).toEqual(["Alan", "Zed"]);
    expect(g[0]?.items.map((i) => i.id)).toEqual(["b2", "b1"]);
    expect(g[1]?.items.map((i) => i.id)).toEqual(["a-new", "a-same-late", "a-old"]);
  });

  it("puts messages with a year before those without, and no-author last", () => {
    const g = groupByPreacher([
      s("n", "Alan", null, 100),
      s("y", "Alan", 2001, 1),
      s("x", null, 2000, 1),
    ]);
    expect(g[0]?.items.map((i) => i.id)).toEqual(["y", "n"]);
    expect(g.at(-1)?.name).toBe(UNKNOWN_PREACHER);
  });
});
