import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sermon: vi.fn(),
  setPlayed: vi.fn(),
  status: { v: "none" as string },
  start: vi.fn(),
  record: vi.fn(),
  show: vi.fn(),
  load: vi.fn(),
  openFull: vi.fn(),
  snapshot: { v: undefined as unknown },
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({
  page: { params: { id: "s1" }, url: new URL("http://x/sermons/s1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sermon: h.sermon, setSermonPlayed: h.setPlayed },
}));
vi.mock("$lib/offline/foreground", () => ({
  DownloadError: class extends Error {
    kind = "quota";
  },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: {
    statusOf: () => h.status.v,
    progressOf: () => ({ bytesDone: 0, bytesTotal: 0, pct: 0 }),
    recordOf: () => h.snapshot.v,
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
    load: h.load,
    openFull: h.openFull,
    pause: vi.fn(),
  },
}));
vi.mock("$lib/sync-runtime.svelte", () => ({ syncRuntime: { recordProgress: h.record } }));
vi.mock("$lib/ui/toast.svelte", () => ({ toast: { show: h.show } }));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { progressStore } from "$lib/progress.svelte";
import { sermonDetail } from "$lib/testing/sermon-fixtures";
import Detail from "./+page.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  progressStore.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  h.status.v = "none";
  h.snapshot.v = undefined;
  h.sermon.mockResolvedValue(sermonDetail({ series: { id: "r1", name: "Romans", position: 2 } }));
  h.setPlayed.mockResolvedValue({
    positionMs: 2_400_000,
    durationMs: 2_400_000,
    played: true,
    updatedAt: 50,
  });
  h.record.mockResolvedValue(undefined);
  h.load.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("Sermon detail", () => {
  it("shows title, preacher, series with position, date and length, and nothing else", async () => {
    render(Detail);
    expect(await screen.findByRole("heading", { name: "Faith Alone" })).toBeInTheDocument();
    expect(h.sermon).toHaveBeenCalledWith("s1");
    expect(screen.getByText("Pastor Example")).toBeInTheDocument();
    expect(screen.getByText("Romans · Part 2")).toBeInTheDocument();
    expect(screen.getByText("Mar 10, 1985 · 40m")).toBeInTheDocument();
    expect(screen.getByText("Not started")).toBeInTheDocument();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByText("Bookmarks")).toBeNull();
  });

  it("plays through the player with the sermon as a book-shaped item and opens it", async () => {
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Play" }));
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    const [item, opts] = h.load.mock.calls[0] as [Record<string, unknown>, unknown];
    expect(item).toMatchObject({
      id: "s1",
      title: "Faith Alone",
      authors: [{ name: "Pastor Example" }],
    });
    expect(opts).toEqual({ autoplay: true });
    expect(h.openFull).toHaveBeenCalled();
  });

  it("offers Resume with progress when started", async () => {
    h.sermon.mockResolvedValue(
      sermonDetail({
        progress: { positionMs: 1_200_000, durationMs: 2_400_000, played: false, updatedAt: 5 },
      }),
    );
    render(Detail);
    expect(await screen.findByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Progress" })).toBeInTheDocument();
  });

  it("marks played through the sermon endpoint and updates the shared progress store", async () => {
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Mark played" }));
    await waitFor(() => expect(h.setPlayed).toHaveBeenCalledWith("s1", true));
    await waitFor(() => expect(progressStore.get("s1")?.isFinished).toBe(true));
    expect(h.show).toHaveBeenCalledWith("Marked as played");
    expect(await screen.findByRole("button", { name: "Mark unplayed" })).toBeInTheDocument();
    expect(screen.getByText("Played")).toBeInTheDocument();
  });

  it("marks unplayed a played sermon", async () => {
    h.sermon.mockResolvedValue(
      sermonDetail({
        progress: { positionMs: 2_400_000, durationMs: 2_400_000, played: true, updatedAt: 5 },
      }),
    );
    h.setPlayed.mockResolvedValue({
      positionMs: 0,
      durationMs: 2_400_000,
      played: false,
      updatedAt: 60,
    });
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Mark unplayed" }));
    await waitFor(() => expect(h.setPlayed).toHaveBeenCalledWith("s1", false));
    expect(h.show).toHaveBeenCalledWith("Marked as unplayed");
  });

  it("falls back to the offline progress queue when the server cannot be reached", async () => {
    h.setPlayed.mockRejectedValue(new ApiError({ kind: "network", message: "down" }));
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Mark played" }));
    await waitFor(() =>
      expect(h.record).toHaveBeenCalledWith("s1", {
        positionMs: 2_400_000,
        durationMs: 2_400_000,
        isFinished: true,
      }),
    );
    expect(h.show).toHaveBeenCalledWith("Marked as played");
  });

  it("says so when marking fails for another reason", async () => {
    h.setPlayed.mockRejectedValue(new Error("nope"));
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Mark played" }));
    await waitFor(() => expect(h.show).toHaveBeenCalledWith("Couldn't update. Try again."));
  });

  it("offers a download where downloads exist, and hides it where they do not", async () => {
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: /Download for offline/ }));
    expect(h.start).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }));
    cleanup();
    h.sermon.mockResolvedValue(sermonDetail({ canDownload: false }));
    render(Detail);
    await screen.findByRole("heading", { name: "Faith Alone" });
    expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
  });

  it("shows a downloaded sermon as downloaded", async () => {
    h.status.v = "complete";
    render(Detail);
    expect(await screen.findByText(/Downloaded ·/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove download" })).toBeInTheDocument();
  });

  it("says Sermon not found for a 404", async () => {
    h.sermon.mockRejectedValue(new ApiError({ kind: "http", status: 404, message: "nf" }));
    render(Detail);
    expect(await screen.findByRole("heading", { name: "Sermon not found" })).toBeInTheDocument();
  });

  it("offers a retry when loading fails", async () => {
    h.sermon.mockRejectedValueOnce(new ApiError({ kind: "http", status: 500, message: "x" }));
    render(Detail);
    await fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Faith Alone" })).toBeInTheDocument();
  });

  it("shows a downloaded snapshot offline, and says so when there is none", async () => {
    session.onlineFlag = false;
    render(Detail);
    expect(await screen.findByRole("heading", { name: "You're offline" })).toBeInTheDocument();
    expect(h.sermon).not.toHaveBeenCalled();
    cleanup();
    h.snapshot.v = {
      detail: {
        id: "s1",
        libraryId: "l1",
        kind: "book",
        title: "Faith Alone",
        subtitle: null,
        authors: [{ id: "p1", name: "Pastor Example" }],
        narrators: [],
        series: [],
        durationMs: 2_400_000,
        coverHash: null,
        addedAt: 1,
        publishYear: 1985,
        progress: null,
        description: null,
        language: null,
        isbn: null,
        asin: null,
        files: [],
        chapters: [],
        bookmarks: [],
        canDownload: true,
      },
    };
    render(Detail);
    expect(await screen.findByRole("heading", { name: "Faith Alone" })).toBeInTheDocument();
    expect(screen.getByText("Pastor Example")).toBeInTheDocument();
  });
});
