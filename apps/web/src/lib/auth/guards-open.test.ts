import { describe, expect, it } from "vitest";
import { guardRedirect, hasChrome, isOpenRoute, isPublicRoute } from "./guards";

describe("open route: /library/install", () => {
  it("is open to signed-in and signed-out visitors alike", () => {
    expect(isOpenRoute("/library/install")).toBe(true);
    expect(guardRedirect("/library/install", "signed-out", false)).toBeNull();
    expect(guardRedirect("/library/install", "signed-out", true)).toBeNull();
    expect(guardRedirect("/library/install", "signed-in", null)).toBeNull();
    expect(guardRedirect("/library/install", "offline", null)).toBeNull();
  });

  it("is not a public route, so a signed-in user is not sent home", () => {
    expect(isPublicRoute("/library/install")).toBe(false);
  });

  it("still sends a restricted (2FA enrolment) session to /enrol", () => {
    expect(guardRedirect("/library/install", "restricted", null)).toBe("/enrol");
  });

  it("shows the tab bar and mini player only when signed in", () => {
    expect(hasChrome("/library/install", true)).toBe(true);
    expect(hasChrome("/library/install", false)).toBe(false);
  });

  it("leaves other library pages alone", () => {
    expect(isOpenRoute("/library/account")).toBe(false);
    expect(guardRedirect("/library/account", "signed-out", false)).toBe("/login");
    expect(hasChrome("/library/account", false)).toBe(true);
  });
});
