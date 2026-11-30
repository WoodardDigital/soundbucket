import { describe, expect, it } from "vitest";
import { dropIndex, moveItem, orderPayload } from "./reorder";

describe("reorder helpers", () => {
  it("moves an item down and up, clamping", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 1, 9)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 5, 0)).toEqual(["a", "b"]);
  });
  it("does not mutate its input", () => {
    const l = ["a", "b"];
    moveItem(l, 0, 1);
    expect(l).toEqual(["a", "b"]);
  });
  it("sends visible tracks then the unavailable ids", () => {
    expect(orderPayload([{ id: "t2" }, { id: "t1" }], ["gone"])).toEqual(["t2", "t1", "gone"]);
  });
  it("finds the drop index from row mid-points", () => {
    const mids = [10, 30, 50];
    expect(dropIndex(5, mids, 0)).toBe(0);
    expect(dropIndex(35, mids, 0)).toBe(1); // dragging the first row, pointer in the 2nd row's lower half
    expect(dropIndex(999, mids, 0)).toBe(2);
    expect(dropIndex(0, mids, 2)).toBe(0);
    expect(dropIndex(35, mids, 2)).toBe(2);
  });
});
