import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  home: vi.fn(),
  homeLayout: vi.fn(),
  putHomeLayout: vi.fn(),
  resetHomeLayout: vi.fn(),
  musicSearch: vi.fn(),
  items: vi.fn(),
  podcastSearch: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    home: h.home,
    homeLayout: h.homeLayout,
    putHomeLayout: h.putHomeLayout,
    resetHomeLayout: h.resetHomeLayout,
    musicSearch: h.musicSearch,
    items: h.items,
    podcastSearch: h.podcastSearch,
  },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById: vi.fn(), openFull: vi.fn() },
}));

import { defaultHomeLayout, type HomeLayout } from "@soundbucket/api";
import { session } from "$lib/auth/session.svelte";
import { homeLayout } from "$lib/home/store.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Home from "./+page.svelte";

afterEach(() => {
  cleanup();
  toast.items = [];
});

const lib = { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true };
const book = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id,
  libraryId: "l1",
  kind: "book" as const,
  title,
  subtitle: null,
  authors: [{ id: "a", name: "Author" }],
  narrators: [],
  series: [],
  durationMs: 10_000_000,
  coverHash: null,
  addedAt: 1,
  progress: null,
  ...over,
});
const card = (b: ReturnType<typeof book>) => ({
  ...b,
  type: "book",
  subtitle: "Author",
  coverId: null,
});

const resolved = (rows: unknown[]) => ({
  continueListening: [],
  recentlyAdded: [book("b1", "Emma")],
  shortcuts: [],
  newEpisodes: [],
  rows,
});

const stored = (layout: HomeLayout, isDefault = false) => ({ layout, isDefault, updatedAt: 5 });

beforeEach(() => {
  vi.clearAllMocks();
  homeLayout.loaded = false;
  homeLayout.layout = defaultHomeLayout();
  h.homeLayout.mockResolvedValue(stored(defaultHomeLayout(), true));
  h.putHomeLayout.mockImplementation(async (layout: HomeLayout) => stored(layout));
  h.resetHomeLayout.mockResolvedValue(undefined);
  h.musicSearch.mockResolvedValue({
    albums: [],
    artists: [],
    tracks: [],
    playlists: [],
    genres: [],
  });
  h.items.mockResolvedValue({ items: [], total: 0 });
  h.podcastSearch.mockResolvedValue({ podcasts: [], episodes: [] });
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", displayName: "Lee", libraries: [lib] } as never;
});

describe("Home rows", () => {
  it("draws the server's rows in order with their titles and limits applied", async () => {
    const b1 = book("b1", "Emma", {
      progress: { positionMs: 1000, durationMs: 10_000_000, isFinished: false, updatedAt: 9 },
    });
    h.home.mockResolvedValue(
      resolved([
        {
          id: "r-recent",
          kind: "recently_added",
          title: "Fresh books",
          items: [card(book("b2", "Mort"))],
        },
        { id: "r-books", kind: "continue_books", title: "Keep going", items: [card(b1)] },
        {
          id: "r-pins",
          kind: "pinned",
          title: "Favourites",
          items: [
            card(book("b3", "Dune")),
            {
              type: "album",
              id: "al1",
              title: "Abbey Road",
              subtitle: "The Beatles",
              coverHash: null,
              coverId: null,
            },
            { type: "liked", id: null, title: "Liked Songs", subtitle: "3 tracks" },
            { type: "view", id: null, view: "books_in_progress", title: "Books in progress" },
          ],
        },
      ]),
    );
    render(Home);
    const heads = await screen.findAllByRole("heading", { level: 2 });
    expect(heads.map((x) => x.textContent)).toEqual(["Fresh books", "Keep going", "Favourites"]);
    const pins = screen.getByRole("region", { name: "Favourites" });
    const links = within(pins).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/books/b3",
      "/music/albums/al1",
      "/music/liked",
      "/books?status=inprogress",
    ]);
    expect(within(pins).getByText("The Beatles")).toBeInTheDocument();
    // A hidden row is simply not in `rows`: nothing else is drawn.
    expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull();
  });

  it("falls back to today's Home when the server sent no rows", async () => {
    h.home.mockResolvedValue({
      continueListening: [],
      recentlyAdded: [book("b1", "Emma")],
      shortcuts: [],
      newEpisodes: [],
    });
    render(Home);
    expect(await screen.findByRole("heading", { name: "Recently added" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Emma/ })).toHaveAttribute("href", "/books/b1");
  });

  it("filters pinned items by the Books, Music and Podcasts chips", async () => {
    session.me = {
      username: "lee",
      displayName: "Lee",
      libraries: [lib, { ...lib, id: "m1", kind: "music" }],
    } as never;
    h.home.mockResolvedValue(
      resolved([
        {
          id: "p",
          kind: "pinned",
          title: "Mixed",
          items: [
            card(book("b3", "Dune")),
            { type: "album", id: "al1", title: "Abbey Road", coverHash: null },
          ],
        },
      ]),
    );
    render(Home);
    await screen.findByRole("region", { name: "Mixed" });
    await fireEvent.click(screen.getByRole("button", { name: "Music" }));
    expect(screen.getByRole("link", { name: "Abbey Road" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Dune/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Books" }));
    expect(screen.queryByRole("link", { name: "Abbey Road" })).toBeNull();
    expect(screen.getByRole("link", { name: /Dune/ })).toBeInTheDocument();
  });
});

describe("Customize Home", () => {
  async function openEditor() {
    h.home.mockResolvedValue(
      resolved([
        { id: "continue", kind: "continue", title: "Continue listening", items: [] },
        {
          id: "recently_added",
          kind: "recently_added",
          title: "Recently added",
          items: [card(book("b1", "Emma"))],
        },
      ]),
    );
    h.homeLayout.mockResolvedValue(
      stored({
        version: 1,
        rows: [
          { id: "continue", kind: "continue" },
          { id: "recently_added", kind: "recently_added" },
          { id: "p1", kind: "pinned", title: "Mine", pins: [{ type: "book", id: "b9" }] },
        ],
      }),
    );
    render(Home);
    await screen.findByRole("heading", { name: "Recently added" });
    await fireEvent.click(screen.getByRole("button", { name: "Customize Home" }));
    return screen.findByRole("dialog", { name: "Customize Home" });
  }

  it("reorders, hides, resizes and renames, then saves the layout", async () => {
    const dialog = await openEditor();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Move Recently added up" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Hide Continue listening" }));
    await fireEvent.click(
      within(dialog).getByRole("button", { name: "More items in Recently added" }),
    );
    const name = within(dialog).getByLabelText("Name of Mine");
    await fireEvent.input(name, { target: { value: "Weekend" } });
    await fireEvent.change(name);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.putHomeLayout).toHaveBeenCalled());
    expect(h.putHomeLayout).toHaveBeenCalledWith({
      version: 1,
      rows: [
        { id: "recently_added", kind: "recently_added", limit: 21 },
        { id: "continue", kind: "continue", hidden: true },
        { id: "p1", kind: "pinned", title: "Weekend", pins: [{ type: "book", id: "b9" }] },
      ],
    });
    // Home reloads after saving.
    await waitFor(() => expect(h.home).toHaveBeenCalledTimes(2));
  });

  it("adds a pinned row, a pick from search, removes a pin and deletes a row", async () => {
    h.items.mockResolvedValue({
      items: [book("b7", "Dune")],
      total: 1,
    });
    const dialog = await openEditor();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Add row" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: /Pinned row/ }));
    // Open the new row's pins and add a book found by search.
    const pinButtons = within(dialog).getAllByRole("button", { name: /^Pins \(/ });
    await fireEvent.click(pinButtons[pinButtons.length - 1] as HTMLElement);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Add Liked Songs" }));
    await fireEvent.input(within(dialog).getByLabelText("Search to add"), {
      target: { value: "dune" },
    });
    await fireEvent.click(await within(dialog).findByRole("button", { name: "Add Dune" }));
    expect(within(dialog).queryByRole("button", { name: "Add Dune" })).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "All rows" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Delete Mine" }));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.putHomeLayout).toHaveBeenCalled());
    const sent = h.putHomeLayout.mock.calls[0]?.[0] as HomeLayout;
    expect(sent.rows.map((r) => r.kind)).toEqual(["continue", "recently_added", "pinned"]);
    expect(sent.rows[2]?.pins).toEqual([{ type: "liked" }, { type: "book", id: "b7" }]);
  });

  it("resets to the default after a confirmation", async () => {
    const dialog = await openEditor();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Reset to default" }));
    expect(h.resetHomeLayout).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(h.resetHomeLayout).toHaveBeenCalled());
    expect(homeLayout.isDefault).toBe(true);
  });
});
