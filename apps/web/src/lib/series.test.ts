import type { ItemSummary } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { groupBySeries, NO_SERIES } from "./series";

function b(id: string, series: { name: string; sequence: string | null }[] = []): ItemSummary {
  return {
    id,
    libraryId: "l",
    kind: "book",
    title: id,
    subtitle: null,
    authors: [],
    narrators: [],
    series: series.map((s, i) => ({ id: `${s.name}${i}`, ...s })),
    durationMs: 1,
    coverHash: null,
    addedAt: 1,
    progress: null,
  };
}

describe("groupBySeries", () => {
  it("orders series by name, books by sequence, and puts No series last", () => {
    const groups = groupBySeries([
      b("solo"),
      b("oz2", [{ name: "Oz", sequence: "2" }]),
      b("anne10", [{ name: "Anne", sequence: "10" }]),
      b("anne2", [{ name: "Anne", sequence: "2" }]),
      b("oz1", [{ name: "Oz", sequence: "1" }]),
      b("anneX", [{ name: "Anne", sequence: null }]),
    ]);
    expect(groups.map((g) => g.name)).toEqual(["Anne", "Oz", NO_SERIES]);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["anne2", "anne10", "anneX"]);
    expect(groups[1]?.items.map((i) => i.id)).toEqual(["oz1", "oz2"]);
    expect(groups[2]?.items.map((i) => i.id)).toEqual(["solo"]);
  });

  it("uses the first series and omits the empty No series group", () => {
    const groups = groupBySeries([
      b("x", [
        { name: "B", sequence: "1" },
        { name: "A", sequence: "1" },
      ]),
    ]);
    expect(groups.map((g) => g.name)).toEqual(["B"]);
  });
});
