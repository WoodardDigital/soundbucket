import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  url: { current: new URL("http://x/music/requests/new") },
  requestsConfig: vi.fn(),
  requestSearch: vi.fn(),
  createRequest: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return h.url.current;
    },
    params: {},
  },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { requestsStore } from "$lib/requests/store.svelte";
import { requestSearches } from "$lib/search-cache";
import { cfg, req, result } from "$lib/testing/request-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

const http = (status: number, code: string, extra: Record<string, unknown> = {}) => {
  const e = new ApiError({ kind: "http", status, code, message: code });
  Object.assign(e, extra);
  return e;
};

function open(q = "miles") {
  h.url.current = new URL(`http://x/music/requests/new?q=${q}`);
  return render(Page);
}

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
  requestSearches.clear();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", username: "u1", isAdmin: false, libraries: [] } as never;
  h.requestsConfig.mockResolvedValue(cfg());
  h.requestSearch.mockResolvedValue({ results: [result()] });
  h.goto.mockImplementation(async (u: URL) => {
    h.url.current = new URL(u);
  });
  h.url.current = new URL("http://x/music/requests/new");
});
afterEach(cleanup);

describe("Request search states", () => {
  it("searches for the query in the URL and shows the album card", async () => {
    open();
    expect(await screen.findByText("Kind of Blue")).toBeInTheDocument();
    expect(screen.getByText("Miles Davis · 1959")).toBeInTheDocument();
    expect(h.requestSearch).toHaveBeenCalledWith("miles", expect.anything());
    // the cover is the same-origin path, used as is
    expect(document.querySelector("img")?.getAttribute("src")).toContain("/api/requests/cover?u=");
  });

  it("labels EP, Single, Live and Compilation", async () => {
    h.requestSearch.mockResolvedValue({
      results: [
        result({ mbid: "a", title: "A", type: "EP" }),
        result({ mbid: "b", title: "B", type: "Single" }),
        result({ mbid: "c", title: "C", type: "Album", secondaryTypes: ["Live"] }),
        result({ mbid: "d", title: "D", type: "Album", secondaryTypes: ["Compilation"] }),
      ],
    });
    open();
    await screen.findByText("A");
    for (const l of ["EP", "Single", "Live", "Compilation"]) {
      expect(screen.getByText(new RegExp(`· ${l}$`))).toBeInTheDocument();
    }
  });

  it("In your library links to the album", async () => {
    h.requestSearch.mockResolvedValue({ results: [result({ inLibrary: "al9" })] });
    open();
    const link = await screen.findByRole("link", { name: "In your library" });
    expect(link).toHaveAttribute("href", "/music/albums/al9");
    expect(screen.queryByRole("button", { name: "Request" })).toBeNull();
  });

  it("Requested · status links to the request", async () => {
    h.requestSearch.mockResolvedValue({
      results: [result({ request: { id: "r1", status: "downloading" } })],
    });
    open();
    const link = await screen.findByRole("link", { name: "Requested · Downloading" });
    expect(link).toHaveAttribute("href", "/music/requests");
  });

  it("offers Request again after a rejected request", async () => {
    h.requestSearch.mockResolvedValue({
      results: [result({ request: { id: "r1", status: "rejected" } })],
    });
    open();
    expect(await screen.findByRole("button", { name: "Request" })).toBeInTheDocument();
  });

  it("says so when nothing matches", async () => {
    h.requestSearch.mockResolvedValue({ results: [] });
    open("zzzz");
    expect(await screen.findByText('No albums found for "zzzz".')).toBeInTheDocument();
  });

  it("is hidden for someone who may not request, and never searches", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false }));
    open();
    expect(
      await screen.findByText("Album requests aren't available for your account."),
    ).toBeInTheDocument();
    expect(h.requestSearch).not.toHaveBeenCalled();
  });

  it("is hidden when Lidarr is off", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    open();
    expect(
      await screen.findByText("Album requests aren't available for your account."),
    ).toBeInTheDocument();
    expect(h.requestSearch).not.toHaveBeenCalled();
  });

  it("says Requests are unavailable when Lidarr can't be reached", async () => {
    h.requestSearch.mockRejectedValue(http(503, "lidarr_unavailable"));
    open();
    expect(
      await screen.findByText("Requests are unavailable right now. Try again later."),
    ).toBeInTheDocument();
  });

  it("keeps the remembered results when a refresh fails", async () => {
    requestSearches.set("u1", "miles", [result({ title: "Remembered" })]);
    h.requestSearch.mockRejectedValue(new Error("boom"));
    open();
    expect(await screen.findByText("Remembered")).toBeInTheDocument();
    await waitFor(() => expect(h.requestSearch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Sticky query", () => {
  it("writes the settled query to ?q= with replace and no scroll reset", async () => {
    h.url.current = new URL("http://x/music/requests/new");
    render(Page);
    await fireEvent.input(screen.getByLabelText("Search for an album to request"), {
      target: { value: "coltrane" },
    });
    await waitFor(() => expect(h.goto).toHaveBeenCalledTimes(1));
    const [url, opts] = h.goto.mock.calls[0] as [URL, { replace: boolean; reset: boolean }];
    expect(url.searchParams.get("q")).toBe("coltrane");
    expect(opts).toEqual({ replace: true, reset: false });
  });

  it("does not rewrite a URL that already holds the query", async () => {
    open();
    await waitFor(() => expect(h.requestSearch).toHaveBeenCalled());
    expect(h.goto).not.toHaveBeenCalled();
  });
});

describe("Confirm sheet", () => {
  it("auto mode: says it will be fetched, shows what is left today, and requests", async () => {
    h.createRequest.mockResolvedValue({ request: req({ status: "sent" }) });
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/It will be fetched automatically\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/approves requests first/)).toBeNull();
    expect(within(dialog).getByText(/Kind of Blue/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Miles Davis/)).toBeInTheDocument();
    expect(within(dialog).getByTestId("remaining")).toHaveTextContent("7 requests left today.");

    await fireEvent.click(within(dialog).getByRole("button", { name: "Request" }));
    await waitFor(() => expect(h.createRequest).toHaveBeenCalledWith("rg-1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("link", { name: "Requested · Looking" })).toBeInTheDocument();
    expect(toast.items[0]?.text).toBe("Requested. We'll fetch it for you.");
    expect(requestsStore.config?.remainingToday).toBe(6);
  });

  it("approval mode: says an admin approves first and the button reads Ask for it", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ mode: "approval" }));
    h.createRequest.mockResolvedValue({ request: req({ status: "pending_approval" }) });
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Ask for it" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Your admin approves requests first\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/fetched automatically/)).toBeNull();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Ask for it" }));
    await waitFor(() => expect(h.createRequest).toHaveBeenCalled());
    expect(await screen.findByRole("link", { name: "Requested · Waiting" })).toBeInTheDocument();
    expect(toast.items[0]?.text).toBe("Asked. Your admin will take a look.");
  });

  it("shows no count for an admin (no limit)", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ remainingToday: null }));
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    await screen.findByRole("dialog");
    expect(screen.queryByTestId("remaining")).toBeNull();
  });

  it("closes without asking on Not now", async () => {
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(h.createRequest).not.toHaveBeenCalled();
  });

  it("explains the daily limit in the sheet", async () => {
    h.createRequest.mockRejectedValue(http(429, "request_quota"));
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Request" }));
    expect(
      await within(dialog).findByText(
        "You've used all of today's requests. You can request again tomorrow.",
      ),
    ).toBeInTheDocument();
  });

  it("disables the button when nothing is left today", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ remainingToday: 0 }));
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Request" })).toBeDisabled();
  });

  it("says Requests are unavailable when Lidarr is down at the moment of asking", async () => {
    h.createRequest.mockRejectedValue(http(503, "lidarr_unavailable"));
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Request" }));
    expect(
      await within(dialog).findByText("Requests are unavailable right now. Try again later."),
    ).toBeInTheDocument();
  });

  it("turns the card into In your library on 409 already_in_library", async () => {
    h.createRequest.mockRejectedValue(http(409, "already_in_library", { itemId: "al5" }));
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Request" }));
    const link = await screen.findByRole("link", { name: "In your library" });
    expect(link).toHaveAttribute("href", "/music/albums/al5");
  });

  it("joining someone else's request does not use a slot", async () => {
    h.createRequest.mockResolvedValue({ request: req({ status: "sent" }), joined: true });
    open();
    await fireEvent.click(await screen.findByRole("button", { name: "Request" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Request" }));
    await waitFor(() => expect(h.createRequest).toHaveBeenCalled());
    expect(requestsStore.config?.remainingToday).toBe(7);
  });
});
