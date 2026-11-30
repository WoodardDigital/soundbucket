import { describe, expect, it } from "vitest";
import { guardRedirect, hasChrome, isPublicRoute } from "./guards";

describe("phase 9 routes", () => {
  it("the set-password page is public, like invites", () => {
    expect(isPublicRoute("/reset/abc")).toBe(true);
    expect(guardRedirect("/reset/abc", "signed-out", false)).toBeNull();
    expect(hasChrome("/reset/abc")).toBe(false);
  });

  it("the consent screen has no tab bar, the help page does", () => {
    expect(hasChrome("/connect/authorize")).toBe(false);
    expect(hasChrome("/connect")).toBe(true);
  });

  it("the consent screen needs a session", () => {
    expect(guardRedirect("/connect/authorize", "signed-out", false)).toBe("/login");
    expect(guardRedirect("/connect/authorize", "signed-in", null)).toBeNull();
  });
});
