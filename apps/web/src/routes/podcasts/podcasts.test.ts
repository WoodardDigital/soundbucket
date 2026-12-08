import type { PodcastCapabilities } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  podcasts: vi.fn(),
  episodes: vi.fn(),
  discover: vi.fn(),
  create: vi.fn(),
  loadEpisodeById: vi.fn(),
  ytConfig: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/podcasts"), params: {} } }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    podcasts: h.podcasts,
    episodes: h.episodes,
    discoverPodcasts: h.discover,
    createPodcast: h.create,
  },
}));
vi.mock("$lib/youtube/api", async (orig) => ({
  ...(await orig<typeof import("$lib/youtube/api")>()),
  youtubeApi: { config: (...a: unknown[]) => h.ytConfig(...a) },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadEpisodeById: (...a: unknown[]) => h.loadEpisodeById(...a), openFull: vi.fn() },
}));
vi.mock("$lib/offline/auto-run", () => ({ runAutoNow: vi.fn() }));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import AddPodcastSheet from "$lib/podcasts/AddPodcastSheet.svelte";
import { episode, podcastLib, show } from "$lib/testing/podcast-fixtures";
import { youtubeConfig } from "$lib/youtube/config.svelte";
import Podcasts from "./+page.svelte";

const caps: PodcastCapabilities = {
  enabled: true,
  preserve: true,
  preserveReason: null,
  storage: null,
  discovery: true,
};
const shows = [
  show({ id: "p1", title: "Field Notes", unplayedCount: 3 }),
  show({ id: "p2", title: "Load Path", unplayedCount: 0 }),
  show({ id: "p3", title: "Open Ledger", unplayedCount: 150, feedStatus: "error" }),
  show({ id: "p4", title: "Deep Time", followed: false }),
];

function as(
  role: "listener" | "library_admin" | "admin",
  libs = [podcastLib({ role: role === "library_admin" ? "library_admin" : "listener" })],
) {
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", isAdmin: role === "admin", libraries: libs } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  as("listener");
  youtubeConfig.enabled = false;
  h.ytConfig.mockResolvedValue({ enabled: false });
  h.podcasts.mockResolvedValue({ podcasts: shows, total: shows.length, capabilities: caps });
  h.episodes.mockResolvedValue({
    episodes: [
      episode({ id: "e1", title: "The lighthouse keepers", pubDate: Date.now() }),
      episode({ id: "e2", title: "How bridges fail", podcastTitle: "Load Path", podcastId: "p2" }),
    ],
    total: 2,
  });
});
afterEach(cleanup);

describe("Podcasts tab", () => {
  it("lists followed shows as tiles with unplayed badges (hidden at 0, 99+ cap)", async () => {
    render(Podcasts);
    expect(await screen.findByRole("heading", { name: "Subscriptions" })).toBeInTheDocument();
    const field = await screen.findByRole("link", { name: /Field Notes/ });
    expect(field).toHaveAttribute("href", "/podcasts/p1");
    expect(within(field).getByRole("img", { name: "3 unplayed episodes" })).toHaveTextContent("3");
    const load = screen.getByRole("link", { name: /Load Path/ });
    expect(within(load).queryByRole("img")).toBeNull();
    const ledger = screen.getByRole("link", { name: /Open Ledger/ });
    expect(within(ledger).getByRole("img", { name: "150 unplayed episodes" })).toHaveTextContent(
      "99+",
    );
    expect(within(ledger).getByText("Not updating")).toBeInTheDocument(); // feed in error
  });

  it("shows shows the user does not follow under More on this server", async () => {
    render(Podcasts);
    const more = await screen.findByRole("heading", { name: "More on this server" });
    expect(more).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Deep Time/ })).toHaveAttribute("href", "/podcasts/p4");
  });

  it("hides More on this server when there is nothing to follow", async () => {
    h.podcasts.mockResolvedValue({ podcasts: shows.slice(0, 3), total: 3, capabilities: caps });
    render(Podcasts);
    await screen.findByRole("link", { name: /Field Notes/ });
    expect(screen.queryByRole("heading", { name: "More on this server" })).toBeNull();
  });

  it("lists Latest episodes from followed shows and Play starts that episode", async () => {
    render(Podcasts);
    expect(await screen.findByRole("heading", { name: "Latest episodes" })).toBeInTheDocument();
    expect(h.episodes).toHaveBeenCalledWith(
      { followed: true, sort: "newest", limit: 30, offset: 0 },
      expect.anything(),
    );
    expect(await screen.findByText("Field Notes · Today · 46 min")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Play The lighthouse keepers" }));
    expect(h.loadEpisodeById).toHaveBeenCalledWith("e1", { autoplay: true });
    expect(screen.getAllByRole("button", { name: /Download episode/ })).toHaveLength(2);
  });

  it("offers 'Add YouTube channel or playlist' only when YouTube is on and the member may add podcasts", async () => {
    h.ytConfig.mockResolvedValue({ enabled: true });
    render(Podcasts);
    expect(
      await screen.findByRole("button", { name: /Add YouTube channel or playlist/ }),
    ).toBeInTheDocument();
    cleanup();
    youtubeConfig.enabled = false;
    h.ytConfig.mockResolvedValue({ enabled: false });
    render(Podcasts);
    await screen.findByRole("button", { name: /Add podcast/ });
    await waitFor(() => expect(h.ytConfig).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Add YouTube/ })).toBeNull();
    cleanup();
    h.ytConfig.mockResolvedValue({ enabled: true });
    as("listener", []);
    render(Podcasts);
    await screen.findByRole("heading", { name: "Subscriptions" });
    expect(screen.queryByRole("button", { name: /Add YouTube/ })).toBeNull();
  });

  it("Add podcast is shown to anyone with a podcast library, and to nobody else", async () => {
    render(Podcasts);
    expect(await screen.findByRole("button", { name: /Add podcast/ })).toBeInTheDocument();
    cleanup();
    as("listener", []);
    render(Podcasts);
    await screen.findByRole("heading", { name: "Subscriptions" });
    expect(screen.queryByRole("button", { name: /Add podcast/ })).toBeNull();
    cleanup();
    as("library_admin");
    render(Podcasts);
    expect(await screen.findByRole("button", { name: /Add podcast/ })).toBeInTheDocument();
    cleanup();
    as("admin");
    render(Podcasts);
    expect(await screen.findByRole("button", { name: /Add podcast/ })).toBeInTheDocument();
  });

  it("empty states differ for people who can add podcasts and those who cannot", async () => {
    h.podcasts.mockResolvedValue({ podcasts: [], total: 0, capabilities: caps });
    h.episodes.mockResolvedValue({ episodes: [], total: 0 });
    as("listener", []);
    render(Podcasts);
    expect(await screen.findByText("Nothing here yet.")).toBeInTheDocument();
    cleanup();
    as("library_admin");
    render(Podcasts);
    expect(
      await screen.findByText("No podcasts yet. Add one with an RSS link or by searching."),
    ).toBeInTheDocument();
  });

  it("opens the Add podcast sheet from the pill", async () => {
    as("library_admin");
    render(Podcasts);
    await fireEvent.click(await screen.findByRole("button", { name: /Add podcast/ }));
    expect(await screen.findByLabelText("RSS feed URL")).toBeInTheDocument();
  });

  it("offline: shows only shows and episodes with a downloaded episode, and disables Add", async () => {
    session.onlineFlag = false;
    as("library_admin");
    session.onlineFlag = false;
    const rec = {
      userId: "u1",
      episodeId: "d1",
      status: "complete",
      via: "foreground",
      file: { size: 1, bytesDone: 1, done: true },
      snapshot: {
        episode: {
          ...episode({ id: "d1", title: "Saved one", podcastId: "p7" }),
          description: null,
          enclosureSize: 1,
          preserveState: "none",
          canPin: false,
        },
        showTitle: "Offline Show",
        coverHash: null,
      },
      bytesTotal: 1,
      audioOnly: true,
      auto: false,
      addedAt: 1,
    };
    episodeDownloads.records = [rec as never];
    try {
      render(Podcasts);
      const links = await screen.findAllByRole("link", { name: /Offline Show/ });
      expect(links[0]).toHaveAttribute("href", "/podcasts/p7");
      expect(screen.getByText("Saved one")).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /Field Notes/ })).toBeNull();
      expect(screen.getByRole("button", { name: /Add podcast/ })).toBeDisabled();
      expect(h.podcasts).not.toHaveBeenCalled();
    } finally {
      episodeDownloads.records = [];
      session.onlineFlag = true;
    }
  });
});

describe("no podcast library yet", () => {
  it("tells an admin to create a podcast library, linking to /library, and offers no Add", async () => {
    as("admin", []);
    render(Podcasts);
    expect(await screen.findByText(/To add podcasts, first/)).toHaveTextContent(
      "To add podcasts, first create a podcast library.",
    );
    expect(screen.getByRole("link", { name: "create a podcast library" })).toHaveAttribute(
      "href",
      "/library",
    );
    expect(screen.queryByRole("button", { name: /Add podcast/ })).toBeNull();
  });

  it("tells anyone else to ask an admin, and only while online", async () => {
    as("listener", []);
    render(Podcasts);
    expect(
      await screen.findByText("Ask an admin to set up a podcast library."),
    ).toBeInTheDocument();
    cleanup();
    as("listener", []);
    session.onlineFlag = false;
    try {
      render(Podcasts);
      await screen.findByText("No downloaded episodes yet.");
      expect(screen.queryByText("Ask an admin to set up a podcast library.")).toBeNull();
    } finally {
      session.onlineFlag = true;
    }
  });
});

describe("cover art that arrives after a show is added", () => {
  afterEach(() => vi.useRealTimers());

  it("re-reads the list while a cover is missing, and stops once every show has one", async () => {
    vi.useFakeTimers();
    const bare = shows.map((s) => ({ ...s, coverHash: null }));
    const withArt = shows.map((s) => ({ ...s, coverHash: "c0ffee" }));
    h.podcasts.mockReset();
    h.podcasts
      .mockResolvedValueOnce({ podcasts: bare, total: 4, capabilities: caps })
      .mockResolvedValue({ podcasts: withArt, total: 4, capabilities: caps });
    render(Podcasts);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.podcasts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.podcasts).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.podcasts).toHaveBeenCalledTimes(2);
  });

  it("gives up after four retries when a feed has no art at all", async () => {
    vi.useFakeTimers();
    h.podcasts.mockResolvedValue({
      podcasts: shows.map((s) => ({ ...s, coverHash: null })),
      total: 4,
      capabilities: caps,
    });
    render(Podcasts);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3000 + 6000 + 12000 + 24000);
    expect(h.podcasts).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.podcasts).toHaveBeenCalledTimes(5);
  });

  it("stops retrying when the page is left", async () => {
    vi.useFakeTimers();
    h.podcasts.mockResolvedValue({
      podcasts: shows.map((s) => ({ ...s, coverHash: null })),
      total: 4,
      capabilities: caps,
    });
    render(Podcasts);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.podcasts).toHaveBeenCalledTimes(1);
    cleanup();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.podcasts).toHaveBeenCalledTimes(1);
  });
});

describe("Add podcast sheet", () => {
  const mount = (over: Partial<typeof caps> = {}, onadded = vi.fn()) => {
    as("library_admin");
    render(AddPodcastSheet, {
      open: true,
      onclose: vi.fn(),
      capabilities: { ...caps, ...over },
      onadded,
    });
    return onadded;
  };

  it("submits the feed URL on Enter and opens the new show", async () => {
    h.create.mockResolvedValue({ id: "new1" });
    const onadded = mount();
    const url = await screen.findByLabelText("RSS feed URL");
    await fireEvent.input(url, { target: { value: "https://example.com/feed.xml" } });
    await fireEvent.keyDown(url, { key: "Enter" });
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create).toHaveBeenCalledWith({
      libraryId: "l9",
      feedUrl: "https://example.com/feed.xml",
    });
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/podcasts/new1"));
    expect(onadded).toHaveBeenCalledWith("new1");
  });

  it("shows Adding… with the sheet open while the request runs", async () => {
    let done: (v: unknown) => void = () => {};
    h.create.mockReturnValue(new Promise((r) => (done = r)));
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    expect(await screen.findByText("Adding…")).toBeInTheDocument();
    expect(screen.getByLabelText("RSS feed URL")).toBeInTheDocument();
    done({ id: "n" });
  });

  it("searches after 400 ms with at least 2 characters, shows typographic rows and never an image", async () => {
    h.discover.mockResolvedValue({
      results: [
        {
          title: "Field Notes",
          author: "Ann",
          feedUrl: "https://f.example/rss",
          itunesId: "1",
          episodeCount: 40,
        },
      ],
    });
    mount();
    const box = await screen.findByLabelText("Search for a show");
    await fireEvent.input(box, { target: { value: "f" } });
    await new Promise((r) => setTimeout(r, 500));
    expect(h.discover).not.toHaveBeenCalled();
    await fireEvent.input(box, { target: { value: "field" } });
    expect(h.discover).not.toHaveBeenCalled(); // debounced
    const row = await screen.findByRole("button", { name: /Field Notes/ }, { timeout: 2000 });
    expect(h.discover).toHaveBeenCalledTimes(1);
    expect(row).toHaveTextContent("Ann · 40 episodes");
    expect(document.querySelectorAll("img")).toHaveLength(0);
    await fireEvent.click(row);
    // picking only fills the field, it does not add yet
    expect(screen.getByLabelText("RSS feed URL")).toHaveValue("https://f.example/rss");
    expect(h.create).not.toHaveBeenCalled();
  });

  it("hides the search when discovery is off", async () => {
    mount({ discovery: false });
    await screen.findByLabelText("RSS feed URL");
    expect(screen.queryByLabelText("Search for a show")).toBeNull();
  });

  it("shows a library picker only when managing more than one podcast library", async () => {
    mount();
    await screen.findByLabelText("RSS feed URL");
    expect(screen.queryByLabelText("Library")).toBeNull();
    cleanup();
    as("admin");
    session.me = {
      id: "u1",
      isAdmin: true,
      libraries: [podcastLib(), podcastLib({ id: "l10", name: "More shows" })],
    } as never;
    render(AddPodcastSheet, { open: true, onclose: vi.fn(), capabilities: caps });
    const pick = await screen.findByLabelText("Library");
    await fireEvent.change(pick, { target: { value: "l10" } });
    h.create.mockResolvedValue({ id: "z" });
    await fireEvent.input(screen.getByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    await waitFor(() => expect(h.create.mock.calls[0]?.[0].libraryId).toBe("l10"));
  });

  it("Save episodes is disabled with the read-only reason when storage is read-only", async () => {
    mount({ preserve: false, preserveReason: "read_only" });
    const preserve = await screen.findByRole("radio", { name: /Save episodes to storage/ });
    expect(preserve).toBeDisabled();
    expect(screen.getByText("Storage is read-only")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Stream \(default\)/ })).toBeChecked();
  });

  it("Save episodes is disabled with 'No storage allowance' for a user with no allowance", async () => {
    h.create.mockResolvedValue({ id: "s1" });
    mount({
      preserve: false,
      preserveReason: "no_allowance",
      storage: { usedBytes: 0, maxBytes: 0 },
    });
    expect(await screen.findByRole("radio", { name: /Save episodes to storage/ })).toBeDisabled();
    expect(screen.getByText("No storage allowance")).toBeInTheDocument();
    // streaming is still available and sends no storage mode
    await fireEvent.input(screen.getByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0]?.[0]).toEqual({
      libraryId: "l9",
      feedUrl: "https://a.example/f",
    });
  });

  it("Save episodes is disabled with the used and allowed bytes when storage is full", async () => {
    mount({
      preserve: false,
      preserveReason: "full",
      storage: { usedBytes: 5_000_000_000, maxBytes: 5_000_000_000 },
    });
    expect(await screen.findByRole("radio", { name: /Save episodes to storage/ })).toBeDisabled();
    expect(screen.getByText("Storage full: 5.0 GB of 5.0 GB used")).toBeInTheDocument();
  });

  it("Save episodes is available when the allowance has room", async () => {
    mount({ preserve: true, preserveReason: null, storage: { usedBytes: 1, maxBytes: 1000 } });
    expect(await screen.findByRole("radio", { name: /Save episodes to storage/ })).toBeEnabled();
  });

  it("a listener can open the sheet and gets a plain message when the server refuses to save", async () => {
    as("listener");
    failWith("no_storage_allowance", { status: 403 });
    render(AddPodcastSheet, {
      open: true,
      onclose: vi.fn(),
      capabilities: { ...caps, preserve: true },
    });
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("radio", { name: /Save episodes to storage/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("no storage allowance");
  });

  it("Preserve shows retention, Keep video and the backfill count, and sends them", async () => {
    h.create.mockResolvedValue({ id: "n" });
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    expect(screen.queryByText("Keep video")).toBeNull();
    await fireEvent.click(screen.getByRole("radio", { name: /Save episodes to storage/ }));
    expect(screen.getByRole("radio", { name: "Keep all" })).toBeChecked();
    await fireEvent.click(screen.getByRole("radio", { name: "Last N episodes" }));
    const n = screen.getByLabelText("Episodes to keep");
    await fireEvent.input(n, { target: { value: "25" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: /Keep video/ }));
    expect(screen.getByText("Larger files. Off keeps audio only.")).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Also keep the latest N existing episodes"), {
      target: { value: "5" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0]?.[0]).toEqual({
      libraryId: "l9",
      feedUrl: "https://a.example/f",
      storageMode: "preserve",
      retention: { kind: "last_n", value: 25 },
      keepVideo: true,
      backfill: 5,
    });
  });

  it("an out-of-range retention number blocks submit", async () => {
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("radio", { name: /Save episodes to storage/ }));
    await fireEvent.click(screen.getByRole("radio", { name: "Last N days" }));
    await fireEvent.input(screen.getByLabelText("Days to keep"), { target: { value: "5000" } });
    expect(screen.getByRole("button", { name: "Add podcast" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("from 1 to 3650");
  });

  const failWith = (code: string, extra: Partial<ApiError> = {}) => {
    const e = new ApiError({ kind: "http", status: 422, code });
    Object.assign(e, extra);
    h.create.mockRejectedValue(e);
  };

  it.each([
    ["feed_url_invalid", "That doesn't look like a feed address."],
    ["feed_url_blocked", "That address isn't allowed. SoundBucket only fetches public feeds."],
    ["feed_unreachable", "Couldn't reach that feed. Check the address and try again."],
    ["feed_too_large", "That feed is too large."],
    ["not_a_feed", "That address isn't a podcast feed."],
    [
      "no_playable_episodes",
      "That feed has no audio or video episodes (YouTube and Spotify-only shows aren't supported).",
    ],
    [
      "bucket_read_only",
      "This server's bucket is read-only, so episodes can't be kept on it. Streaming works.",
    ],
    ["rate_limited", "Too many tries. Wait a moment."],
  ])("maps %s to its message inline, keeping the sheet open", async (code, text) => {
    failWith(code);
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(screen.getByLabelText("RSS feed URL")).toBeInTheDocument();
    expect(h.goto).not.toHaveBeenCalled();
  });

  it("already_subscribed says Already added with a link to the existing show", async () => {
    failWith("already_subscribed", { status: 409, podcastId: "old7" });
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Already added");
    expect(screen.getByRole("link", { name: "Open it" })).toHaveAttribute("href", "/podcasts/old7");
  });

  it("a network failure says You're offline", async () => {
    h.create.mockRejectedValue(new ApiError({ kind: "network" }));
    mount();
    await fireEvent.input(await screen.findByLabelText("RSS feed URL"), {
      target: { value: "https://a.example/f" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add podcast" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You're offline");
  });
});
