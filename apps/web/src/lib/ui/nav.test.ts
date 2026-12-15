import { describe, expect, it } from "vitest";
import { ADMIN_TAB, isActivePath, mainTabs, SERMONS_TAB } from "./nav";

describe("mainTabs", () => {
  it("is the five main destinations for everyone else", () => {
    expect(mainTabs(false).map((t) => t.href)).toEqual([
      "/",
      "/books",
      "/music",
      "/podcasts",
      "/library",
    ]);
  });

  it("adds Admin after Library for server admins", () => {
    const tabs = mainTabs(true);
    expect(tabs.map((t) => t.href)).toEqual([
      "/",
      "/books",
      "/music",
      "/podcasts",
      "/library",
      "/admin",
    ]);
    expect(tabs.at(-1)).toEqual({ href: "/admin", label: "Admin", icon: "shield" });
    expect(tabs.at(-1)).toEqual(ADMIN_TAB);
  });

  it("adds Sermons after Books only for users with a sermons library", () => {
    expect(mainTabs(false, true).map((t) => t.href)).toEqual([
      "/",
      "/books",
      "/sermons",
      "/music",
      "/podcasts",
      "/library",
    ]);
    expect(mainTabs(true, true).map((t) => t.href)).toEqual([
      "/",
      "/books",
      "/sermons",
      "/music",
      "/podcasts",
      "/library",
      "/admin",
    ]);
    expect(mainTabs(false, true)).toContainEqual(SERMONS_TAB);
    expect(mainTabs(false, false).map((t) => t.href)).not.toContain("/sermons");
    expect(mainTabs(true).map((t) => t.href)).not.toContain("/sermons");
  });

  it("returns a fresh array, so a caller cannot change the shared list", () => {
    mainTabs(true).pop();
    expect(mainTabs(true)).toHaveLength(6);
    expect(mainTabs(false)).toHaveLength(5);
  });
});

describe("isActivePath", () => {
  it("treats /admin and its sub-paths as the Admin section", () => {
    expect(isActivePath("/admin", "/admin")).toBe(true);
    expect(isActivePath("/admin/users", "/admin")).toBe(true);
    expect(isActivePath("/administrator", "/admin")).toBe(false);
    expect(isActivePath("/library/admin", "/admin")).toBe(false);
  });
});
