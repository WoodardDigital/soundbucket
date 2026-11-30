import { cleanup, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  url: { current: new URL("http://x/") },
}));

vi.mock("$app/navigation", () => ({
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return h.url.current;
    },
    params: {},
  },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { playlists: vi.fn(async () => ({ playlists: [] })) },
}));

import { session } from "$lib/auth/session.svelte";
import { theme } from "$lib/theme.svelte";
import Layout from "./+layout.svelte";

/** A window of `width` px for matchMedia (min-width queries and prefers-color-scheme). */
function windowOf(width: number) {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: q.includes("min-width") ? width >= Number(/(\d+)px/.exec(q)?.[1]) : true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const children = createRawSnippet(() => ({ render: () => "<p>page body</p>" }));

function mount(width: number, prefs: Record<string, unknown> = {}, isAdmin = false) {
  windowOf(width);
  session.status = "signed-in";
  session.me = {
    id: "",
    username: "levi",
    displayName: "Levi",
    isAdmin,
    libraries: [],
    preferences: prefs,
    uploads: { available: false },
  } as never;
  return render(Layout, { children });
}

beforeEach(() => {
  h.url.current = new URL("http://x/");
  session.onlineFlag = true;
  session.networkFailed = false;
  theme.adopt({ theme: "modern", scheme: "system" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** jsdom has no inert property, so Svelte may leave an expando instead of the attribute. */
const isInert = (el: HTMLElement) =>
  el.hasAttribute("inert") || (el as { inert?: boolean }).inert === true;
const mainNav = () => document.querySelector<HTMLElement>('nav[aria-label="Main"]');

describe("root layout, Modern theme", () => {
  it("phone: bottom tabs, no sidebar and no top bar", () => {
    mount(390);
    expect(mainNav()?.dataset.variant).toBe("tabs");
    expect(screen.queryByRole("button", { name: "Menu" })).toBeNull();
    expect(screen.getByText("page body")).toBeInTheDocument();
  });

  it("tablet: still the bottom tabs", () => {
    mount(900);
    expect(mainNav()?.dataset.variant).toBe("tabs");
  });

  it("desktop: the tabs become a left sidebar with the same five links", () => {
    mount(1280);
    const nav = mainNav();
    expect(nav?.dataset.variant).toBe("sidebar");
    expect(document.querySelectorAll('nav[aria-label="Main"]')).toHaveLength(1);
    const links = [...(nav?.querySelectorAll("a") ?? [])];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/",
      "/books",
      "/music",
      "/podcasts",
      "/library",
    ]);
    expect(links[0]).toHaveAttribute("aria-current", "page");
  });
});

describe("root layout, Admin tab (Modern theme)", () => {
  const hrefsOf = (nav: HTMLElement | null) =>
    [...(nav?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"));

  it("phone: server admins get a sixth bottom tab, Admin, after Library", () => {
    mount(390, {}, true);
    const nav = mainNav();
    expect(hrefsOf(nav)).toEqual(["/", "/books", "/music", "/podcasts", "/library", "/admin"]);
    expect(nav?.querySelector('a[href="/admin"]')).toHaveTextContent("Admin");
    expect(nav?.style.gridTemplateColumns).toContain("repeat(6");
  });

  it("phone: other users keep the five tabs and no Admin", () => {
    mount(390);
    expect(hrefsOf(mainNav())).not.toContain("/admin");
    expect(mainNav()?.querySelectorAll("a")).toHaveLength(5);
  });

  it("desktop: Admin sits in the sidebar after Library for admins only", () => {
    mount(1280, {}, true);
    expect(hrefsOf(mainNav())).toEqual([
      "/",
      "/books",
      "/music",
      "/podcasts",
      "/library",
      "/admin",
    ]);
    cleanup();
    mount(1280);
    expect(hrefsOf(mainNav())).not.toContain("/admin");
  });

  it("marks Admin as the current tab on /admin", () => {
    h.url.current = new URL("http://x/admin");
    mount(390, {}, true);
    expect(mainNav()?.querySelector('a[href="/admin"]')).toHaveAttribute("aria-current", "page");
  });
});

describe("root layout, Classic theme", () => {
  const prefs = { theme: "classic", classicScheme: "light" };

  it("phone: top bar and slide-over drawer, never the bottom tabs", () => {
    mount(390, prefs);
    expect(screen.getByRole("button", { name: "Menu" })).toBeInTheDocument();
    expect(mainNav()).toBeNull();
    expect(isInert(screen.getByLabelText("Main menu", { selector: "nav" }))).toBe(true);
  });

  it("desktop: the drawer is always visible and there is no menu button", () => {
    mount(1280, prefs);
    expect(screen.queryByRole("button", { name: "Menu" })).toBeNull();
    expect(mainNav()).toBeNull();
    expect(isInert(screen.getByLabelText("Main menu", { selector: "nav" }))).toBe(false);
  });
});
