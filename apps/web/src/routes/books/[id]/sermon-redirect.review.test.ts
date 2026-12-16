import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  item: vi.fn(),
  sermon: vi.fn(),
  goto: vi.fn(),
  markGone: vi.fn(),
  record: { value: undefined as unknown },
}));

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
    statusOf: () => (h.record.value ? "downloaded" : "none"),
    progressOf: () => ({ bytesDone: 0, bytesTotal: 0, pct: 0 }),
    recordOf: () => h.record.value,
    isDownloaded: () => !!h.record.value,
    manager: { markGone: h.markGone },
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
import { sermonAsItem } from "$lib/sermons";
import { sermonDetail } from "$lib/testing/sermon-fixtures";
import Book from "./+page.svelte";

const notFound = () => new ApiError({ kind: "http", status: 404, message: "not found" });

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  // The server's real answer for a sermon id on the book route.
  h.item.mockRejectedValue(notFound());
  h.sermon.mockResolvedValue(sermonDetail());
});

/**
 * Pre-ship review. `/books/<sermon id>` is still linked from Home's "Jump back in" (the server
 * sends a sermon there as a book tile) and from saved links. When that sermon is downloaded, the
 * book page finds the stored copy before it ever asks whether the id is a sermon.
 */
describe("/books/<sermon id> for a downloaded sermon", () => {
  beforeEach(() => {
    h.record.value = {
      itemId: "s1",
      userId: "u1",
      gone: false,
      bytesTotal: 30_000_000,
      detail: sermonAsItem(sermonDetail()),
    };
  });

  it("redirects to /sermons/<id> like any other sermon", async () => {
    render(Book);
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/sermons/s1", { replaceState: true }));
  });

  it("does not flag the download as gone from the server: the sermon is still there", async () => {
    render(Book);
    await waitFor(() => expect(h.item).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(h.markGone).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Faith Alone" })).toBeNull();
  });
});
