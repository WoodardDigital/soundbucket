import { describe, expect, it } from "vitest";
import { Selection } from "./selection.svelte";

const ids = ["a", "b", "c", "d", "e"];

describe("Selection", () => {
  it("starts off and empty", () => {
    const s = new Selection();
    expect(s.active).toBe(false);
    expect(s.count).toBe(0);
  });

  it("enter turns it on, optionally with one row picked", () => {
    const s = new Selection();
    s.enter();
    expect(s.active).toBe(true);
    expect(s.count).toBe(0);
    s.enter("b");
    expect(s.has("b")).toBe(true);
    expect(s.count).toBe(1);
  });

  it("toggle picks and unpicks", () => {
    const s = new Selection();
    s.enter();
    expect(s.toggle("a")).toBe(true);
    expect(s.has("a")).toBe(true);
    s.toggle("a");
    expect(s.has("a")).toBe(false);
    expect(s.count).toBe(0);
  });

  it("selectAll picks every loaded row and turns selection on", () => {
    const s = new Selection();
    expect(s.selectAll(ids)).toBe(5);
    expect(s.active).toBe(true);
    expect(s.count).toBe(5);
    // a second call only counts what was new
    expect(s.selectAll([...ids, "f"])).toBe(1);
  });

  it("clear unticks but stays on; exit also turns it off", () => {
    const s = new Selection();
    s.selectAll(ids);
    s.clear();
    expect(s.count).toBe(0);
    expect(s.active).toBe(true);
    s.selectAll(ids);
    s.exit();
    expect(s.count).toBe(0);
    expect(s.active).toBe(false);
  });

  it("a shift-click selects the range from the last toggled row, in either direction", () => {
    const s = new Selection();
    s.enter();
    s.click(ids, "b");
    s.click(ids, "d", true);
    expect(ids.filter((x) => s.has(x))).toEqual(["b", "c", "d"]);
    s.click(ids, "a", true);
    expect(ids.filter((x) => s.has(x))).toEqual(["a", "b", "c", "d"]);
  });

  it("a shift-click with no anchor just toggles", () => {
    const s = new Selection();
    s.enter();
    s.click(ids, "c", true);
    expect(ids.filter((x) => s.has(x))).toEqual(["c"]);
  });

  it("pick returns the selected items in list order, not click order", () => {
    const s = new Selection();
    s.enter();
    s.toggle("d");
    s.toggle("b");
    expect(s.pick(ids, (x) => x)).toEqual(["b", "d"]);
  });

  it("retain drops rows that are gone", () => {
    const s = new Selection();
    s.selectAll(ids);
    s.retain(["a", "c", "z"]);
    expect(s.pick(ids, (x) => x)).toEqual(["a", "c"]);
  });

  describe("with a cap", () => {
    it("toggle refuses a pick past the cap but still allows unpicking", () => {
      const s = new Selection(2);
      s.enter();
      expect(s.toggle("a")).toBe(true);
      expect(s.toggle("b")).toBe(true);
      expect(s.full).toBe(true);
      expect(s.toggle("c")).toBe(false);
      expect(s.has("c")).toBe(false);
      expect(s.toggle("a")).toBe(true);
      expect(s.count).toBe(1);
    });

    it("selectAll keeps the first rows that fit and reports how many", () => {
      const s = new Selection(3);
      expect(s.selectAll(ids)).toBe(3);
      expect(s.pick(ids, (x) => x)).toEqual(["a", "b", "c"]);
    });

    it("a range stops at the cap and says so", () => {
      const s = new Selection(3);
      s.enter();
      s.click(ids, "a");
      expect(s.click(ids, "e", true)).toBe(false);
      expect(s.count).toBe(3);
    });
  });
});
