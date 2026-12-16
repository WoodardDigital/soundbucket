import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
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
import { sermonAsItem } from "$lib/sermons";
import { sermonDetail } from "$lib/testing/sermon-fixtures";
import Books from "./+page.svelte";

const book = {
  id: "b1",
  libraryId: "l-books",
  kind: "book" as const,
  title: "Emma",
  subtitle: null,
  authors: [{ id: "a", name: "Jane Austen" }],
  narrators: [],
  series: [],
  durationMs: 3_600_000,
  coverHash: null,
  addedAt: 1,
  progress: null,
};

/**
 * Pre-ship review. A sermon downloaded from /sermons/<id> is stored by the downloads manager as the
 * book-shaped item `sermonAsItem` makes. The Books list builds its Downloaded chip and its offline
 * view from every stored download, so this is where a sermon could show under Books.
 */
describe("Books never lists a downloaded sermon", () => {
  beforeEach(() => {
    items.mockReset();
    items.mockResolvedValue({ items: [book], total: 1 });
    session.me = {
      libraries: [
        { id: "l-books", name: "Books", kind: "book", role: "listener", canDownload: true },
        {
          id: "l-sermons",
          name: "Messages",
          kind: "sermon",
          bookLayout: "folders",
          role: "listener",
          canDownload: true,
        },
      ],
    } as never;
    session.networkFailed = false;
    session.onlineFlag = true;
    completed.list = [
      { itemId: "b1", detail: book },
      {
        itemId: "s1",
        detail: sermonAsItem(
          sermonDetail({ id: "s1", libraryId: "l-sermons", title: "Faith Alone" }),
        ),
      },
    ];
  });

  it("under the Downloaded chip", async () => {
    render(Books);
    await screen.findByRole("link", { name: /Emma/ });
    await fireEvent.click(screen.getByRole("button", { name: "Downloaded" }));
    expect(await screen.findByRole("link", { name: /Emma/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Faith Alone/ })).toBeNull();
  });

  it("offline", async () => {
    session.onlineFlag = false;
    render(Books);
    expect(await screen.findByRole("link", { name: /Emma/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Faith Alone/ })).toBeNull();
  });
});
