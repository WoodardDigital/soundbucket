import { describe, expect, it, vi } from "vitest";
import { Lazy } from "./lazy.svelte";

describe("Lazy", () => {
  it("loads once, then the component is there synchronously", async () => {
    const C = () => {};
    const loader = vi.fn(async () => ({ default: C }));
    const lazy = new Lazy(loader);
    expect(lazy.component).toBeNull();
    const [a, b] = await Promise.all([lazy.load(), lazy.load()]);
    expect(a).toBe(C);
    expect(b).toBe(C);
    expect(lazy.component).toBe(C);
    await lazy.load();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("a failed load (offline, chunk not cached) can be retried", async () => {
    const C = () => {};
    const loader = vi
      .fn<() => Promise<{ default: typeof C }>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ default: C });
    const lazy = new Lazy(loader);
    await expect(lazy.load()).rejects.toThrow("Failed to fetch");
    expect(lazy.component).toBeNull();
    expect(await lazy.load()).toBe(C);
  });
});
