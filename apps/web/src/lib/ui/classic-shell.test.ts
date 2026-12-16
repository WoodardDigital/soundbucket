import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  url: { current: new URL("http://x/") },
  playlists: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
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
  api: { playlists: h.playlists },
}));

import { session } from "$lib/auth/session.svelte";
import ChromeHarness from "$lib/testing/ChromeHarness.svelte";
import { chrome } from "./chrome.svelte";

function me(over: Record<string, unknown> = {}) {
  return {
    id: "u1",
    username: "levi",
    displayName: "Levi",
    isAdmin: false,
    libraries: [{ id: "m1", kind: "music" }],
    preferences: {},
    uploads: { available: false },
    ...over,
  } as never;
}

function playlist(id: string, name: string) {
  return { id, name, trackCount: 3 };
}

beforeEach(() => {
  h.goto.mockReset();
  h.playlists.mockReset();
  h.playlists.mockResolvedValue({ playlists: [playlist("p1", "Road trip")] });
  h.url.current = new URL("http://x/");
  chrome.tabs = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = me();
});
afterEach(cleanup);

const drawer = () => screen.getByLabelText("Main menu", { selector: "nav" });
/** jsdom has no inert property, so Svelte may leave an expando instead of the attribute. */
const isInert = (el: HTMLElement) =>
  el.hasAttribute("inert") || (el as { inert?: boolean }).inert === true;

describe("Classic drawer (slide-over)", () => {
  it("is closed until the menu button opens it", async () => {
    render(ChromeHarness);
    expect(isInert(drawer())).toBe(true);
    expect(screen.queryByRole("button", { name: "Close menu" })).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(isInert(drawer())).toBe(false);
    expect(screen.getByRole("button", { name: "Close menu" })).toBeInTheDocument();
  });

  it("moves focus in on open, and back to the menu button on Escape", async () => {
    render(ChromeHarness);
    const menu = screen.getByRole("button", { name: "Menu" });
    menu.focus();
    await fireEvent.click(menu);
    await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));

    await fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(isInert(drawer())).toBe(true));
    expect(menu).toHaveFocus();
  });

  it("closes from the scrim", async () => {
    render(ChromeHarness);
    await fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    await fireEvent.click(screen.getByRole("button", { name: "Close menu" }));
    expect(isInert(drawer())).toBe(true);
    expect(screen.queryByRole("button", { name: "Close menu" })).toBeNull();
  });

  it("closes when a link is followed", async () => {
    render(ChromeHarness);
    await fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const link = within(drawer()).getByRole("link", { name: "Music library" });
    link.addEventListener("click", (e) => e.preventDefault());
    await fireEvent.click(link);
    expect(isInert(drawer())).toBe(true);
  });

  it("keeps Tab inside while open", async () => {
    render(ChromeHarness);
    await fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const links = within(drawer()).getAllByRole("link");
    (links[links.length - 1] as HTMLElement).focus();
    await fireEvent.keyDown(links[links.length - 1] as HTMLElement, { key: "Tab" });
    expect(links[0]).toHaveFocus();
  });
});

describe("Classic drawer (persistent)", () => {
  it("is always visible, with no menu button or scrim", () => {
    render(ChromeHarness, { persistent: true });
    expect(isInert(drawer())).toBe(false);
    expect(screen.queryByRole("button", { name: "Menu" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close menu" })).toBeNull();
  });
});

describe("Classic drawer content", () => {
  it("links the sections, library, upload only when allowed, and settings", async () => {
    render(ChromeHarness, { persistent: true });
    const nav = within(drawer());
    const hrefs = (names: string[]) =>
      names.map((n) => nav.getByRole("link", { name: n }).getAttribute("href"));
    expect(hrefs(["Listen now", "Music library", "Audiobooks", "Podcasts"])).toEqual([
      "/",
      "/music",
      "/books",
      "/podcasts",
    ]);
    expect(hrefs(["Library", "Settings"])).toEqual(["/library", "/library/account"]);
    expect(nav.queryByRole("link", { name: "Upload" })).toBeNull();
  });

  it("shows Admin for server admins only, in the lower group before Settings", () => {
    session.me = me({ isAdmin: true });
    render(ChromeHarness, { persistent: true });
    const links = within(drawer()).getAllByRole("link");
    const names = links.map((a) => a.textContent?.trim());
    expect(names.slice(-3)).toEqual(["Library", "Admin", "Settings"]);
    expect(links.at(-2)).toHaveAttribute("href", "/admin");
    cleanup();
    session.me = me();
    render(ChromeHarness, { persistent: true });
    expect(within(drawer()).queryByRole("link", { name: "Admin" })).toBeNull();
  });

  it("shows Sermons only when a sermons library is accessible", () => {
    session.me = me({
      libraries: [
        { id: "b1", kind: "book", bookLayout: "folders" },
        { id: "b2", kind: "book" },
      ],
    });
    render(ChromeHarness, { persistent: true });
    expect(within(drawer()).queryByRole("link", { name: "Sermons" })).toBeNull();
    cleanup();
    session.me = me({ libraries: [{ id: "b3", kind: "sermon", bookLayout: "folders" }] });
    render(ChromeHarness, { persistent: true });
    expect(within(drawer()).getByRole("link", { name: "Sermons" })).toHaveAttribute(
      "href",
      "/sermons",
    );
  });

  it("marks Admin as the current section on /admin", () => {
    session.me = me({ isAdmin: true });
    h.url.current = new URL("http://x/admin");
    render(ChromeHarness, { persistent: true });
    expect(within(drawer()).getByRole("link", { name: "Admin" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows Upload when uploads are available", () => {
    session.me = me({
      isAdmin: true,
      uploads: { available: true, canCreateLibraries: true, libraries: [] },
    });
    render(ChromeHarness, { persistent: true });
    expect(within(drawer()).getByRole("link", { name: "Upload" })).toHaveAttribute(
      "href",
      "/library/upload",
    );
  });

  it("marks the current section with aria-current", () => {
    h.url.current = new URL("http://x/music?tab=songs");
    render(ChromeHarness, { persistent: true });
    const nav = within(drawer());
    expect(nav.getByRole("link", { name: "Music library" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(nav.getByRole("link", { name: "Listen now" })).not.toHaveAttribute("aria-current");
  });

  it("lists up to eight playlists as links", async () => {
    h.playlists.mockResolvedValue({
      playlists: Array.from({ length: 11 }, (_, i) => playlist(`p${i}`, `Mix ${i}`)),
    });
    render(ChromeHarness, { persistent: true });
    const nav = within(drawer());
    await waitFor(() => expect(nav.getByRole("link", { name: "Mix 0" })).toBeInTheDocument());
    expect(nav.getByRole("link", { name: "Mix 0" })).toHaveAttribute("href", "/music/playlists/p0");
    expect(nav.getByRole("link", { name: "Mix 7" })).toBeInTheDocument();
    expect(nav.queryByRole("link", { name: "Mix 8" })).toBeNull();
  });

  it("loads the playlists when the session finishes loading after the menu mounted", async () => {
    session.me = null;
    render(ChromeHarness, { persistent: true });
    await Promise.resolve();
    expect(h.playlists).not.toHaveBeenCalled();
    session.me = me();
    await waitFor(() =>
      expect(within(drawer()).getByRole("link", { name: "Road trip" })).toBeInTheDocument(),
    );
  });

  it("asks for no playlists when there is no music library", async () => {
    session.me = me({ libraries: [] });
    render(ChromeHarness, { persistent: true });
    await Promise.resolve();
    expect(h.playlists).not.toHaveBeenCalled();
  });
});

describe("Classic top bar", () => {
  it("titles the section and links the account avatar", () => {
    h.url.current = new URL("http://x/books/b1");
    render(ChromeHarness);
    expect(within(screen.getByRole("banner")).getByText("Audiobooks")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Account" })).toHaveAttribute(
      "href",
      "/library/account",
    );
  });

  it("titles the Admin section", () => {
    session.me = me({ isAdmin: true });
    h.url.current = new URL("http://x/admin");
    render(ChromeHarness);
    expect(within(screen.getByRole("banner")).getByText("Admin")).toBeInTheDocument();
  });

  it("goes to /search?q= when the search field is submitted", async () => {
    render(ChromeHarness);
    const field = screen.getByRole("searchbox", { name: "Search music, books and podcasts" });
    await fireEvent.input(field, { target: { value: "jazz piano" } });
    await fireEvent.submit(field.closest("form") as HTMLFormElement);
    expect(h.goto).toHaveBeenCalledWith("/search?q=jazz%20piano");
  });

  it("leaves its search out on /search, where the page has the real field", () => {
    h.url.current = new URL("http://x/search?q=emma");
    render(ChromeHarness);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("link", { name: "Search" })).toBeNull();
    expect(within(screen.getByRole("banner")).getByText("Search")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Account" })).toBeInTheDocument();
  });

  it("offers a plain search link for phones", () => {
    render(ChromeHarness);
    expect(screen.getByRole("link", { name: "Search" })).toHaveAttribute("href", "/search");
  });

  it("shows the section tabs a page registers, with the current one marked", () => {
    chrome.tabsLabel = "Music sections";
    chrome.tabs = [
      { id: "overview", label: "Overview", href: "/music?tab=overview", active: false },
      { id: "songs", label: "Songs", href: "/music?tab=songs", active: true },
    ];
    render(ChromeHarness);
    const tabs = screen.getByRole("navigation", { name: "Music sections" });
    expect(within(tabs).getByRole("link", { name: "Songs" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(tabs).getByRole("link", { name: "Overview" })).toHaveAttribute(
      "href",
      "/music?tab=overview",
    );
  });
});
