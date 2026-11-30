import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  item: vi.fn(),
  status: { v: "none" as string },
  prog: { v: { bytesDone: 0, bytesTotal: 0, pct: 0 } },
  bms: { v: [] as unknown[] },
  start: vi.fn(),
  deleteBookmark: vi.fn(),
  upsertBookmark: vi.fn(),
  show: vi.fn(),
  record: vi.fn(),
  homeLayout: vi.fn(),
  pin: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({
  page: { params: { id: "b1" }, url: new URL("http://x/books/b1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { item: h.item, homeLayout: h.homeLayout, pinToHome: h.pin },
}));
vi.mock("$lib/offline/foreground", () => ({
  DownloadError: class extends Error {
    kind = "quota";
  },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: {
    statusOf: () => h.status.v,
    progressOf: () => h.prog.v,
    recordOf: () => undefined,
    start: h.start,
    cancel: vi.fn(),
    remove: vi.fn(),
    manager: { markGone: vi.fn() },
  },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: {
    item: null,
    playing: false,
    positionMs: 0,
    load: vi.fn(),
    openFull: vi.fn(),
    pause: vi.fn(),
  },
}));
vi.mock("$lib/sync-runtime.svelte", () => ({
  bookmarkStore: { for: () => h.bms.v, setAll: (_: string, l: unknown[]) => (h.bms.v = l) },
  syncRuntime: {
    deleteBookmark: h.deleteBookmark,
    upsertBookmark: h.upsertBookmark,
    recordProgress: h.record,
  },
}));
vi.mock("$lib/ui/toast.svelte", () => ({ toast: { show: h.show } }));

import Detail from "./+page.svelte";

function detail(over: Record<string, unknown> = {}) {
  return {
    id: "b1",
    libraryId: "l1",
    kind: "book",
    title: "Pride and Prejudice",
    subtitle: null,
    authors: [{ id: "a", name: "Jane Austen" }],
    narrators: [{ id: "n", name: "Narrator" }],
    series: [],
    durationMs: 41_700_000,
    coverHash: null,
    addedAt: 1,
    progress: { positionMs: 25_800_000, durationMs: 41_700_000, isFinished: false, updatedAt: 9 },
    description: "A story.",
    publishYear: null,
    language: null,
    isbn: null,
    asin: null,
    files: [
      {
        id: "f",
        idx: 0,
        offsetMs: 0,
        durationMs: 41_700_000,
        size: 482_000_000,
        mime: null,
        codec: null,
        bitrate: null,
        downloadPath: "/x",
      },
    ],
    chapters: [
      { idx: 0, startMs: 0, endMs: 20_000_000, title: "Volume I" },
      { idx: 1, startMs: 20_000_000, endMs: 41_700_000, title: "Volume II" },
    ],
    bookmarks: [
      { id: "m1", itemId: "b1", positionMs: 1000, note: "The letter", createdAt: 1, updatedAt: 1 },
    ],
    canDownload: true,
    ...over,
  };
}

beforeEach(() => {
  h.item.mockReset();
  h.item.mockResolvedValue(detail());
  h.status.v = "none";
  h.prog.v = { bytesDone: 0, bytesTotal: 0, pct: 0 };
  h.bms.v = [];
  h.show.mockReset();
  h.deleteBookmark.mockReset();
  h.upsertBookmark.mockReset();
  h.record.mockReset();
  h.record.mockResolvedValue(undefined);
  h.homeLayout.mockReset();
  h.homeLayout.mockResolvedValue({
    layout: { version: 1, rows: [] },
    isDefault: true,
    updatedAt: null,
  });
  h.pin.mockReset();
  h.pin.mockResolvedValue({
    layout: { version: 1, rows: [{ id: "p", kind: "pinned", pins: [{ type: "book", id: "b1" }] }] },
    isDefault: false,
    updatedAt: 1,
  });
});

describe("Book detail", () => {
  it("shows header info, progress summary and Resume", async () => {
    render(Detail);
    expect(await screen.findByRole("heading", { name: "Pride and Prejudice" })).toBeInTheDocument();
    expect(screen.getByText("Jane Austen · read by Narrator")).toBeInTheDocument();
    expect(screen.getByText("11h 35m · 2 chapters")).toBeInTheDocument();
    expect(screen.getByText("62% · Chapter 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Resume/ })).toBeInTheDocument();
  });

  it("switches between Chapters and Bookmarks tabs, with arrow keys", async () => {
    render(Detail);
    await screen.findByRole("tab", { name: "Chapters" });
    expect(screen.getByText("Volume I")).toBeInTheDocument();
    const chapters = screen.getByRole("tab", { name: "Chapters" });
    await fireEvent.keyDown(chapters, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /Bookmarks/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("The letter")).toBeInTheDocument();
    expect(screen.queryByText("Volume I")).toBeNull();
  });

  it("deletes a bookmark with an undo toast that restores the same id", async () => {
    render(Detail);
    await fireEvent.click(await screen.findByRole("tab", { name: /Bookmarks/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Delete bookmark" }));
    expect(h.deleteBookmark).toHaveBeenCalledWith("b1", "m1");
    const opts = h.show.mock.calls[0]?.[1];
    expect(opts.action.label).toBe("Undo");
    opts.action.run();
    expect(h.upsertBookmark).toHaveBeenCalledWith("b1", "m1", 1000, "The letter", 1);
  });

  describe("mark as finished", () => {
    it("queues a finished write at the end of the book, then offers Mark as unfinished", async () => {
      render(Detail);
      await fireEvent.click(await screen.findByRole("button", { name: "Mark as finished" }));
      expect(h.record).toHaveBeenCalledWith("b1", {
        positionMs: 41_700_000,
        durationMs: 41_700_000,
        isFinished: true,
      });
      expect(h.show).toHaveBeenCalledWith("Marked as finished");
    });

    it("offers Mark as unfinished for a finished book and resets it", async () => {
      h.item.mockResolvedValue(
        detail({
          progress: {
            positionMs: 41_700_000,
            durationMs: 41_700_000,
            isFinished: true,
            updatedAt: 99,
          },
        }),
      );
      render(Detail);
      expect(await screen.findByText("Finished")).toBeInTheDocument();
      await fireEvent.click(screen.getByRole("button", { name: "Mark as unfinished" }));
      expect(h.record).toHaveBeenCalledWith("b1", {
        positionMs: 0,
        durationMs: 41_700_000,
        isFinished: false,
      });
    });
  });

  describe("mark as not started", () => {
    it("asks first, then queues a position 0, unfinished write and keeps bookmarks", async () => {
      render(Detail);
      await fireEvent.click(await screen.findByRole("button", { name: "Mark as not started" }));
      expect(h.record).not.toHaveBeenCalled();
      const dialog = await screen.findByRole("dialog", { name: "Mark as not started?" });
      expect(dialog).toHaveTextContent("bookmarks are kept");
      await fireEvent.click(within(dialog).getByRole("button", { name: "Mark as not started" }));
      expect(h.record).toHaveBeenCalledWith("b1", {
        positionMs: 0,
        durationMs: 41_700_000,
        isFinished: false,
      });
      expect(h.show).toHaveBeenCalledWith("Marked as not started");
      expect(h.deleteBookmark).not.toHaveBeenCalled();
    });

    it("is also offered for a finished book, and not for one that was never started", async () => {
      h.item.mockResolvedValue(
        detail({
          progress: {
            positionMs: 41_700_000,
            durationMs: 41_700_000,
            isFinished: true,
            updatedAt: 9,
          },
        }),
      );
      const first = render(Detail);
      expect(
        await screen.findByRole("button", { name: "Mark as not started" }),
      ).toBeInTheDocument();
      first.unmount();
      h.item.mockResolvedValue(detail({ progress: null, id: "b2" }));
      render(Detail);
      await screen.findByRole("heading", { name: "Pride and Prejudice" });
      expect(screen.queryByRole("button", { name: "Mark as not started" })).toBeNull();
    });
  });

  describe("pin to home", () => {
    it("pins the book and then offers Unpin", async () => {
      render(Detail);
      await fireEvent.click(await screen.findByRole("button", { name: "Pin to Home" }));
      await waitFor(() =>
        expect(h.pin).toHaveBeenCalledWith({ type: "book", id: "b1" }, undefined),
      );
      expect(await screen.findByRole("button", { name: "Unpin from Home" })).toBeInTheDocument();
      expect(h.show).toHaveBeenCalledWith("Pinned to Home");
    });
  });

  describe("download button", () => {
    it("offers Download for offline with size", async () => {
      render(Detail);
      expect(await screen.findByRole("button", { name: /Download for offline/ })).toHaveTextContent(
        "482 MB",
      );
    });
    it("shows live progress while downloading", async () => {
      h.status.v = "downloading";
      h.prog.v = { bytesDone: 100_000_000, bytesTotal: 482_000_000, pct: 21 };
      render(Detail);
      expect(await screen.findByText(/Downloading\s+21%/)).toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: "Download progress" })).toHaveAttribute(
        "aria-valuenow",
        "21",
      );
    });
    it("offers Remove download when complete", async () => {
      h.status.v = "complete";
      render(Detail);
      expect(await screen.findByRole("button", { name: "Remove download" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Download for offline/ })).toBeNull();
    });
    it("is hidden when canDownload is false", async () => {
      h.item.mockResolvedValue(detail({ canDownload: false }));
      render(Detail);
      await screen.findByRole("heading", { name: "Pride and Prejudice" });
      expect(screen.queryByRole("button", { name: /Download for offline/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Remove download" })).toBeNull();
    });
  });
});
