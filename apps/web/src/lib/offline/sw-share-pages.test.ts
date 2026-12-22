// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from "vitest";

type Matcher = (ctx: {
  url: URL;
  request: { method: string; mode: string; headers: Headers };
}) => boolean;
const matchers: Matcher[] = [];
let navigationOptions: { denylist?: RegExp[] } | null = null;

vi.mock("workbox-routing", () => ({
  registerRoute: (m: unknown) => {
    if (typeof m === "function") matchers.push(m as Matcher);
  },
  NavigationRoute: class {
    constructor(_handler: unknown, opts: { denylist?: RegExp[] }) {
      navigationOptions = opts;
    }
  },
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
    // a newer build is waiting: the "network first for page loads" route is then live for navigations
    registration: { waiting: {} },
    location: { origin: "https://sb.example" },
  });
  await import("../../service-worker");
});

const navigation = (path: string) => ({
  url: new URL(path, "https://sb.example"),
  request: { method: "GET", mode: "navigate", headers: new Headers() },
});

describe("service worker and shared clip pages (/s/...)", () => {
  it("the offline app-shell fallback does not cover /s/ pages", () => {
    const deny = navigationOptions?.denylist ?? [];
    expect(deny.length).toBeGreaterThan(0);
    const denied = (path: string) => deny.some((re) => re.test(path));
    expect(denied("/s/abcDEF123_-abcDEF123_-a")).toBe(true);
    expect(denied("/s/abc/audio")).toBe(true);
    expect(denied("/s/abc/cover")).toBe(true);
    // the app's own routes that merely start with an s are still the app
    for (const path of ["/search", "/sermons", "/sermons/s1", "/setup", "/"]) {
      expect(denied(path), path).toBe(false);
    }
  });

  it("no worker route takes a navigation to /s/ (the server renders that page)", () => {
    expect(matchers.some((m) => m(navigation("/s/abcDEF123_-abcDEF123_-a")))).toBe(false);
  });

  it("the same routes still take an app page navigation, so the check above means something", () => {
    expect(matchers.some((m) => m(navigation("/sermons")))).toBe(true);
  });
});
