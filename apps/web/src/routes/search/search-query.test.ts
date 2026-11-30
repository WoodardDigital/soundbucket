import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  items: vi.fn(),
  replaceState: vi.fn(),
  url: { current: new URL("http://x/search") },
}));

vi.mock("$app/navigation", () => ({
  // The page writes ?q= with goto(url, { replace: true }).
  goto: (...a: unknown[]) => h.replaceState(...a),
}));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return h.url.current;
    },
    state: {},
    params: {},
  },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items: h.items },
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
  h.items.mockReset();
  h.items.mockResolvedValue({ items: [], total: 0 });
  h.replaceState.mockReset();
  // The real goto moves the browser URL and page.url follows it.
  h.replaceState.mockImplementation(async (u: URL, opts?: { replace?: boolean }) => {
    expect(opts?.replace).toBe(true);
    h.url.current = new URL(u);
  });
  h.url.current = new URL("http://x/search");
});
afterEach(cleanup);

describe("Search ?q=", () => {
  it("starts from the query in the URL and searches for it", async () => {
    h.url.current = new URL("http://x/search?q=emma");
    render(Search);
    expect(screen.getByLabelText("Search books")).toHaveValue("emma");
    await waitFor(() =>
      expect(h.items).toHaveBeenCalledWith(
        expect.objectContaining({ q: "emma" }),
        expect.anything(),
      ),
    );
  });

  it("stays empty and does not search without ?q=", () => {
    h.url.current = new URL("http://x/search");
    render(Search);
    expect(screen.getByLabelText("Search books")).toHaveValue("");
    expect(h.items).not.toHaveBeenCalled();
  });

  it("does not rewrite a URL that already holds the query", async () => {
    h.url.current = new URL("http://x/search?q=emma");
    render(Search);
    await waitFor(() => expect(h.items).toHaveBeenCalled());
    expect(h.replaceState).not.toHaveBeenCalled();
  });
});

describe("Search writes the query to the URL", () => {
  it("replaces the entry once the typing settles, not per keystroke", async () => {
    render(Search);
    const input = screen.getByLabelText("Search books");
    await fireEvent.input(input, { target: { value: "em" } });
    await fireEvent.input(input, { target: { value: "emma" } });
    expect(h.replaceState).not.toHaveBeenCalled();
    await waitFor(() => expect(h.replaceState).toHaveBeenCalledTimes(1));
    const url = h.replaceState.mock.calls[0]?.[0] as URL;
    expect(url.pathname).toBe("/search");
    expect(url.searchParams.get("q")).toBe("emma");
    // Typing is not overwritten by the URL echoing back.
    expect(input).toHaveValue("emma");
  });

  it("drops ?q= when the box is cleared", async () => {
    h.url.current = new URL("http://x/search?q=emma");
    render(Search);
    await fireEvent.input(screen.getByLabelText("Search books"), { target: { value: "" } });
    await waitFor(() => expect(h.replaceState).toHaveBeenCalledTimes(1));
    const url = h.replaceState.mock.calls[0]?.[0] as URL;
    expect(url.search).toBe("");
  });
});

describe("Search remembers results per term", () => {
  it("shows the last results for a term at once and refreshes them quietly", async () => {
    h.items.mockResolvedValueOnce({ items: [book("b1", "Emma")], total: 1 });
    h.url.current = new URL("http://x/search?q=emma");
    const first = render(Search);
    expect(await screen.findByText("1 result")).toBeInTheDocument();
    first.unmount();

    // Back from the book: the server is slow, the old results are already there.
    let release: (v: unknown) => void = () => {};
    h.items.mockReturnValueOnce(new Promise((r) => (release = r)));
    render(Search);
    expect(screen.getByText("1 result")).toBeInTheDocument();
    expect(screen.queryByText("Searching…")).not.toBeInTheDocument();
    release({ items: [book("b1", "Emma"), book("b2", "Emma Two")], total: 2 });
    expect(await screen.findByText("2 results")).toBeInTheDocument();
  });

  it("keeps the remembered results when the refresh fails", async () => {
    bookSearches.set("", "emma", { items: [book("b1", "Emma")], total: 1 });
    h.items.mockRejectedValue(new Error("boom"));
    h.url.current = new URL("http://x/search?q=emma");
    render(Search);
    await waitFor(() => expect(h.items).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("1 result")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
