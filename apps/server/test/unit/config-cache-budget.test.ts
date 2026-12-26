import { describe, expect, it } from "vitest";
import { cacheBudgetWarning } from "../../src/config.js";

const GIB = 1024 ** 3;

describe("cache budget warning", () => {
  it("is quiet when the budgets and the margin fit the volume", () => {
    expect(cacheBudgetWarning({ SB_SHARE_CACHE_MAX_MB: 4 * GIB }, 10 * GIB)).toBeUndefined();
    expect(cacheBudgetWarning({}, 0)).toBeUndefined();
  });

  it("warns when the defaults overfill a small volume", () => {
    const w = cacheBudgetWarning(
      { SB_SHARE_CACHE_MAX_MB: 4 * GIB, SB_PODCAST_CACHE_MB: 2 * GIB },
      5 * GIB,
    );
    expect(w).toMatch(/SB_SHARE_CACHE_MAX_MB 4\.0 GiB, SB_PODCAST_CACHE_MB 2\.0 GiB/);
    expect(w).toMatch(/data volume \(5\.0 GiB\)/);
  });

  it("counts the 1 GiB margin", () => {
    expect(cacheBudgetWarning({ SB_PODCAST_CACHE_MB: 9.5 * GIB }, 10 * GIB)).toBeDefined();
  });
});
