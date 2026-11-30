import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  requestsConfig: vi.fn(),
  requests: vi.fn(),
  cancelRequest: vi.fn(),
  deleteRequest: vi.fn(),
  playAlbumFrom: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));
vi.mock("$lib/music/play", () => ({
  playAlbumFrom: (...a: unknown[]) => h.playAlbumFrom(...a),
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { readSeen, requestsStore } from "$lib/requests/store.svelte";
import { cfg, req } from "$lib/testing/request-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

const list = (...r: ReturnType<typeof req>[]) => ({ requests: r, nextCursor: null });

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
  localStorage.clear();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", username: "u1", isAdmin: false, libraries: [] } as never;
  h.requestsConfig.mockResolvedValue(cfg());
  h.requests.mockResolvedValue(list());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("My requests", () => {
  it("says so when there is nothing yet, and links to request search", async () => {
    render(Page);
    expect(await screen.findByText("You haven't asked for any albums yet.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Request an album" })).toHaveAttribute(
      "href",
      "/music/requests/new",
    );
    expect(h.requests).toHaveBeenCalledWith({ mine: true, limit: 50 });
  });

  const lines: [Parameters<typeof req>[0], string][] = [
    [{ status: "pending_approval" }, "Waiting for approval"],
    [{ status: "rejected", reason: "Already have it" }, "Not approved: Already have it"],
    [{ status: "sent" }, "Looking for it"],
    [{ status: "downloading", progress: 0.42 }, "Downloading · 42%"],
    [{ status: "imported" }, "Almost ready"],
    [{ status: "available", itemId: "al1" }, "Ready"],
    [{ status: "stalled" }, "Not found yet. Still watching for it"],
    [{ status: "failed" }, "Couldn't request this. An admin has been told"],
    [{ status: "cancelled" }, "Cancelled"],
  ];
  for (const [over, text] of lines) {
    it(`shows "${text}" for ${over?.status}`, async () => {
      h.requests.mockResolvedValue(list(req(over)));
      render(Page);
      expect(await screen.findByText(text, { selector: ".st" })).toBeInTheDocument();
    });
  }

  it("a ready album has Play and Open album buttons", async () => {
    h.requests.mockResolvedValue(list(req({ status: "available", itemId: "al1" })));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Play" }));
    expect(h.playAlbumFrom).toHaveBeenCalledWith("al1", null);
    expect(screen.getByRole("link", { name: "Open album" })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
  });

  it("cancels a request that is waiting for approval", async () => {
    h.requests.mockResolvedValue(list(req({ status: "pending_approval" })));
    h.cancelRequest.mockResolvedValue(req({ status: "cancelled" }));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Cancel request" }));
    expect(h.cancelRequest).toHaveBeenCalledWith("r1");
    expect(await screen.findByText("Cancelled", { selector: ".st" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel request" })).toBeNull();
    expect(toast.items[0]?.text).toBe("Request cancelled");
  });

  it("offers no cancel once it has been sent, or for a request they only follow", async () => {
    h.requests.mockResolvedValue(
      list(
        req({ id: "a", status: "sent" }),
        req({ id: "b", status: "pending_approval", mine: false }),
      ),
    );
    render(Page);
    await screen.findByText("Looking for it");
    expect(screen.queryByRole("button", { name: "Cancel request" })).toBeNull();
    expect(screen.getByText("You're following this request.")).toBeInTheDocument();
  });

  it("deletes a finished request after confirming, and drops the row", async () => {
    h.requests.mockResolvedValue(list(req({ id: "a", status: "rejected" })));
    h.deleteRequest.mockResolvedValue(undefined);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(h.deleteRequest).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Delete request" }));
    expect(h.deleteRequest).toHaveBeenCalledWith("a");
    await waitFor(() => expect(screen.queryByText("Not approved")).toBeNull());
    expect(toast.items[0]?.text).toBe("Request deleted");
  });

  it("offers no delete while in flight, or on a request they only follow", async () => {
    h.requests.mockResolvedValue(
      list(
        req({ id: "a", status: "sent" }),
        req({ id: "b", status: "available", mine: false, itemId: "al2" }),
      ),
    );
    render(Page);
    await screen.findByText("Looking for it");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("marks the page as seen so the ready badge clears", async () => {
    requestsStore.availableCount = 3;
    render(Page);
    await screen.findByText("You haven't asked for any albums yet.");
    expect(readSeen("u1")).toBeGreaterThan(0);
    expect(requestsStore.availableCount).toBe(0);
  });

  it("shows more when the list has another page", async () => {
    h.requests.mockResolvedValueOnce({ requests: [req({ id: "a" })], nextCursor: "c1" });
    h.requests.mockResolvedValueOnce(list(req({ id: "b", title: "Second" })));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Second", { selector: ".t" })).toBeInTheDocument();
    expect(h.requests).toHaveBeenLastCalledWith({ mine: true, limit: 50, cursor: "c1" });
  });

  it("says requests aren't available when Lidarr is off", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    render(Page);
    expect(
      await screen.findByText("Album requests aren't available right now."),
    ).toBeInTheDocument();
    expect(h.requests).not.toHaveBeenCalled();
  });

  it("still lists what they asked for after losing the right to ask, without a request link", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false }));
    h.requests.mockResolvedValue(list(req({ status: "sent" })));
    render(Page);
    expect(await screen.findByText("Looking for it")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Request an album" })).toBeNull();
  });

  it("shows a plain error with Try again when the list fails", async () => {
    h.requests.mockRejectedValueOnce(
      new ApiError({ kind: "http", status: 503, code: "lidarr_unavailable" }),
    );
    h.requests.mockResolvedValueOnce(list(req()));
    render(Page);
    expect(
      await screen.findByText("Requests are unavailable right now. Try again later."),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Looking for it")).toBeInTheDocument();
  });
});

describe("Polling", () => {
  it("refreshes every 30 s while a request is in flight", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.requests.mockResolvedValue(list(req({ status: "downloading", progress: 0.1 })));
    render(Page);
    await screen.findByText("Downloading · 10%");
    h.requests.mockResolvedValue(list(req({ status: "downloading", progress: 0.5 })));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByText("Downloading · 50%")).toBeInTheDocument();
    h.requests.mockResolvedValue(list(req({ status: "available", itemId: "al1" })));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByRole("button", { name: "Play" })).toBeInTheDocument();
  });

  it("stops polling once nothing is in flight", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.requests.mockResolvedValue(list(req({ status: "available", itemId: "al1" })));
    render(Page);
    await screen.findByText("Ready", { selector: ".st" });
    const calls = h.requests.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(h.requests.mock.calls.length).toBe(calls);
  });

  it("does not poll for finished or problem rows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.requests.mockResolvedValue(
      list(req({ status: "failed" }), req({ id: "b", status: "rejected" })),
    );
    render(Page);
    await screen.findByText("Couldn't request this. An admin has been told");
    const calls = h.requests.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(h.requests.mock.calls.length).toBe(calls);
    expect(within(document.body).queryByText("Loading…")).toBeNull();
  });

  it("keeps what is on screen when a background refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.requests.mockResolvedValueOnce(list(req({ status: "sent" })));
    render(Page);
    await screen.findByText("Looking for it");
    h.requests.mockRejectedValue(new Error("blip"));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    await waitFor(() => expect(h.requests.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByText("Looking for it")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
