import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const { home } = vi.hoisted(() => ({ home: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { home },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
const mdl = vi.hoisted(() => ({
  completed: [] as unknown[],
  isDownloaded: () => false,
}));
vi.mock("$lib/offline/music-downloads.svelte", () => ({ musicDownloads: mdl }));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById: vi.fn(), openFull: vi.fn() },
}));

import { session } from "$lib/auth/session.svelte";
import { album } from "$lib/testing/music-fixtures";
import Home from "./+page.svelte";

const bookLib = { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true };
const musicLib = { id: "l2", name: "Music", kind: "music", role: "listener", canDownload: true };

const book = (id: string, title: string) => ({
  id,
  libraryId: "l1",
  kind: "book" as const,
  title,
  subtitle: null,
  authors: [{ id: "a", name: "Homer" }],
  narrators: [],
  series: [],
  durationMs: 10_000_000,
  coverHash: null,
  addedAt: 5,
  progress: null,
});
const {
  tracks: _t,
  discCount: _d,
  sizeBytes: _s,
  canDownload: _c,
  ...nocturnes
} = album("al1", [], {
  title: "Nocturnes",
  albumArtist: { id: "ch", name: "Chopin" },
  addedAt: 9,
});

const response = {
  continueListening: [
    {
      ...book("b1", "Dracula"),
      progress: { positionMs: 5_000_000, durationMs: 10_000_000, isFinished: false, updatedAt: 5 },
    },
  ],
  recentlyAdded: [nocturnes, book("b2", "The Odyssey")],
  shortcuts: [
    { kind: "album", id: "al1", title: "Nocturnes", coverHash: null },
    { kind: "playlist", id: "p1", title: "Road trip", coverHash: null },
    { kind: "book", id: "b1", title: "Dracula", coverHash: null },
  ],
};

beforeEach(() => {
  home.mockReset();
  mdl.completed = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = {
    username: "lee",
    displayName: "Lee",
    libraries: [bookLib, musicLib],
  } as never;
});

describe("Home with music", () => {
  it("shows the mixed Recently added row with kind labels and links", async () => {
    home.mockResolvedValue(response);
    render(Home);
    await screen.findByRole("heading", { name: "Recently added" });
    expect(screen.getByText("Album · Chopin")).toBeInTheDocument();
    expect(screen.getByText("Audiobook · Homer")).toBeInTheDocument();
    const links = screen.getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(links).toContain("/music/albums/al1");
    expect(links).toContain("/books/b2");
  });

  it("shows shortcut tiles with the fixed Recently added tile (Downloaded only when something is)", async () => {
    home.mockResolvedValue(response);
    render(Home);
    const tiles = within(await screen.findByRole("list", { name: "Shortcuts" }));
    expect(tiles.getByRole("link", { name: /Nocturnes/ })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
    expect(tiles.getByRole("link", { name: /Road trip/ })).toHaveAttribute(
      "href",
      "/music/playlists/p1",
    );
    expect(tiles.getByRole("link", { name: /Dracula/ })).toHaveAttribute("href", "/books/b1");
    expect(tiles.getByRole("link", { name: /Recently added/ })).toHaveAttribute(
      "href",
      "/music?tab=albums",
    );
    expect(tiles.queryByRole("link", { name: /Downloaded/ })).toBeNull();
  });

  it("shows a playlist's chosen cover art and the Liked Songs heart on shortcut tiles", async () => {
    home.mockResolvedValue({
      ...response,
      shortcuts: [
        { kind: "playlist", id: "p2", title: "Sleep", coverHash: "h1", coverAlbumId: "al9" },
        { kind: "liked", id: "liked", title: "Liked Songs", coverHash: null },
      ],
    });
    render(Home);
    const tiles = within(await screen.findByRole("list", { name: "Shortcuts" }));
    const sleep = tiles.getByRole("link", { name: /Sleep/ });
    expect(sleep.querySelector("img")?.getAttribute("src")).toContain("/api/items/al9/cover");
    const liked = tiles.getByRole("link", { name: /Liked Songs/ });
    expect(liked.querySelector(".tile.heart")).not.toBeNull();
  });

  it("adds the Downloaded tile when music is downloaded", async () => {
    mdl.completed = [{ kind: "album", snapshot: nocturnes }];
    home.mockResolvedValue(response);
    render(Home);
    const tiles = within(await screen.findByRole("list", { name: "Shortcuts" }));
    expect(tiles.getByRole("link", { name: /Downloaded/ })).toHaveAttribute(
      "href",
      "/library/downloads",
    );
  });

  it("Music chip hides books and book tiles; Books chip hides tiles and albums", async () => {
    home.mockResolvedValue(response);
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");

    await fireEvent.click(screen.getByRole("button", { name: "Music" }));
    expect(screen.queryByRole("heading", { name: "Continue listening" })).toBeNull();
    expect(screen.queryByText("Audiobook · Homer")).toBeNull();
    expect(screen.getByText("Album · Chopin")).toBeInTheDocument();
    const tiles = within(screen.getByRole("list", { name: "Shortcuts" }));
    expect(tiles.queryByRole("link", { name: /Dracula/ })).toBeNull();
    expect(tiles.getByRole("link", { name: /Road trip/ })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Books" }));
    expect(screen.getByRole("heading", { name: "Continue listening" })).toBeInTheDocument();
    expect(screen.queryByText("Album · Chopin")).toBeNull();
    expect(screen.getByText("Audiobook · Homer")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Shortcuts" })).toBeNull();
  });

  it("a user with only music libraries sees no book wording", async () => {
    session.me = { username: "lee", displayName: "Lee", libraries: [musicLib] } as never;
    home.mockResolvedValue({ continueListening: [], recentlyAdded: [nocturnes], shortcuts: [] });
    render(Home);
    await screen.findByRole("heading", { name: "Recently added" });
    expect(screen.queryByRole("heading", { name: "Continue listening" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Books" })).toBeNull();
    expect(screen.queryByText(/Audiobook/)).toBeNull();
  });

  it("offline shows downloaded albums and no server shortcuts", () => {
    session.onlineFlag = false;
    mdl.completed = [{ kind: "album", snapshot: nocturnes }];
    render(Home);
    expect(screen.getByText("Album · Chopin")).toBeInTheDocument();
    expect(home).not.toHaveBeenCalled();
  });
});

describe("Home default chip", () => {
  const chip = (name: string) => screen.findByRole("button", { name });
  it("opens on the chip saved in the account", async () => {
    home.mockResolvedValue(response);
    session.me = { ...session.me, preferences: { homeFilter: "music" } } as never;
    render(Home);
    expect(await chip("Music")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "false");
  });

  it("falls back to All when that chip is not offered, and lets the chips change the view", async () => {
    home.mockResolvedValue(response);
    session.me = { ...session.me, preferences: { homeFilter: "podcasts" } } as never;
    render(Home);
    expect(await chip("All")).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(screen.getByRole("button", { name: "Books" }));
    expect(screen.getByRole("button", { name: "Books" })).toHaveAttribute("aria-pressed", "true");
  });

  it("uses the offline snapshot when /api/me is unavailable", async () => {
    home.mockResolvedValue(response);
    const libs = (session.me as { libraries: unknown[] }).libraries;
    session.me = null;
    session.offlinePrefs = { homeFilter: "books" };
    session.onlineFlag = false;
    // offline without a session: no chips are shown, so nothing breaks
    render(Home);
    expect(session.prefs.homeFilter).toBe("books");
    session.offlinePrefs = {};
    session.onlineFlag = true;
    session.me = { libraries: libs } as never;
  });
});
