import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  url: { current: new URL("http://x/music") },
  shuffleAll: vi.fn(),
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
vi.mock("$lib/music/play", () => ({ shuffleAll: (...a: unknown[]) => h.shuffleAll(...a) }));
vi.mock("$lib/music/OverviewTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/music/ArtistsTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/music/SongsTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));

import { session } from "$lib/auth/session.svelte";
import { theme } from "$lib/theme.svelte";
import { chrome } from "$lib/ui/chrome.svelte";
import Music from "./+page.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  h.url.current = new URL("http://x/music");
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", isAdmin: false, libraries: [], preferences: {} } as never;
  theme.adopt({ theme: "modern", scheme: "system" });
  chrome.tabs = [];
});
afterEach(cleanup);

describe("Music in the Modern theme", () => {
  it("keeps its own segmented tabs and has no Shuffle all button", () => {
    render(Music);
    expect(screen.getByRole("group", { name: "Music sections" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Shuffle all" })).toBeNull();
    expect(chrome.tabs).toEqual([]);
  });
});

describe("Music in the Classic theme", () => {
  beforeEach(() => theme.adopt({ theme: "classic", scheme: "light" }));

  it("hands the Overview / Playlists / Artists / Genres / Songs choice to the top bar", () => {
    h.url.current = new URL("http://x/music?tab=artists");
    render(Music);
    expect(screen.queryByRole("group", { name: "Music sections" })).toBeNull();
    expect(chrome.tabsLabel).toBe("Music sections");
    expect(chrome.tabs.map((t) => [t.label, t.href, t.active])).toEqual([
      ["Overview", "/music?tab=overview", false],
      ["Playlists", "/music?tab=playlists", false],
      ["Artists", "/music?tab=artists", true],
      ["Genres", "/music?tab=genres", false],
      ["Songs", "/music?tab=songs", false],
    ]);
  });

  it("clears the top bar's tabs when the page goes away", () => {
    const { unmount } = render(Music);
    expect(chrome.tabs).toHaveLength(5);
    unmount();
    expect(chrome.tabs).toEqual([]);
  });

  it("offers Shuffle all on the overview, wired to the shuffle action", async () => {
    render(Music);
    await fireEvent.click(screen.getByRole("button", { name: "Shuffle all" }));
    expect(h.shuffleAll).toHaveBeenCalledWith(null);
  });

  it("leaves end-of-page room for the button, only while it shows", () => {
    const { container, unmount } = render(Music);
    expect(container.querySelector(".music")).toHaveClass("fab-room");
    unmount();
    h.url.current = new URL("http://x/music?tab=songs");
    const again = render(Music);
    expect(again.container.querySelector(".music")).not.toHaveClass("fab-room");
  });

  it("has no Shuffle all on the other tabs", () => {
    h.url.current = new URL("http://x/music?tab=songs");
    render(Music);
    expect(screen.queryByRole("button", { name: "Shuffle all" })).toBeNull();
  });
});
