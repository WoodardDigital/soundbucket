import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ items: vi.fn(), podcastSearch: vi.fn(), loadEpisodeById: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: vi.fn(), replaceState: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items: h.items, podcastSearch: h.podcastSearch },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({ downloads: { isDownloaded: () => false } }));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadEpisodeById: (...a: unknown[]) => h.loadEpisodeById(...a), openFull: vi.fn() },
}));

import { session } from "$lib/auth/session.svelte";
import { bookSearches, podcastSearches } from "$lib/search-cache";
import { episode, podcastLib, show } from "$lib/testing/podcast-fixtures";
import Search from "./+page.svelte";

afterEach(cleanup);

const book = {
  id: "b1",
  libraryId: "l1",
  kind: "book" as const,
  title: "Field Guide",
  subtitle: null,
  authors: [{ id: "a", name: "Jane" }],
  narrators: [],
  series: [],
  durationMs: 3_600_000,
  coverHash: null,
  addedAt: 1,
  progress: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  bookSearches.clear();
  podcastSearches.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", libraries: [podcastLib()] } as never;
  h.items.mockResolvedValue({ items: [book], total: 1 });
  h.podcastSearch.mockResolvedValue({
    podcasts: [show({ id: "p1", title: "Field Notes", author: "Ann" })],
    episodes: [episode({ id: "e1", title: "Field recording tips", podcastTitle: "Field Notes" })],
  });
});

const search = async (q: string) => {
  render(Search);
  await fireEvent.input(screen.getByLabelText(/Search/), { target: { value: q } });
};

describe("Search podcasts section", () => {
  it("adds a Podcasts section with shows and episodes beside the books", async () => {
    await search("field");
    const section = await screen.findByRole("region", { name: "Podcast results" });
    expect(h.podcastSearch).toHaveBeenCalledWith("field", 6, expect.anything());
    expect(within(section).getByRole("link", { name: /Field Notes/ })).toHaveAttribute(
      "href",
      "/podcasts/p1",
    );
    expect(within(section).getByText("Podcast · Ann")).toBeInTheDocument();
    const ep = within(section).getByRole("button", { name: /Field recording tips/ });
    await fireEvent.click(ep);
    expect(h.loadEpisodeById).toHaveBeenCalledWith("e1", { autoplay: true });
    // the book results are still there
    expect(await screen.findByRole("link", { name: /Field Guide/ })).toHaveAttribute(
      "href",
      "/books/b1",
    );
  });

  it("does not ask for podcast results when the user has no podcast library", async () => {
    session.me = { username: "lee", libraries: [] } as never;
    await search("field");
    await screen.findByRole("link", { name: /Field Guide/ });
    expect(h.podcastSearch).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Podcast results" })).toBeNull();
  });

  it("podcast results alone still show when no book matches", async () => {
    h.items.mockResolvedValue({ items: [], total: 0 });
    await search("field");
    expect(await screen.findByRole("region", { name: "Podcast results" })).toBeInTheDocument();
    expect(screen.queryByText(/No books match/)).toBeNull();
  });

  it("a failing podcast search never blocks the book results", async () => {
    h.podcastSearch.mockRejectedValue(new Error("boom"));
    await search("field");
    expect(await screen.findByRole("link", { name: /Field Guide/ })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Podcast results" })).toBeNull();
  });
});
