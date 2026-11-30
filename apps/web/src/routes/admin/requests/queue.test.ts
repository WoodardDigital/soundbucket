import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  requestsConfig: vi.fn(),
  requests: vi.fn(),
  approveRequest: vi.fn(),
  rejectRequest: vi.fn(),
  cancelRequest: vi.fn(),
  deleteRequest: vi.fn(),
  retryRequest: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { ApiError } from "$lib/api/client";
import { requestsStore } from "$lib/requests/store.svelte";
import { cfg, req } from "$lib/testing/request-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

const who = (n: string) => ({ id: `id-${n}`, username: n });
const page = (...r: ReturnType<typeof req>[]) => ({ requests: r, nextCursor: null });

/** Answers each status filter with the rows of that status. */
function serve(all: ReturnType<typeof req>[]) {
  h.requests.mockImplementation(async (q: { status?: string }) =>
    page(...all.filter((r) => r.status === q.status)),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
  toast.items = [];
  h.requestsConfig.mockResolvedValue(cfg({ canRequest: false, canApprove: true }));
  serve([
    req({ id: "a", title: "Alpha", status: "pending_approval", requester: who("ben") }),
    req({ id: "b", title: "Bravo", status: "pending_approval", requester: who("cy") }),
    req({ id: "c", title: "Charlie", status: "downloading", progress: 0.3, requester: who("ben") }),
    req({
      id: "d",
      title: "Delta",
      status: "failed",
      error: "Lidarr said no",
      requester: who("di"),
    }),
    req({ id: "e", title: "Echo", status: "stalled", requester: who("di") }),
    req({ id: "f", title: "Foxtrot", status: "available", itemId: "al1", requester: who("ed") }),
  ]);
});
afterEach(cleanup);

const titles = () => [...document.querySelectorAll(".card .t")].map((e) => e.textContent);

describe("Approval queue", () => {
  it("refuses people who cannot approve, without listing anything", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canApprove: false }));
    render(Page);
    expect(await screen.findByText("Only admins can open this area.")).toBeInTheDocument();
    expect(h.requests).not.toHaveBeenCalled();
  });

  it("opens on Waiting for approval with requester, album and age", async () => {
    render(Page);
    expect(await screen.findByRole("tab", { name: /Waiting for approval/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() => expect(titles()).toEqual(expect.arrayContaining(["Alpha", "Bravo"])));
    expect(screen.getByText(/ben ·/)).toBeInTheDocument();
    expect(screen.queryByText("Charlie")).toBeNull();
    expect(h.requests).toHaveBeenCalledWith({ status: "pending_approval", limit: 50 });
  });

  it("each tab shows its own statuses", async () => {
    render(Page);
    await screen.findByRole("tab", { name: /In progress/ });
    await fireEvent.click(screen.getByRole("tab", { name: "In progress" }));
    await waitFor(() => expect(titles()).toEqual(["Charlie"]));
    expect(screen.getByText("Downloading · 30%")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("tab", { name: "Problems" }));
    await waitFor(() => expect(titles().sort()).toEqual(["Delta", "Echo"]));
    expect(screen.getByText("Lidarr said no")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("tab", { name: "Done" }));
    await waitFor(() => expect(titles()).toEqual(["Foxtrot"]));
    expect(screen.getByRole("link", { name: "Open album" })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
  });

  it("shows a friendly line for an empty tab", async () => {
    serve([]);
    render(Page);
    expect(await screen.findByText("Nothing is waiting for approval.")).toBeInTheDocument();
  });

  it("approves one request and drops it from the list", async () => {
    h.approveRequest.mockResolvedValue(req({ id: "a", status: "sent" }));
    render(Page);
    const row = (await screen.findByText("Alpha", { selector: ".t" })).closest("li") as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
    expect(h.approveRequest).toHaveBeenCalledWith("a");
    await waitFor(() => expect(titles()).toEqual(["Bravo"]));
    expect(toast.items[0]?.text).toBe("Approved Alpha");
  });

  it("rejects with an optional reason", async () => {
    h.rejectRequest.mockResolvedValue(req({ id: "a", status: "rejected" }));
    render(Page);
    const row = (await screen.findByText("Alpha", { selector: ".t" })).closest("li") as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.input(within(dialog).getByLabelText("Reason"), {
      target: { value: "We have it on vinyl" },
    });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(h.rejectRequest).toHaveBeenCalledWith("a", "We have it on vinyl"));
    await waitFor(() => expect(titles()).toEqual(["Bravo"]));
  });

  it("rejects without a reason", async () => {
    h.rejectRequest.mockResolvedValue(req({ id: "a", status: "rejected" }));
    render(Page);
    const row = (await screen.findByText("Alpha", { selector: ".t" })).closest("li") as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(h.rejectRequest).toHaveBeenCalledWith("a", undefined));
  });

  it("retries a failed request, and says Search again for a stalled one", async () => {
    h.retryRequest.mockResolvedValue(req({ id: "d", status: "sent" }));
    render(Page);
    await screen.findByRole("tab", { name: "Problems" });
    await fireEvent.click(screen.getByRole("tab", { name: "Problems" }));
    const delta = (await screen.findByText("Delta", { selector: ".t" })).closest(
      "li",
    ) as HTMLElement;
    const echo = (await screen.findByText("Echo", { selector: ".t" })).closest("li") as HTMLElement;
    expect(within(echo).getByRole("button", { name: "Search again" })).toBeInTheDocument();
    await fireEvent.click(within(delta).getByRole("button", { name: "Retry" }));
    expect(h.retryRequest).toHaveBeenCalledWith("d");
    await waitFor(() => expect(titles()).toEqual(["Echo"]));
  });

  it("cancels a request in progress only after saying nothing is removed from Lidarr", async () => {
    h.cancelRequest.mockResolvedValue(req({ id: "c", status: "cancelled" }));
    render(Page);
    await screen.findByRole("tab", { name: "In progress" });
    await fireEvent.click(screen.getByRole("tab", { name: "In progress" }));
    const row = (await screen.findByText("Charlie", { selector: ".t" })).closest(
      "li",
    ) as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/does not remove anything from/)).toBeInTheDocument();
    expect(h.cancelRequest).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Cancel request" }));
    expect(h.cancelRequest).toHaveBeenCalledWith("c");
    await waitFor(() => expect(titles()).toEqual([]));
  });

  it("deletes a request in progress only after saying nothing is removed from Lidarr", async () => {
    h.deleteRequest.mockResolvedValue(undefined);
    render(Page);
    await screen.findByRole("tab", { name: "In progress" });
    await fireEvent.click(screen.getByRole("tab", { name: "In progress" }));
    const row = (await screen.findByText("Charlie", { selector: ".t" })).closest(
      "li",
    ) as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/does not remove anything from/)).toBeInTheDocument();
    expect(h.deleteRequest).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Delete request" }));
    expect(h.deleteRequest).toHaveBeenCalledWith("c");
    await waitFor(() => expect(titles()).toEqual([]));
    expect(toast.items[0]?.text).toBe("Request deleted");
  });

  it("tells you when an action fails and keeps the row", async () => {
    h.approveRequest.mockRejectedValue(
      new ApiError({ kind: "http", status: 503, code: "lidarr_unavailable" }),
    );
    render(Page);
    const row = (await screen.findByText("Alpha", { selector: ".t" })).closest("li") as HTMLElement;
    await fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(toast.items[0]?.text).toBe("Requests are unavailable right now. Try again later."),
    );
    expect(titles()).toContain("Alpha");
  });
});

describe("Bulk approve", () => {
  async function pickBoth() {
    render(Page);
    await screen.findByText("Alpha", { selector: ".t" });
    await fireEvent.click(screen.getByRole("button", { name: "Select to approve" }));
    await fireEvent.click(screen.getByRole("button", { name: "Select Alpha" }));
    await fireEvent.click(screen.getByRole("button", { name: "Select Bravo" }));
  }

  it("approves the selected requests one at a time and reports the count", async () => {
    h.approveRequest.mockResolvedValue(req({ status: "sent" }));
    await pickBoth();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() => expect(h.approveRequest).toHaveBeenCalledTimes(2));
    expect(h.approveRequest.mock.calls.map((c) => c[0])).toEqual(["b", "a"]); // newest first, one after the other
    await waitFor(() => expect(toast.items[0]?.text).toBe("Approved 2 requests"));
    await waitFor(() => expect(titles()).toEqual([]));
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("reports the ones that failed and keeps them listed", async () => {
    h.approveRequest
      .mockResolvedValueOnce(req({ status: "sent" }))
      .mockRejectedValueOnce(new Error("nope"));
    await pickBoth();
    await fireEvent.click(screen.getByRole("button", { name: "Approve 2" }));
    await waitFor(() =>
      expect(toast.items[0]?.text).toBe("Approved 1 request · 1 couldn't be approved"),
    );
  });

  it("disables Approve until something is picked", async () => {
    render(Page);
    await screen.findByText("Alpha", { selector: ".t" });
    await fireEvent.click(screen.getByRole("button", { name: "Select to approve" }));
    expect(screen.getByRole("button", { name: "Approve 0" })).toBeDisabled();
  });

  it("offers selection only on the waiting tab", async () => {
    render(Page);
    await screen.findByRole("tab", { name: "Problems" });
    await fireEvent.click(screen.getByRole("tab", { name: "Problems" }));
    await screen.findByText("Delta", { selector: ".t" });
    expect(screen.queryByRole("button", { name: "Select to approve" })).toBeNull();
  });
});
