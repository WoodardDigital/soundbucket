import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const { items } = vi.hoisted(() => ({ items: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: vi.fn(), replaceState: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { isDownloaded: () => false },
}));

import { bookSearches } from "$lib/search-cache";
import Search from "./+page.svelte";

function book(id: string, title: string) {
  return {
    id,
    libraryId: "l1",
    kind: "book" as const,
    title,
    subtitle: null,
    authors: [{ id: "a", name: "Jane Austen" }],
    narrators: [],
    series: [],
    durationMs: 3_600_000,
    coverHash: null,
    addedAt: 1,
    progress: null,
  };
}

beforeEach(() => {
  bookSearches.clear();
  items.mockReset();
  items.mockResolvedValue({ items: [book("b1", "Emma")], total: 1 });
});

describe("Search", () => {
  it("asks for a term and does not call the API until one is typed", async () => {
    render(Search);
    expect(screen.getByText(/Search your books/)).toBeInTheDocument();
    expect(items).not.toHaveBeenCalled();
  });

  it("debounces the query and lists results as links to the book", async () => {
    render(Search);
    const input = screen.getByLabelText("Search books");
    await fireEvent.input(input, { target: { value: "em" } });
    await fireEvent.input(input, { target: { value: "emma" } });
    const link = await screen.findByRole("link", { name: /Emma/ });
    expect(link).toHaveAttribute("href", "/books/b1");
    expect(items).toHaveBeenCalledTimes(1);
    expect(items.mock.calls[0]?.[0]).toEqual({ q: "emma", limit: 50, offset: 0, layout: "books" });
    expect(screen.getByText("1 result")).toBeInTheDocument();
  });

  it("says when nothing matches", async () => {
    items.mockResolvedValue({ items: [], total: 0 });
    render(Search);
    await fireEvent.input(screen.getByLabelText("Search books"), { target: { value: "zzz" } });
    expect(await screen.findByText('No books match "zzz".')).toBeInTheDocument();
  });

  it("shows an error when the search fails", async () => {
    items.mockRejectedValue(new Error("boom"));
    render(Search);
    await fireEvent.input(screen.getByLabelText("Search books"), { target: { value: "emma" } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't search."));
  });
});
