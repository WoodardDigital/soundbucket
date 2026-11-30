import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const { items, completed } = vi.hoisted(() => ({
  items: vi.fn(),
  completed: { list: [] as unknown[] },
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: {
    get completed() {
      return completed.list;
    },
    isDownloaded: (id: string) =>
      completed.list.some((r) => (r as { itemId: string }).itemId === id),
  },
}));

import { session } from "$lib/auth/session.svelte";
import Books from "./+page.svelte";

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
  try {
    localStorage.removeItem("sb.books.view");
  } catch {
    // jsdom without storage
  }
  items.mockReset();
  items.mockResolvedValue({ items: [book("b1", "Emma")], total: 1 });
  completed.list = [];
  session.me = {
    libraries: [{ id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true }],
  } as never;
  session.networkFailed = false;
  session.onlineFlag = true;
});

describe("Books", () => {
  it("fetches the first page with the default sort", async () => {
    render(Books);
    await screen.findByRole("link", { name: /Emma/ });
    expect(items.mock.calls[0]?.[0]).toEqual({
      limit: 50,
      offset: 0,
      sort: "added",
      order: "desc",
    });
    expect(screen.queryByRole("button", { name: /Switch library/ })).toBeNull();
  });

  it("debounces search into q", async () => {
    render(Books);
    await screen.findByRole("link", { name: /Emma/ });
    const input = screen.getByLabelText("Search books");
    await fireEvent.input(input, { target: { value: "em" } });
    await fireEvent.input(input, { target: { value: "emma" } });
    expect(items.mock.calls.some((c) => c[0].q)).toBe(false);
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].q).toBe("emma"));
    expect(items.mock.calls.filter((c) => c[0].q).length).toBe(1);
  });

  it("sends status and sort to the API", async () => {
    render(Books);
    await screen.findByRole("link", { name: /Emma/ });
    await fireEvent.click(screen.getByRole("button", { name: "In progress" }));
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].status).toBe("inprogress"));
    expect(screen.getByRole("button", { name: "In progress" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "title" } });
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].sort).toBe("title"));
    expect(items.mock.calls.at(-1)?.[0].order).toBe("asc");
  });

  it("Downloaded chip is client-side", async () => {
    completed.list = [{ itemId: "d1", detail: book("d1", "Persuasion") }];
    render(Books);
    await screen.findByRole("link", { name: /Emma/ });
    const calls = items.mock.calls.length;
    await fireEvent.click(screen.getByRole("button", { name: "Downloaded" }));
    expect(await screen.findByRole("link", { name: /Persuasion/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Emma/ })).toBeNull();
    expect(items.mock.calls.length).toBe(calls);
  });

  it("switches to the series view, grouped by series with No series last", async () => {
    const withSeries = (id: string, title: string, name: string, seq: string) => ({
      ...book(id, title),
      series: [{ id: `s-${name}`, name, sequence: seq }],
    });
    items.mockResolvedValue({
      items: [
        book("s1", "Standalone"),
        withSeries("o2", "Land of Oz", "Oz", "2"),
        withSeries("o1", "Wizard of Oz", "Oz", "1"),
      ],
      total: 3,
    });
    render(Books);
    await screen.findByRole("link", { name: /Standalone/ });
    const gridBtn = screen.getByRole("button", { name: "Grid view" });
    expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(screen.getByRole("button", { name: "Series view" }));
    expect(screen.getByRole("button", { name: "Series view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const heads = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(heads).toEqual(["Oz", "No series"]);
    const links = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(links).toEqual(["/books/o1", "/books/o2", "/books/s1"]);
    await fireEvent.click(screen.getByRole("button", { name: "Grid view" }));
    expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
  });

  it("shows the empty text", async () => {
    items.mockResolvedValue({ items: [], total: 0 });
    render(Books);
    expect(
      await screen.findByText("No books match. Try another filter or search."),
    ).toBeInTheDocument();
  });

  it("shows a library switcher with several book libraries", async () => {
    session.me = {
      libraries: [
        { id: "l1", name: "Fiction", kind: "book", role: "listener", canDownload: true },
        { id: "l2", name: "Non-fiction", kind: "book", role: "listener", canDownload: true },
      ],
    } as never;
    render(Books);
    await fireEvent.click(await screen.findByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Non-fiction" }));
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].library).toBe("l2"));
  });

  it("starts on the account's default library and still lets the switcher change the view", async () => {
    session.me = {
      libraries: [
        { id: "l1", name: "Fiction", kind: "book", role: "listener", canDownload: true },
        { id: "l2", name: "Non-fiction", kind: "book", role: "listener", canDownload: true },
      ],
      preferences: { booksLibrary: "l2" },
    } as never;
    render(Books);
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].library).toBe("l2"));
    await fireEvent.click(await screen.findByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "All libraries" }));
    await waitFor(() => expect(items.mock.calls.at(-1)?.[0].library).toBeUndefined());
  });

  it("falls back to All libraries when the default is gone or null", async () => {
    session.me = {
      libraries: [
        { id: "l1", name: "Fiction", kind: "book", role: "listener", canDownload: true },
        { id: "l2", name: "Non-fiction", kind: "book", role: "listener", canDownload: true },
      ],
      preferences: { booksLibrary: "deleted" },
    } as never;
    render(Books);
    await waitFor(() => expect(items).toHaveBeenCalled());
    expect(items.mock.calls[0]?.[0].library).toBeUndefined();
  });
});
