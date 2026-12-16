import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({ item: vi.fn(), sermon: vi.fn(), goto: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$app/state", () => ({
  page: { params: { id: "s1" }, url: new URL("http://x/books/s1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { item: h.item, sermon: h.sermon },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: {
    statusOf: () => "none",
    progressOf: () => ({ bytesDone: 0, bytesTotal: 0, pct: 0 }),
    recordOf: () => undefined,
    manager: { markGone: vi.fn() },
  },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { item: null, playing: false, positionMs: 0, load: vi.fn(), openFull: vi.fn() },
}));
vi.mock("$lib/sync-runtime.svelte", () => ({
  bookmarkStore: { for: () => [], setAll: vi.fn() },
  syncRuntime: {},
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { sermonDetail } from "$lib/testing/sermon-fixtures";
import Book from "./+page.svelte";

const notFound = () => new ApiError({ kind: "http", status: 404, message: "not found" });

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  h.item.mockRejectedValue(notFound());
});

describe("/books/<sermon id>", () => {
  it("redirects to /sermons/<id>, replacing the history entry", async () => {
    h.sermon.mockResolvedValue(sermonDetail());
    render(Book);
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/sermons/s1", { replaceState: true }));
    expect(h.sermon).toHaveBeenCalledWith("s1");
    expect(screen.queryByRole("heading", { name: "Book not found" })).toBeNull();
  });

  it("still says Book not found for an id that is neither a book nor a sermon", async () => {
    h.sermon.mockRejectedValue(notFound());
    render(Book);
    expect(await screen.findByRole("heading", { name: "Book not found" })).toBeInTheDocument();
    expect(h.goto).not.toHaveBeenCalled();
  });

  it("does not look for a sermon when the book loads", async () => {
    h.item.mockResolvedValue({
      id: "s1",
      libraryId: "l1",
      kind: "book",
      title: "A Book",
      subtitle: null,
      authors: [],
      narrators: [],
      series: [],
      durationMs: 1000,
      coverHash: null,
      addedAt: 1,
      progress: null,
      description: null,
      publishYear: null,
      language: null,
      isbn: null,
      asin: null,
      files: [],
      chapters: [],
      bookmarks: [],
      canDownload: false,
    });
    render(Book);
    expect(await screen.findByRole("heading", { name: "A Book" })).toBeInTheDocument();
    expect(h.sermon).not.toHaveBeenCalled();
  });
});
