import type { SkipPrefsResponse } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { effectiveMode, withChange } from "./skip-prefs";

const prefs = (): SkipPrefsResponse => ({
  default: { sponsor: "button", selfpromo: "button", intro: "off", outro: "off" },
  shows: { s1: { sponsor: "auto" } },
});

describe("skip prefs", () => {
  it("a show's override wins over the default", () => {
    expect(effectiveMode(prefs(), "s1", "sponsor")).toBe("auto");
    expect(effectiveMode(prefs(), "s1", "intro")).toBe("off");
    expect(effectiveMode(prefs(), "other", "sponsor")).toBe("button");
  });

  it("changes the default without touching shows", () => {
    const next = withChange(prefs(), null, "intro", "auto");
    expect(next.default.intro).toBe("auto");
    expect(next.shows).toEqual(prefs().shows);
  });

  it("sets and clears a show override, dropping an emptied show", () => {
    const set = withChange(prefs(), "s1", "outro", "button");
    expect(set.shows.s1).toEqual({ sponsor: "auto", outro: "button" });
    const cleared = withChange(withChange(prefs(), "s1", "sponsor", null), "s1", "intro", null);
    expect(cleared.shows).toEqual({});
  });

  it("does not mutate its input", () => {
    const p = prefs();
    withChange(p, "s1", "sponsor", "off");
    expect(p).toEqual(prefs());
  });
});
