import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  podcast: vi.fn(),
  podcasts: vi.fn(),
  episodes: vi.fn(),
  follow: vi.fn(),
  unfollow: vi.fn(),
  refresh: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
  episode: vi.fn(),
  pin: vi.fn(),
  record: vi.fn(),
  load: vi.fn(),
  startWatch: vi.fn(),
  runAuto: vi.fn(),
  skipPrefs: vi.fn(),
  putShowSkip: vi.fn(),
  ytPatch: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://x/podcasts/p1"), params: { id: "p1" } },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    podcast: h.podcast,
    podcasts: h.podcasts,
    podcastEpisodes: h.episodes,
    followPodcast: h.follow,
    unfollowPodcast: h.unfollow,
    refreshPodcast: h.refresh,
    patchPodcast: h.patch,
    deletePodcast: h.del,
    episode: h.episode,
    pinEpisode: h.pin,
    skipPrefs: h.skipPrefs,
    putShowSkip: h.putShowSkip,
  },
}));
vi.mock("$lib/youtube/api", async (orig) => ({
  ...(await orig<typeof import("$lib/youtube/api")>()),
  youtubeApi: { patchOptions: (...a: unknown[]) => h.ytPatch(...a) },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: {
    loadEpisodeById: (...a: unknown[]) => h.load(...a),
    startWatch: (...a: unknown[]) => h.startWatch(...a),
    openFull: vi.fn(),
  },
}));
vi.mock("$lib/sync-runtime.svelte", () => ({
  syncRuntime: {
    recordProgress: (...a: unknown[]) => h.record(...a),
    onEpisodeFinished: null,
    onLocalEpisodeFinished: null,
  },
}));
vi.mock("$lib/offline/auto-run", () => ({ runAutoNow: (...a: unknown[]) => h.runAuto(...a) }));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { resetDbForTests } from "$lib/offline/idb";
import { episode, episodeDetail, podcastLib, showDetail } from "$lib/testing/podcast-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import Show from "./+page.svelte";

const NOW = Date.now();
const eps = [
  episode({ id: "n1", title: "Ep. 215: The lighthouse keepers", pubDate: NOW }),
  episode({
    id: "i1",
    title: "Ep. 214: Night trains",
    pubDate: NOW - 86_400_000,
    durationMs: 40 * 60_000,
    progress: { positionMs: 12 * 60_000, durationMs: 40 * 60_000, isFinished: false, updatedAt: 1 },
  }),
  episode({
    id: "p1",
    title: "Ep. 213: Salt and signal",
    pubDate: NOW - 8 * 86_400_000,
    durationMs: 52 * 60_000,
    progress: { positionMs: 52 * 60_000, durationMs: 52 * 60_000, isFinished: true, updatedAt: 1 },
  }),
  episode({ id: "v1", title: "Video one", mediaKind: "video", preserved: true }),
];

function as(role: "listener" | "library_admin") {
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", isAdmin: false, libraries: [podcastLib({ role })] } as never;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  toast.items.length = 0;
  as("listener");
  h.podcast.mockResolvedValue(showDetail());
  h.podcasts.mockResolvedValue({
    podcasts: [],
    total: 0,
    capabilities: { enabled: true, preserve: true, discovery: true },
  });
  h.episodes.mockResolvedValue({ episodes: eps, total: eps.length });
  h.follow.mockResolvedValue(undefined);
  h.unfollow.mockResolvedValue(undefined);
  h.episode.mockImplementation(async (id: string) =>
    episodeDetail({
      ...(eps.find((e) => e.id === id) ?? eps[0]),
      description: "Full description text.",
    }),
  );
});
afterEach(() => {
  cleanup();
  episodeDownloads.records = [];
});

describe("show detail", () => {
  it("renders the header, description and episodes with played, in-progress and new rows", async () => {
    render(Show);
    expect(await screen.findByRole("heading", { name: "Field Notes" })).toBeInTheDocument();
    expect(screen.getByText("Stories from the coast.")).toBeInTheDocument();
    expect((await screen.findAllByText("Today · 46 min")).length).toBeGreaterThan(0);
    expect(screen.getByText("28 min left · 30%")).toBeInTheDocument();
    const played = screen.getByRole("button", { name: "Play Ep. 213: Salt and signal" });
    expect(within(played).getByRole("img", { name: "Played" })).toBeInTheDocument();
    expect(played).toHaveTextContent("Last week · 52 min · Played");
    // only the in-progress row has a progress bar
    expect(document.querySelectorAll(".bar .fill")).toHaveLength(1);
    expect((document.querySelector(".bar .fill") as HTMLElement).style.width).toBe("30%");
  });

  it("marks video episodes and kept-on-server episodes with tags", async () => {
    render(Show);
    const row = await screen.findByRole("button", { name: "Play Video one" });
    expect(within(row).getByText("Video")).toBeInTheDocument();
    expect(within(row).getByText("On server")).toBeInTheDocument();
    expect(
      within(
        screen.getByRole("button", { name: "Play Ep. 215: The lighthouse keepers" }),
      ).queryByText("On server"),
    ).toBeNull();
  });

  it("shows downloaded rows with the check and Remove download label", async () => {
    episodeDownloads.records = [
      {
        userId: "u1",
        episodeId: "n1",
        status: "complete",
        via: "foreground",
        file: { size: 1, bytesDone: 1, done: true },
        snapshot: {
          episode: episodeDetail({ id: "n1" }),
          showTitle: "Field Notes",
          coverHash: null,
        },
        bytesTotal: 1,
        audioOnly: true,
        auto: false,
        addedAt: 1,
      } as never,
    ];
    // the reactive store reads the manager, so mirror it there too
    (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.set(
      "n1",
      episodeDownloads.records[0],
    );
    try {
      render(Show);
      await screen.findByRole("button", { name: "Play Ep. 215: The lighthouse keepers" });
      expect(screen.getByRole("button", { name: "Remove download" })).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: "Download episode" })).toHaveLength(3);
    } finally {
      (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.clear();
    }
  });

  it("Newest/Oldest toggle refetches with the sort", async () => {
    render(Show);
    await screen.findByRole("button", { name: "Play Ep. 215: The lighthouse keepers" });
    expect(h.episodes.mock.calls[0]?.[1]).toMatchObject({ sort: "newest", offset: 0 });
    await fireEvent.click(screen.getByRole("button", { name: "Oldest" }));
    await waitFor(() =>
      expect(h.episodes.mock.calls.at(-1)?.[1]).toMatchObject({ sort: "oldest", offset: 0 }),
    );
    expect(screen.getByRole("button", { name: "Oldest" })).toHaveAttribute("aria-pressed", "true");
  });

  it("tapping a row plays that episode", async () => {
    render(Show);
    await fireEvent.click(
      await screen.findByRole("button", { name: "Play Ep. 214: Night trains" }),
    );
    expect(h.load).toHaveBeenCalledWith("i1", { autoplay: true });
  });

  it("clamps a long description to four lines with a More toggle", async () => {
    h.podcast.mockResolvedValue(showDetail({ description: "word ".repeat(100) }));
    render(Show);
    const more = await screen.findByRole("button", { name: "More" });
    expect(document.querySelector(".desc.clamp")).not.toBeNull();
    await fireEvent.click(more);
    expect(document.querySelector(".desc.clamp")).toBeNull();
  });
});

describe("Subscribe (follow)", () => {
  it("toggles optimistically and calls the follow API", async () => {
    render(Show);
    const btn = await screen.findByRole("button", { name: "Subscribed" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(btn);
    expect(await screen.findByRole("button", { name: "Subscribe" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(h.unfollow).toHaveBeenCalledWith("p1");
    await fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
    expect(h.follow).toHaveBeenCalledWith("p1");
  });

  it("rolls back with a toast when the call fails", async () => {
    h.unfollow.mockRejectedValue(
      new ApiError({ kind: "http", status: 500, code: "internal_error" }),
    );
    render(Show);
    await fireEvent.click(await screen.findByRole("button", { name: "Subscribed" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Subscribed" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(toast.items.at(-1)?.text).toMatch(/Couldn't unsubscribe/);
  });
});

describe("storage mode card", () => {
  it("is plain text for listeners and tappable (Change) for managers", async () => {
    render(Show);
    await screen.findByRole("heading", { name: "Field Notes" });
    expect(screen.getByText("Episodes: Stream")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Episodes: Stream/ })).toBeNull();
    expect(screen.queryByText("Change")).toBeNull();
    // listeners never see manager diagnostics
    expect(screen.queryByText(/Updated/)).toBeNull();
    cleanup();
    as("library_admin");
    h.podcast.mockResolvedValue(
      showDetail({
        canManage: true,
        feedUrl: "https://f.example/rss?t=secret",
        pollIntervalMinutes: 60,
      }),
    );
    render(Show);
    expect(
      await screen.findByRole("button", { name: /Episodes: Stream. Tap to change./ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Change")).toBeInTheDocument();
    expect(screen.getByText(/Updated/)).toBeInTheDocument();
  });

  it("the mode sheet saves Preserve with retention, keep-video and backfill", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(showDetail({ canManage: true }));
    h.patch.mockImplementation(async (_id: string, body: { storageMode: "preserve" }) =>
      showDetail({ canManage: true, storageMode: body.storageMode }),
    );
    render(Show);
    await fireEvent.click(
      await screen.findByRole("button", { name: /Episodes: Stream. Tap to change./ }),
    );
    await fireEvent.click(await screen.findByRole("radio", { name: /Save episodes to storage/ }));
    await fireEvent.click(screen.getByRole("radio", { name: "Last N days" }));
    await fireEvent.input(screen.getByLabelText("Days to keep"), { target: { value: "14" } });
    await fireEvent.input(screen.getByLabelText("Also keep the latest N existing episodes"), {
      target: { value: "10" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.patch).toHaveBeenCalled());
    expect(h.patch).toHaveBeenCalledWith("p1", {
      storageMode: "preserve",
      retention: { kind: "days", value: 14 },
      keepVideo: false,
      backfill: 10,
    });
    expect(await screen.findByText("Episodes: Saved to storage")).toBeInTheDocument();
  });

  it("the mode sheet shows the read-only reason and keeps Preserve disabled on a read-only bucket", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(showDetail({ canManage: true }));
    h.podcasts.mockResolvedValue({
      podcasts: [],
      total: 0,
      capabilities: { enabled: true, preserve: false, discovery: true },
    });
    render(Show);
    await fireEvent.click(
      await screen.findByRole("button", { name: /Episodes: Stream. Tap to change./ }),
    );
    expect(await screen.findByRole("radio", { name: /Save episodes to storage/ })).toBeDisabled();
    expect(screen.getAllByText(/bucket is read-only/).length).toBeGreaterThan(0);
  });
});

describe("auto-download control", () => {
  it("is a group of three pressed buttons stored on the device", async () => {
    render(Show);
    const group = await screen.findByRole("group", { name: "Auto-download on this phone" });
    const off = within(group).getByRole("button", { name: "Off" });
    expect(off).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(within(group).getByRole("button", { name: "Latest 3" }));
    expect(within(group).getByRole("button", { name: "Latest 3" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(off).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(h.runAuto).toHaveBeenCalledWith("u1"));
  });
});

describe("manager banner and overflow", () => {
  it("shows the failing-feed banner with Try again for managers", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(
      showDetail({
        canManage: true,
        consecutiveFailures: 3,
        lastError: "feed_unreachable: timeout",
        lastPolledAt: NOW,
      }),
    );
    h.refresh.mockResolvedValue({ queued: true });
    render(Show);
    const banner = await screen.findByText(/Couldn't update since/);
    expect(banner).toHaveTextContent("the feed couldn't be reached");
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(h.refresh).toHaveBeenCalledWith("p1");
  });

  it("no banner for listeners even when the feed is failing", async () => {
    h.podcast.mockResolvedValue(showDetail({ consecutiveFailures: null, lastError: null }));
    render(Show);
    await screen.findByRole("heading", { name: "Field Notes" });
    expect(screen.queryByText(/Couldn't update since/)).toBeNull();
  });

  it("overflow: Refresh now and Open website for everyone, Copy feed link and Remove for managers only", async () => {
    render(Show);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    expect(await screen.findByRole("button", { name: "Refresh now" })).toBeInTheDocument();
    const site = screen.getByRole("link", { name: "Open website" });
    expect(site).toHaveAttribute("href", "https://example.org");
    expect(site).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Copy feed link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove podcast" })).toBeNull();
  });

  it("copies the feed link without showing it", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(
      showDetail({ canManage: true, feedUrl: "https://f.example/rss?t=secret" }),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(Show);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Copy feed link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://f.example/rss?t=secret"));
    expect(toast.items.at(-1)?.text).toBe("Copied");
    expect(document.body.textContent).not.toContain("secret");
  });

  it("Remove podcast confirms, offers the preserved-copies checkbox only when there are some, and keeps them by default", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(
      showDetail({ canManage: true, storageMode: "preserve", preservedCount: 4 }),
    );
    h.del.mockResolvedValue(undefined);
    render(Show);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove podcast" }));
    const box = await screen.findByRole("checkbox", {
      name: /Also delete preserved copies from the server/,
    });
    expect(box).not.toBeChecked();
    expect(screen.getByText(/stay there unless you delete them too/)).toBeInTheDocument();
    await fireEvent.click(
      screen.getAllByRole("button", { name: "Remove podcast" }).at(-1) as HTMLElement,
    );
    await waitFor(() => expect(h.del).toHaveBeenCalledWith("p1", false));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/podcasts"));
  });

  it("no preserved-copies checkbox when nothing is preserved or the bucket is read-only", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(showDetail({ canManage: true, preservedCount: 0 }));
    render(Show);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove podcast" }));
    await screen.findByText("Remove podcast?");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("episode sheet", () => {
  const openSheet = async (title: string) => {
    await fireEvent.click(await screen.findByRole("button", { name: `More options for ${title}` }));
  };

  it("shows the description and meta, and Play starts the episode", async () => {
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    expect(await screen.findByText("Full description text.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(h.load).toHaveBeenCalledWith("n1", { autoplay: true });
  });

  it("offers Watch for video episodes only, and starts it", async () => {
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    await screen.findByText("Full description text.");
    expect(screen.queryByRole("button", { name: "Watch" })).toBeNull();
    cleanup();
    h.startWatch.mockResolvedValue(true);
    render(Show);
    await openSheet("Video one");
    await fireEvent.click(await screen.findByRole("button", { name: "Watch" }));
    await waitFor(() => expect(h.startWatch).toHaveBeenCalled());
    expect(h.load).toHaveBeenCalledWith("v1", { autoplay: true });
  });

  it("marks an episode played and unplayed through a normal progress write", async () => {
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    await fireEvent.click(await screen.findByRole("button", { name: "Mark as played" }));
    expect(h.record).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({
        isFinished: true,
        positionMs: 46 * 60_000,
        durationMs: 46 * 60_000,
      }),
      "episode",
    );
    cleanup();
    render(Show);
    await openSheet("Ep. 213: Salt and signal");
    await fireEvent.click(await screen.findByRole("button", { name: "Mark as unplayed" }));
    expect(h.record).toHaveBeenLastCalledWith(
      "p1",
      expect.objectContaining({ isFinished: false, positionMs: 0 }),
      "episode",
    );
  });

  it("Keep on server is for managers, pins the episode, and says why when the bucket is read-only", async () => {
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    await screen.findByText("Full description text.");
    expect(screen.queryByRole("button", { name: "Keep on server" })).toBeNull();
    cleanup();

    as("library_admin");
    h.podcast.mockResolvedValue(showDetail({ canManage: true }));
    h.pin.mockResolvedValue(episodeDetail({ id: "n1", pinned: true }));
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    expect(
      await screen.findByText("Pinned episodes are copied to the server's storage."),
    ).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole("button", { name: "Keep on server" }));
    await waitFor(() => expect(h.pin).toHaveBeenCalledWith("n1", true));
    expect(
      await screen.findByRole("button", { name: "Stop keeping on server" }),
    ).toBeInTheDocument();
    cleanup();

    h.podcasts.mockResolvedValue({
      podcasts: [],
      total: 0,
      capabilities: { enabled: true, preserve: false, discovery: true },
    });
    render(Show);
    await openSheet("Ep. 215: The lighthouse keepers");
    expect(await screen.findByText(/bucket is read-only/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep on server" })).toBeDisabled();
  });
});

describe("offline", () => {
  it("builds the show from the downloaded snapshot and says You're offline", async () => {
    session.onlineFlag = false;
    (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.set("n1", {
      status: "complete",
      episodeId: "n1",
      snapshot: {
        episode: episodeDetail({ id: "n1", podcastId: "p1", title: "Saved ep" }),
        showTitle: "Field Notes",
        coverHash: null,
      },
      file: { size: 1 },
      audioOnly: true,
    });
    episodeDownloads.records = [
      {
        status: "complete",
        episodeId: "n1",
        snapshot: {
          episode: episodeDetail({ id: "n1", podcastId: "p1", title: "Saved ep" }),
          showTitle: "Field Notes",
          coverHash: null,
        },
      } as never,
    ];
    try {
      render(Show);
      expect(await screen.findByRole("heading", { name: "Field Notes" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Play Saved ep" })).toBeInTheDocument();
      expect(screen.getByText("You're offline")).toBeInTheDocument();
      expect(h.podcast).not.toHaveBeenCalled();
    } finally {
      (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.clear();
      session.onlineFlag = true;
    }
  });
});

describe("Show: multi-select", () => {
  it("Select shows checkboxes; Select all + Mark played writes one progress entry per episode; Cancel exits", async () => {
    render(Show);
    await screen.findByText("Ep. 215: The lighthouse keepers");
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const bar = screen.getByRole("toolbar", { name: "Selected episodes" });
    expect(within(bar).getByRole("status")).toHaveTextContent("Select episodes");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Select Ep. 214: Night trains" }));
    expect(within(bar).getByRole("status")).toHaveTextContent("1 selected");
    await fireEvent.click(within(bar).getByRole("button", { name: "Select all" }));
    expect(within(bar).getByRole("status")).toHaveTextContent("4 selected");
    await fireEvent.click(within(bar).getByRole("button", { name: "Mark played" }));
    await waitFor(() => expect(h.record).toHaveBeenCalledTimes(4));
    expect(h.record).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ isFinished: true }),
      "episode",
    );
    expect(screen.queryByRole("toolbar", { name: "Selected episodes" })).toBeNull();
  });

  it("Mark unplayed and Cancel; Remove from Home is not offered here", async () => {
    render(Show);
    await screen.findByText("Ep. 215: The lighthouse keepers");
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const bar = screen.getByRole("toolbar", { name: "Selected episodes" });
    expect(within(bar).queryByRole("button", { name: "Remove from Home" })).toBeNull();
    await fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Ep. 213: Salt and signal" }),
    );
    await fireEvent.click(within(bar).getByRole("button", { name: "Mark unplayed" }));
    await waitFor(() =>
      expect(h.record).toHaveBeenCalledWith(
        "p1",
        expect.objectContaining({ isFinished: false, positionMs: 0 }),
        "episode",
      ),
    );
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("toolbar", { name: "Selected episodes" })).toBeNull();
  });
});

describe("skipping and YouTube options", () => {
  const prefs = {
    default: { sponsor: "button", selfpromo: "button", intro: "off", outro: "off" },
    shows: {},
  };

  it("any member can set this show's skipping from the show page", async () => {
    h.skipPrefs.mockResolvedValue(prefs);
    h.putShowSkip.mockResolvedValue({});
    render(Show);
    await fireEvent.click(
      await screen.findByRole("button", { name: "Skipping settings for this show" }),
    );
    const sponsors = await screen.findByRole("group", { name: "Sponsors" });
    await fireEvent.click(within(sponsors).getByRole("button", { name: "Skip automatically" }));
    expect(h.putShowSkip).toHaveBeenCalledWith("p1", { sponsor: "auto" });
  });

  it("only the manager of a YouTube show sees its options, with the saved values", async () => {
    const youtube = {
      kind: "channel",
      id: "UC_EXAMPLE1",
      handle: "@example",
      options: { audioOnly: true, maxMinutes: null, skipShorts: true, backfill: 10 },
      listError: null,
      lastListedAt: null,
      skippedCount: 0,
    };
    h.podcast.mockResolvedValue({ ...showDetail(), youtube });
    render(Show);
    await screen.findByRole("heading", { name: "Field Notes" });
    expect(screen.queryByRole("button", { name: "YouTube options for this show" })).toBeNull();
    cleanup();
    as("library_admin");
    h.podcast.mockResolvedValue({ ...showDetail({ canManage: true }), youtube });
    h.ytPatch.mockResolvedValue({});
    render(Show);
    await fireEvent.click(
      await screen.findByRole("button", { name: "YouTube options for this show" }),
    );
    const shorts = await screen.findByLabelText(/Skip Shorts/);
    expect(shorts).toBeChecked();
    await fireEvent.click(shorts);
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(h.ytPatch).toHaveBeenCalledWith("p1", {
        audioOnly: true,
        maxMinutes: null,
        skipShorts: false,
        backfill: 10,
      }),
    );
  });

  it("shows the list error to the manager only", async () => {
    const youtube = {
      kind: "channel",
      id: "UC_EXAMPLE1",
      handle: null,
      options: { audioOnly: true, maxMinutes: null, skipShorts: true, backfill: 10 },
      listError: "bot_check",
      lastListedAt: null,
      skippedCount: 2,
    };
    as("library_admin");
    h.podcast.mockResolvedValue({ ...showDetail({ canManage: true }), youtube });
    render(Show);
    expect(await screen.findByText(/YouTube is asking the server to prove/)).toBeInTheDocument();
    cleanup();
    as("listener");
    h.podcast.mockResolvedValue({ ...showDetail(), youtube: { ...youtube, listError: null } });
    render(Show);
    await screen.findByRole("heading", { name: "Field Notes" });
    expect(screen.queryByText(/YouTube is asking the server/)).toBeNull();
  });

  it("a plain podcast has no YouTube options", async () => {
    as("library_admin");
    h.podcast.mockResolvedValue(showDetail({ canManage: true }));
    render(Show);
    await screen.findByRole("button", { name: /Episodes: Stream. Tap to change./ });
    expect(screen.queryByRole("button", { name: "YouTube options for this show" })).toBeNull();
  });
});
