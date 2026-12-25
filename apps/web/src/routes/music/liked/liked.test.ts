import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  listLikes: vi.fn(),
  playLiked: vi.fn(),
  openFull: vi.fn(),
  goto: vi.fn(),
  startRadio: vi.fn((..._a: unknown[]) => Promise.resolve(true)),
  start: vi.fn((..._a: unknown[]) => Promise.resolve()),
  isStale: vi.fn((..._a: unknown[]) => false),
  status: { v: "none" as string },
  rec: { v: undefined as unknown },
  downloaded: { v: new Set<string>() },
}));

vi.mock("$lib/offline/foreground", () => ({ DownloadError: class extends Error {} }));
vi.mock("$lib/offline/music-downloads.svelte", () => ({
  musicDownloads: {
    statusOf: () => h.status.v,
    recordOf: () => h.rec.v,
    progressOf: () => ({ bytesDone: 0, bytesTotal: 10, tracksDone: 1, tracksTotal: 2, pct: 10 }),
    skippedCount: () => 0,
    isStale: (...a: unknown[]) => h.isStale(...a),
    isTrackDownloaded: (id: string) => h.downloaded.v.has(id),
    start: (...a: unknown[]) => h.start(...a),
    remove: vi.fn(),
    cancel: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { listLikes: h.listLikes },
}));
vi.mock("$lib/music/play", () => ({ playLiked: (...a: unknown[]) => h.playLiked(...a) }));
vi.mock("$lib/player/engine.svelte", () => ({ player: { openFull: h.openFull } }));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: {
    shuffle: false,
    current: null,
    playing: false,
    stopped: false,
    isCurrentContext: () => false,
    play: vi.fn(),
    startRadio: (...a: unknown[]) => h.startRadio(...a),
  },
}));
vi.mock("$lib/music/AddToPlaylistSheet.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock(
  "$lib/music/likes.svelte",
  async () => (await import("$lib/testing/likes-mock")).likesModule,
);

import { session } from "$lib/auth/session.svelte";
import { clearPagedCache } from "$lib/music/paged.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import { fakeLikes } from "$lib/testing/likes-mock";
import Page from "./+page.svelte";

function track(id: string, title: string) {
  return {
    id,
    albumId: "al1",
    albumTitle: "Nocturnes",
    libraryId: "l1",
    disc: 1,
    number: 1,
    title,
    artists: [{ id: "ar", name: "Chopin" }],
    albumArtist: { id: "ar", name: "Chopin" },
    durationMs: 60_000,
    size: 1,
    mime: "audio/mpeg",
    coverHash: null,
    canDownload: true,
  };
}

const page = (over: Record<string, unknown> = {}) => ({
  tracks: [track("t1", "One"), track("t2", "Two")],
  total: 2,
  unavailableCount: 0,
  updatedAt: 1,
  durationMs: 120_000,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  clearPagedCache();
  fakeLikes.reset();
  fakeLikes.liked = new Set(["t1", "t2"]);
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1" } as never;
  h.listLikes.mockResolvedValue(page());
  h.status.v = "none";
  h.rec.v = undefined;
  h.downloaded.v = new Set();
  h.isStale.mockReturnValue(false);
});
afterEach(cleanup);

describe("Liked Songs radio and offline", () => {
  it("Start radio seeds a radio from Liked Songs", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: /Start radio/ }));
    expect(h.startRadio).toHaveBeenCalledWith({ type: "liked" });
  });

  it("a song's menu has Start radio for that track", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More for One" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Start radio" }),
    );
    expect(h.startRadio).toHaveBeenCalledWith({ type: "track", id: "t1" });
  });

  it("offline, Start radio is disabled", async () => {
    session.onlineFlag = false;
    render(Page);
    expect(await screen.findByRole("button", { name: /Start radio/ })).toBeDisabled();
  });

  it("shows the download control and saves the whole list as a playlist-shaped snapshot", async () => {
    render(Page);
    const dl = await screen.findByRole("button", { name: "Download playlist" });
    await fireEvent.click(dl);
    expect(h.start).toHaveBeenCalledWith(
      "playlist",
      expect.objectContaining({
        id: "liked",
        name: "Liked Songs",
        kind: "liked",
        updatedAt: 1,
        tracks: expect.arrayContaining([expect.objectContaining({ id: "t1" })]),
      }),
    );
  });

  it("offers Update download when the stored copy is stale, and never re-downloads by itself", async () => {
    h.status.v = "complete";
    h.rec.v = { snapshot: { id: "liked", updatedAt: 0, tracks: [] } };
    h.isStale.mockReturnValue(true);
    render(Page);
    expect(await screen.findByRole("button", { name: "Update download" })).toBeInTheDocument();
    expect(h.isStale).toHaveBeenCalledWith("playlist", expect.objectContaining({ id: "liked" }));
    expect(h.start).not.toHaveBeenCalled();
  });

  it("offline with a downloaded copy shows it and plays it from the snapshot", async () => {
    session.onlineFlag = false;
    h.status.v = "complete";
    h.downloaded.v = new Set(["t1"]);
    h.rec.v = { snapshot: { ...page(), id: "liked", name: "Liked Songs", kind: "liked" } };
    render(Page);
    const row = await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(row);
    expect(h.playLiked).toHaveBeenCalledWith(
      expect.objectContaining({
        startId: "t1",
        tracks: [expect.objectContaining({ id: "t1" })],
      }),
    );
    expect(h.listLikes).not.toHaveBeenCalled();
  });
});

describe("Liked Songs page", () => {
  it("shows a loading state, then the list newest-liked first", async () => {
    let release: (v: unknown) => void = () => {};
    h.listLikes.mockReturnValue(new Promise((r) => (release = r)));
    render(Page);
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    release(page());
    expect(await screen.findByRole("button", { name: /^One/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Two/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Liked Songs" })).toBeInTheDocument();
    expect(screen.getByText(/2 songs/)).toBeInTheDocument();
    expect(h.listLikes.mock.calls[0]?.[0]).toEqual({
      limit: 50,
      offset: 0,
      sort: "liked",
      order: "desc",
    });
  });

  it("shows the empty-state text when nothing is liked", async () => {
    h.listLikes.mockResolvedValue(page({ tracks: [], total: 0, durationMs: 0 }));
    render(Page);
    expect(
      await screen.findByText("Tap the heart on any song to save it here."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play Liked Songs" })).toBeDisabled();
  });

  it("changing the sort refetches with that sort and its natural order", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "artist" } });
    await waitFor(() =>
      expect(h.listLikes).toHaveBeenLastCalledWith(
        { limit: 50, offset: 0, sort: "artist", order: "asc" },
        expect.anything(),
      ),
    );
    await fireEvent.change(screen.getByLabelText("Order"), { target: { value: "desc" } });
    await waitFor(() =>
      expect(h.listLikes).toHaveBeenLastCalledWith(
        { limit: 50, offset: 0, sort: "artist", order: "desc" },
        expect.anything(),
      ),
    );
  });

  it("Play, Shuffle and a row start the Liked Songs context", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Play Liked Songs" }));
    await waitFor(() => expect(h.playLiked).toHaveBeenCalledTimes(1));
    const first = h.playLiked.mock.calls[0]?.[0] as {
      shuffle: boolean;
      sort: string;
      order: string;
      tracks: { id: string }[];
    };
    expect(first).toMatchObject({ shuffle: false, sort: "liked", order: "desc" });
    expect(first.tracks.map((t) => t.id)).toEqual(["t1", "t2"]);
    await waitFor(() => expect(h.openFull).toHaveBeenCalled());

    await fireEvent.click(screen.getByRole("button", { name: /Shuffle/ }));
    await waitFor(() => expect(h.playLiked).toHaveBeenCalledTimes(2));
    expect(h.playLiked.mock.calls[1]?.[0]).toMatchObject({ shuffle: true });

    await fireEvent.click(screen.getByRole("button", { name: /^Two/ }));
    await waitFor(() => expect(h.playLiked).toHaveBeenCalledTimes(3));
    expect(h.playLiked.mock.calls[2]?.[0]).toMatchObject({ startId: "t2" });
  });

  it("when only part of the list is loaded, the server is asked for the rest", async () => {
    h.listLikes.mockResolvedValue(page({ total: 90 }));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: /^One/ }));
    await waitFor(() => expect(h.playLiked).toHaveBeenCalled());
    const arg = h.playLiked.mock.calls[0]?.[0] as { tracks?: unknown } | undefined;
    expect(arg?.tracks).toBeUndefined();
  });

  it("rows have a heart and a menu with Remove from Liked Songs", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    const hearts = screen.getAllByRole("button", { name: "Remove from Liked Songs" });
    expect(hearts).toHaveLength(2);
    await fireEvent.click(hearts[0] as HTMLElement);
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
    await fireEvent.click(screen.getByRole("button", { name: "More for Two" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from Liked Songs" }),
    );
    expect(fakeLikes.toggle).toHaveBeenLastCalledWith("t2");
  });
});

describe("Liked Songs page offline", () => {
  it("shows the cached list, without asking the server", async () => {
    const first = render(Page);
    await screen.findByRole("button", { name: /^One/ });
    first.unmount();
    h.listLikes.mockClear();

    session.onlineFlag = false;
    fakeLikes.canEdit = false;
    render(Page);
    expect(await screen.findByRole("button", { name: /^One/ })).toBeInTheDocument();
    expect(h.listLikes).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: /^Two/ }));
    await waitFor(() => expect(h.playLiked).toHaveBeenCalled());
    // offline plays exactly what is shown
    const arg = h.playLiked.mock.calls[0]?.[0] as { tracks?: unknown[] } | undefined;
    expect(arg?.tracks).toHaveLength(2);
  });

  it("without a cached list shows the offline state", async () => {
    session.onlineFlag = false;
    fakeLikes.canEdit = false;
    render(Page);
    expect(await screen.findByText("You're offline")).toBeInTheDocument();
    expect(h.listLikes).not.toHaveBeenCalled();
    expect(screen.queryByText("Tap the heart on any song to save it here.")).toBeNull();
  });
});

describe("Liked Songs: Share playlist", () => {
  afterEach(() => sharesStore.reset());
  const on = (max = 200) => {
    sharesStore.limits = {
      enabled: true,
      minMs: 5000,
      maxMusicMs: 60_000,
      maxSpokenMs: 300_000,
      ttlDays: 30,
      maxActive: 100,
      maxPlaylistTracks: max,
    };
  };

  it("has no menu button when playlist sharing is off", async () => {
    sharesStore.reset();
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    expect(screen.queryByRole("button", { name: "More options" })).toBeNull();
    cleanup();
    on(0);
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    expect(screen.queryByRole("button", { name: "More options" })).toBeNull();
  });

  it("opens the sheet for Liked Songs", async () => {
    on();
    render(Page);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    await fireEvent.click(screen.getByRole("button", { name: "Share playlist" }));
    expect(sharesStore.target).toMatchObject({
      kind: "playlist",
      id: "liked",
      title: "Liked Songs",
      playlist: { trackCount: 2, liked: true },
    });
  });
});
