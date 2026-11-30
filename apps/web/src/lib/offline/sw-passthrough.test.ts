// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";

type Matcher = (ctx: { url: URL; request: { method: string; headers: Headers } }) => boolean;
const matchers: Matcher[] = [];

vi.mock("workbox-routing", () => ({
  registerRoute: (m: unknown) => {
    if (typeof m === "function") matchers.push(m as Matcher);
  },
  NavigationRoute: class {},
}));
vi.mock("workbox-precaching", () => ({
  precacheAndRoute: () => {},
  cleanupOutdatedCaches: () => {},
  createHandlerBoundToURL: () => () => {},
}));
vi.mock("workbox-strategies", () => ({ CacheFirst: class {}, NetworkOnly: class {} }));
vi.mock("$app/env", () => ({ version: "test" }));
vi.mock("$app/manifest", () => ({ assets: [], immutable: [] }));
vi.mock("./auto-download", () => ({ PERIODIC_TAG: "t", runAutoDownload: () => {} }));
vi.mock("./foreground", () => ({ networkGate: () => {} }));

beforeAll(async () => {
  vi.stubGlobal("self", {
    addEventListener: () => {},
    clients: { claim: () => {} },
    registration: {},
  });
  await import("../../service-worker");
});

const intercepts = (method: string, path: string, headers: Record<string, string> = {}) =>
  matchers.some((m) =>
    m({
      url: new URL(path, "https://sb.example"),
      request: { method, headers: new Headers(headers) },
    }),
  );

describe("service worker pass-through for uploads", () => {
  it("registers routes at all", () => {
    expect(matchers.length).toBeGreaterThan(0);
  });

  it("never intercepts non-GET requests", () => {
    for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
      for (const path of [
        "/api/uploads",
        "/api/uploads/u1/files/f1/parts/3",
        "/api/uploads/u1/complete",
        "/api/uploaded/groups/g1",
        "/api/libraries",
        "/api/admin/users/u1",
      ]) {
        expect(intercepts(method, path), `${method} ${path}`).toBe(false);
      }
    }
  });

  it("never intercepts anything under /api/uploads, GET included", () => {
    for (const path of [
      "/api/uploads",
      "/api/uploads?status=open",
      "/api/uploads/u1",
      "/api/uploads/u1/files/f1/parts/1",
    ]) {
      expect(intercepts("GET", path), path).toBe(false);
    }
  });

  it("never intercepts Google Drive routes, the OAuth return included (phase 6)", () => {
    for (const path of [
      "/api/drive/status",
      "/api/drive/connections",
      "/api/drive/connections/c1",
      "/api/drive/oauth/callback?state=x&code=y",
    ]) {
      expect(intercepts("GET", path), path).toBe(false);
    }
    // the library's Drive status is an ordinary read: network only, like other library routes
    expect(intercepts("GET", "/api/libraries/l1/drive")).toBe(true);
  });

  it("still handles ordinary API reads (network only) so the rule is specific", () => {
    expect(intercepts("GET", "/api/me")).toBe(true);
    expect(intercepts("GET", "/api/uploaded")).toBe(true);
  });
});
