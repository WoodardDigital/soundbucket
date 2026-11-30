import { describe, expect, it } from "vitest";
import {
  afterEnrolPath,
  guardRedirect,
  hasChrome,
  isPublicRoute,
  needsFirstLibrary,
} from "./guards";

describe("guardRedirect", () => {
  it("signed out: public routes stay, others go to setup or login", () => {
    expect(guardRedirect("/login", "signed-out", false)).toBeNull();
    expect(guardRedirect("/invite/abc", "signed-out", false)).toBeNull();
    expect(guardRedirect("/books", "signed-out", false)).toBe("/login");
    expect(guardRedirect("/", "signed-out", true)).toBe("/setup");
    expect(guardRedirect("/setup", "signed-out", false)).toBe("/login");
  });
  it("signed in: public routes bounce home", () => {
    expect(guardRedirect("/login", "signed-in", null)).toBe("/");
    expect(guardRedirect("/setup", "signed-in", null)).toBe("/");
    expect(guardRedirect("/books", "signed-in", null)).toBeNull();
    expect(guardRedirect("/enrol", "signed-in", null)).toBeNull();
  });
  it("restricted sessions can only reach /enrol", () => {
    expect(guardRedirect("/", "restricted", null)).toBe("/enrol");
    expect(guardRedirect("/login", "restricted", null)).toBe("/enrol");
    expect(guardRedirect("/enrol", "restricted", null)).toBeNull();
  });
  it("/setup/library needs a session, is reachable when signed in, and has no chrome", () => {
    expect(guardRedirect("/setup/library", "signed-in", null)).toBeNull();
    expect(guardRedirect("/setup/library", "restricted", null)).toBe("/enrol");
    expect(guardRedirect("/setup/library", "signed-out", false)).toBe("/login");
    expect(hasChrome("/setup/library")).toBe(false);
  });
  it("only an admin without libraries needs the first-library step", () => {
    expect(needsFirstLibrary({ isAdmin: true, libraries: [] })).toBe(true);
    expect(needsFirstLibrary({ isAdmin: true, libraries: [{}] })).toBe(false);
    expect(needsFirstLibrary({ isAdmin: false, libraries: [] })).toBe(false);
    expect(needsFirstLibrary(null)).toBe(false);
    expect(afterEnrolPath({ isAdmin: true, libraries: [] })).toBe("/setup/library");
    expect(afterEnrolPath({ isAdmin: false, libraries: [] })).toBe("/");
  });
  it("chrome only on app routes", () => {
    expect(isPublicRoute("/login/totp")).toBe(true);
    expect(hasChrome("/books/1")).toBe(true);
    expect(hasChrome("/enrol")).toBe(false);
  });
});
