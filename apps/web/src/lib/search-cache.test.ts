import { describe, expect, it } from "vitest";
import { TermCache } from "./search-cache";

describe("TermCache", () => {
  it("finds a term whatever its case and spacing", () => {
    const c = new TermCache<number>();
    c.set("u1", "Emma ", 1);
    expect(c.get("u1", " emma")).toBe(1);
    expect(c.get("u1", "emm")).toBeUndefined();
  });

  it("keeps accounts apart", () => {
    const c = new TermCache<number>();
    c.set("u1", "emma", 1);
    expect(c.get("u2", "emma")).toBeUndefined();
  });

  it("forgets the oldest term first, and a read-after-write term counts as new", () => {
    const c = new TermCache<number>(2);
    c.set("u", "a", 1);
    c.set("u", "b", 2);
    c.set("u", "a", 3); // a is now the newest
    c.set("u", "c", 4);
    expect(c.get("u", "b")).toBeUndefined();
    expect(c.get("u", "a")).toBe(3);
    expect(c.get("u", "c")).toBe(4);
  });

  it("clears", () => {
    const c = new TermCache<number>();
    c.set("u", "a", 1);
    c.clear();
    expect(c.get("u", "a")).toBeUndefined();
  });
});
