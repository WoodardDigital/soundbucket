import { afterEach, describe, expect, it } from "vitest";
import { nextFromLocation, safeNext, withNext } from "./next";

const GOOD = [
  "/oauth/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s",
  "/oauth/authorize?x=1",
  "/oauth/authorize?resource=https%3A%2F%2Fsb.example.com%2Fmcp&scope=library%3Aread+admin%3Aread",
];
const EVIL = [
  "//evil.example/oauth/authorize?x=1",
  "/\\evil.example",
  "/oauth/authorize?x=1\\..\\..",
  "/\\/evil.example",
  "https://evil.example/oauth/authorize?x=1",
  "http://localhost/oauth/authorize?x=1",
  "javascript:alert(1)",
  "/oauth/authorize",
  "/oauth/authorizeX?x=1",
  "/oauth/token?x=1",
  "/login?x=1",
  "/",
  "",
  " /oauth/authorize?x=1",
  "/oauth/authorize?x=1\nSet-Cookie:a=b",
  "/oauth/authorize?x=1 y",
  "oauth/authorize?x=1",
  `/oauth/authorize?${"a".repeat(5000)}`,
];

describe("safeNext", () => {
  it.each(GOOD)("accepts %s", (v) => expect(safeNext(v)).toBe(v));
  it.each(EVIL)("rejects %j", (v) => expect(safeNext(v)).toBeNull());
  it("rejects missing values", () => {
    expect(safeNext(null)).toBeNull();
    expect(safeNext(undefined)).toBeNull();
  });
});

describe("withNext", () => {
  it("adds an encoded next, or leaves the path alone", () => {
    expect(withNext("/enrol", null)).toBe("/enrol");
    expect(withNext("/enrol", "/oauth/authorize?a=1&b=2")).toBe(
      "/enrol?next=%2Foauth%2Fauthorize%3Fa%3D1%26b%3D2",
    );
  });
});

describe("nextFromLocation", () => {
  afterEach(() => history.replaceState(null, "", "/"));
  it("reads and validates the address bar", () => {
    history.replaceState(null, "", `/login?next=${encodeURIComponent(GOOD[0] as string)}`);
    expect(nextFromLocation()).toBe(GOOD[0]);
    history.replaceState(null, "", "/login?next=%2F%2Fevil.example");
    expect(nextFromLocation()).toBeNull();
    history.replaceState(null, "", "/login");
    expect(nextFromLocation()).toBeNull();
  });
});
