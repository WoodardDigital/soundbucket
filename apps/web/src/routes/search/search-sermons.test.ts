import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ items: vi.fn(), sermons: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: vi.fn(), replaceState: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items: h.items, sermons: h.sermons },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({ downloads: { isDownloaded: () => false } }));

import { session } from "$lib/auth/session.svelte";
import { bookSearches, sermonSearches } from "$lib/search-cache";
import { facets, sermon } from "$lib/testing/sermon-fixtures";
import Search from "./+page.svelte";

afterEach(cleanup);

const bookLib = { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true };
const sermonLib = {
  id: "l2",
  name: "Messages",
  kind: "sermon",
  bookLayout: "folders",
  role: "listener",
  canDownload: true,
};
const book = {
  id: "b1",
  libraryId: "l1",
  kind: "book" as const,
  title: "Grace Notes",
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
  sermonSearches.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", libraries: [bookLib, sermonLib] } as never;
  h.items.mockResolvedValue({ items: [book], total: 1 });
  h.sermons.mockResolvedValue({
    items: [sermon({ id: "s1", title: "Grace Abounds" })],
    total: 1,
    facets,
  });
});

const search = async (q: string) => {
  render(Search);
  await fireEvent.input(screen.getByLabelText(/Search/), { target: { value: q } });
};

describe("Search sermons group", () => {
  it("lists sermons in their own group, linked to /sermons, and books without them", async () => {
    await search("grace");
    const section = await screen.findByRole("region", { name: "Sermon results" });
    expect(h.sermons).toHaveBeenCalledWith({ q: "grace", limit: 20 }, expect.anything());
    expect(within(section).getByRole("link", { name: /Grace Abounds/ })).toHaveAttribute(
      "href",
      "/sermons/s1",
    );
    // books are asked for without sermons, and still show
    expect(h.items.mock.calls[0]?.[0]).toMatchObject({ layout: "books" });
    expect(screen.getByRole("link", { name: /Grace Notes/ })).toHaveAttribute("href", "/books/b1");
    expect(screen.getByRole("heading", { name: "Sermons" })).toBeInTheDocument();
  });

  it("shows only sermons when no book matches", async () => {
    h.items.mockResolvedValue({ items: [], total: 0 });
    await search("grace");
    expect(await screen.findByRole("region", { name: "Sermon results" })).toBeInTheDocument();
    expect(screen.queryByText(/No books match/)).toBeNull();
  });

  it("does not search sermons without access to a sermons library", async () => {
    session.me = { username: "lee", libraries: [bookLib] } as never;
    await search("grace");
    await screen.findByRole("link", { name: /Grace Notes/ });
    expect(h.sermons).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Sermon results" })).toBeNull();
  });

  it("keeps the book results when the sermon search fails", async () => {
    h.sermons.mockRejectedValue(new Error("boom"));
    await search("grace");
    expect(await screen.findByRole("link", { name: /Grace Notes/ })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Sermon results" })).toBeNull();
  });
});
