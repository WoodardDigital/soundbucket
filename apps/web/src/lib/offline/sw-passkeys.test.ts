// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";

// Passkey responses must never come from a cache: the GETs go to the network-only route and the
// POST / PATCH / DELETE ceremony calls are not intercepted at all.
type Matcher = (ctx: { url: URL; request: { method: string; headers: Headers } }) => boolean;
const routes: { match: Matcher; handler: unknown }[] = [];

class NetworkOnly {}
class CacheFirst {}

vi.mock("workbox-routing", () => ({
  registerRoute: (m: unknown, handler: unknown) => {
    if (typeof m === "function") routes.push({ match: m as Matcher, handler });
  },
  NavigationRoute: class {},
}));
vi.mock("workbox-precaching", () => ({
  precacheAndRoute: () => {},
  cleanupOutdatedCaches: () => {},
  createHandlerBoundToURL: () => () => {},
}));
vi.mock("workbox-strategies", () => ({ CacheFirst, NetworkOnly }));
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

const handlersFor = (method: string, path: string) =>
  routes
    .filter((r) =>
      r.match({
        url: new URL(path, "https://sb.example"),
        request: { method, headers: new Headers() },
      }),
    )
    .map((r) => r.handler);

describe("service worker and passkeys", () => {
  it("serves the passkey GETs (and /api/version, /api/me) from the network only", () => {
    for (const path of [
      "/api/version",
      "/api/me",
      "/api/me/passkeys",
      "/api/admin/users/u1/passkeys",
    ]) {
      const hs = handlersFor("GET", path);
      expect(hs.length, path).toBe(1);
      expect(hs[0], path).toBeInstanceOf(NetworkOnly);
    }
  });

  it("never intercepts the ceremony calls or changes", () => {
    for (const [method, path] of [
      ["POST", "/api/auth/passkey/options"],
      ["POST", "/api/auth/passkey/verify"],
      ["POST", "/api/me/passkeys/options"],
      ["POST", "/api/me/passkeys"],
      ["POST", "/api/me/passkeys/step-up"],
      ["PATCH", "/api/me/passkeys/p1"],
      ["DELETE", "/api/me/passkeys/p1"],
      ["DELETE", "/api/admin/users/u1/passkeys"],
      ["POST", "/api/oauth/consent"],
    ]) {
      expect(handlersFor(method, path), `${method} ${path}`).toEqual([]);
    }
  });
});
