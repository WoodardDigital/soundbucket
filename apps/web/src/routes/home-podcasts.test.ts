import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { home, loadEpisodeById } = vi.hoisted(() => ({ home: vi.fn(), loadEpisodeById: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { home },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById: vi.fn(), loadEpisodeById, openFull: vi.fn() },
}));

import { session } from "$lib/auth/session.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { episode, podcastLib } from "$lib/testing/podcast-fixtures";
import Home from "./+page.svelte";

afterEach(() => {
  cleanup();
  episodeDownloads.records = [];
});

const bookLib = { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true };
const musicLib = { id: "l2", name: "Music", kind: "music", role: "listener", canDownload: true };
const book = (id: string, title: string, progress: unknown = null) => ({
  id,
  libraryId: "l1",
  kind: "book" as const,
  title,
  subtitle: null,
  authors: [{ id: "a", name: "Author" }],
  narrators: [],
  series: [],
  durationMs: 10_000_000,
  coverHash: null,
  addedAt: 1,
  progress,
});
const started = { positionMs: 5_000_000, durationMs: 10_000_000, isFinished: false, updatedAt: 5 };
const epStarted = episode({
  id: "ec1",
  title: "Night trains",
  podcastTitle: "Field Notes",
  durationMs: 40 * 60_000,
  progress: { positionMs: 12 * 60_000, durationMs: 40 * 60_000, isFinished: false, updatedAt: 9 },
});

function libs(...l: unknown[]) {
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", displayName: "Lee", libraries: l } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  libs(bookLib, podcastLib());
  home.mockResolvedValue({
    continueListening: [book("b2", "Persuasion", started), epStarted],
    recentlyAdded: [book("b1", "Emma")],
    shortcuts: [],
    newEpisodes: [
      episode({ id: "n1", title: "The lighthouse keepers", pubDate: Date.now() }),
      episode({ id: "n2", title: "Tide tables", podcastTitle: "Harbour Radio", podcastId: "p5" }),
    ],
  });
});

const chips = () => screen.getByRole("group", { name: "Show" });

describe("Home with podcasts", () => {
  it("shows a Podcasts chip only when the user has a podcast library (and Music only with music)", async () => {
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    const names = within(chips())
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(names).toEqual(["All", "Books", "Podcasts"]);
    cleanup();
    libs(bookLib, musicLib, podcastLib());
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    expect(
      within(chips())
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["All", "Books", "Music", "Podcasts"]);
    cleanup();
    libs(bookLib);
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    expect(screen.queryByRole("group", { name: "Show" })).toBeNull();
  });

  it("Continue listening mixes books and episodes, an episode card shows the show and time left", async () => {
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    expect(screen.getByText(/50% · 1h 23m left/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Night trains, Field Notes · 28 min left/ }),
    ).toHaveAttribute("href", "/podcasts/p1");
    await fireEvent.click(screen.getByRole("button", { name: "Play Night trains" }));
    expect(loadEpisodeById).toHaveBeenCalledWith("ec1", { autoplay: true });
  });

  it("episode cards show the downloaded check", async () => {
    (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.set("ec1", {
      status: "complete",
      episodeId: "ec1",
    });
    episodeDownloads.records = [{ status: "complete", episodeId: "ec1" } as never];
    try {
      render(Home);
      const link = await screen.findByRole("link", { name: /Night trains/ });
      expect(within(link).getByRole("img", { name: "Downloaded" })).toBeInTheDocument();
    } finally {
      (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs.clear();
    }
  });

  it("New episodes lists up to 12 rows with play and download buttons", async () => {
    render(Home);
    expect(await screen.findByRole("heading", { name: "New episodes" })).toBeInTheDocument();
    expect(screen.getByText("Field Notes · Today · 46 min")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play Tide tables" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Download episode" })).toHaveLength(2);
  });

  it("hides New episodes when there are none", async () => {
    home.mockResolvedValue({
      continueListening: [],
      recentlyAdded: [book("b1", "Emma")],
      shortcuts: [],
      newEpisodes: [],
    });
    render(Home);
    await screen.findByRole("heading", { name: "Recently added" });
    expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull();
  });

  it("the Podcasts chip keeps only episodes; Books hides episodes and New episodes; Music hides Continue", async () => {
    libs(bookLib, musicLib, podcastLib());
    render(Home);
    await screen.findByRole("heading", { name: "Continue listening" });
    await fireEvent.click(screen.getByRole("button", { name: "Podcasts" }));
    expect(screen.getByRole("button", { name: "Play Night trains" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play Persuasion" })).toBeNull();
    expect(screen.getByRole("heading", { name: "New episodes" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recently added" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Books" }));
    expect(screen.getByRole("button", { name: "Play Persuasion" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play Night trains" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Music" }));
    expect(screen.queryByRole("heading", { name: "Continue listening" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByRole("heading", { name: "New episodes" })).toBeInTheDocument();
  });

  it("filter is not persisted", async () => {
    render(Home);
    await fireEvent.click(await screen.findByRole("button", { name: "Podcasts" }));
    expect(localStorage.length).toBe(0);
    cleanup();
    render(Home);
    expect(await screen.findByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
