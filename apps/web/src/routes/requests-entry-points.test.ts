/** The phase 7 entry points: search row, Music home link, Library rows. Hidden unless on. */
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  url: { current: new URL("http://x/search?q=miles") },
  requestsConfig: vi.fn(),
  requests: vi.fn(),
  items: vi.fn(),
  musicSearch: vi.fn(),
  podcastSearch: vi.fn(),
  storageSummary: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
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
  api: h,
}));
vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { isDownloaded: () => false, totalBytes: 0, reset: vi.fn() },
}));
vi.mock("$lib/music/OverviewTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/music/ArtistsTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/music/GenresTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/music/SongsTab.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));

import { session } from "$lib/auth/session.svelte";
import { requestsStore, writeSeen } from "$lib/requests/store.svelte";
import { cfg, req } from "$lib/testing/request-fixtures";
import Library from "./library/+page.svelte";
import Music from "./music/+page.svelte";
import Search from "./search/+page.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
  localStorage.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = {
    id: "u1",
    username: "u1",
    isAdmin: false,
    libraries: [{ id: "m1", kind: "music", name: "Music", role: "listener", canDownload: true }],
  } as never;
  h.url.current = new URL("http://x/search?q=miles");
  h.items.mockResolvedValue({ items: [], total: 0 });
  h.musicSearch.mockResolvedValue({ albums: [], artists: [], tracks: [], playlists: [] });
  h.podcastSearch.mockResolvedValue({ podcasts: [], episodes: [] });
  h.storageSummary.mockResolvedValue({ libraries: [], allowance: null });
  h.requests.mockResolvedValue({ requests: [], nextCursor: null });
  h.requestsConfig.mockResolvedValue(cfg());
});
afterEach(cleanup);

describe("Search: Request an album row", () => {
  it("offers it with the query prefilled when requests are on", async () => {
    render(Search);
    const link = await screen.findByRole("link", { name: /Request an album/ });
    expect(link).toHaveAttribute("href", "/music/requests/new?q=miles");
    expect(link).toHaveTextContent("Can't find it?");
  });

  it("is absent when Lidarr is off", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    render(Search);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByText(/No books match/);
    expect(screen.queryByRole("link", { name: /Request an album/ })).toBeNull();
  });

  it("is absent for someone who may not request", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false }));
    render(Search);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByText(/No books match/);
    expect(screen.queryByRole("link", { name: /Request an album/ })).toBeNull();
  });

  it("is absent without a query", async () => {
    h.url.current = new URL("http://x/search");
    render(Search);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByText(/Search your books/);
    expect(screen.queryByRole("link", { name: /Request an album/ })).toBeNull();
  });

  it("is absent offline", async () => {
    session.networkFailed = true;
    render(Search);
    await screen.findByText(/No books match|Can't reach/);
    expect(screen.queryByRole("link", { name: /Request an album/ })).toBeNull();
  });
});

describe("Music home: Requests link", () => {
  it("shows the link, with no badge when nothing new is ready", async () => {
    render(Music);
    const link = await screen.findByRole("link", { name: "Requests" });
    expect(link).toHaveAttribute("href", "/music/requests");
    expect(screen.queryByLabelText(/ready/)).toBeNull();
  });

  it("badges requests that became available since last seen", async () => {
    writeSeen("u1", 1000);
    h.requests.mockResolvedValue({
      requests: [
        req({ id: "a", status: "available", availableAt: 500 }),
        req({ id: "b", status: "available", availableAt: 5000 }),
        req({ id: "c", status: "available", availableAt: 6000 }),
      ],
      nextCursor: null,
    });
    render(Music);
    expect(await screen.findByLabelText("2 ready")).toBeInTheDocument();
  });

  it("is hidden when Lidarr is off", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    render(Music);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByRole("heading", { name: "Music" });
    expect(screen.queryByRole("link", { name: /Requests/ })).toBeNull();
  });

  it("is hidden for someone who may not request", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false }));
    render(Music);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByRole("heading", { name: "Music" });
    expect(screen.queryByRole("link", { name: /Requests/ })).toBeNull();
  });
});

describe("Library: My requests and the approver row", () => {
  it("shows My requests, and no approver row, for a member", async () => {
    render(Library);
    const row = await screen.findByTestId("requests-row");
    expect(row).toHaveAttribute("href", "/music/requests");
    expect(row).toHaveTextContent("My requests");
    expect(screen.queryByTestId("approve-row")).toBeNull();
  });

  it("shows the approver row with a waiting badge", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canApprove: true }));
    h.requests.mockImplementation(async (q: { status?: string }) => ({
      requests: q.status === "pending_approval" ? [req(), req({ id: "r2" })] : [],
      nextCursor: null,
    }));
    render(Library);
    const row = await screen.findByTestId("approve-row");
    expect(row).toHaveAttribute("href", "/admin/requests");
    expect(await screen.findByLabelText("2 waiting")).toBeInTheDocument();
  });

  it("shows the approver row to a library admin who cannot request", async () => {
    h.requestsConfig.mockResolvedValue(cfg({ canRequest: false, canApprove: true }));
    render(Library);
    expect(await screen.findByTestId("approve-row")).toBeInTheDocument();
    expect(screen.queryByTestId("requests-row")).toBeNull();
  });

  it("shows neither when Lidarr is off", async () => {
    h.requestsConfig.mockResolvedValue(
      cfg({ enabled: false, canRequest: false, canApprove: true }),
    );
    render(Library);
    await waitFor(() => expect(h.requestsConfig).toHaveBeenCalled());
    await screen.findByRole("heading", { name: "Library" });
    expect(screen.queryByTestId("requests-row")).toBeNull();
    expect(screen.queryByTestId("approve-row")).toBeNull();
  });
});
