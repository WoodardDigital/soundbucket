import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  playlist: vi.fn(),
  rename: vi.fn(),
  del: vi.fn(),
  removeTrack: vi.fn(),
  add: vi.fn(),
  reorder: vi.fn(),
  setCover: vi.fn(),
  goto: vi.fn(),
  show: vi.fn(),
  offline: { v: false },
  playContext: vi.fn(),
  startRadio: vi.fn((..._a: unknown[]) => Promise.resolve(true)),
}));

vi.mock("$app/navigation", () => ({ goto: h.goto }));
vi.mock("$app/state", () => ({
  page: { params: { id: "p1" }, url: new URL("http://x/music/playlists/p1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    playlist: h.playlist,
    renamePlaylist: h.rename,
    deletePlaylist: h.del,
    removeFromPlaylist: h.removeTrack,
    addToPlaylist: h.add,
    reorderPlaylist: h.reorder,
    setPlaylistCover: h.setCover,
    albums: vi.fn(),
  },
}));
vi.mock("$lib/auth/session.svelte", () => ({
  session: {
    get offline() {
      return h.offline.v;
    },
  },
}));
vi.mock("$lib/offline/foreground", () => ({ DownloadError: class extends Error {} }));
vi.mock("$lib/offline/music-downloads.svelte", () => ({
  musicDownloads: {
    statusOf: () => "none",
    recordOf: () => undefined,
    progressOf: () => ({ bytesDone: 0, bytesTotal: 0, tracksDone: 0, tracksTotal: 0, pct: 0 }),
    skippedCount: () => 0,
    isStale: () => false,
    isTrackDownloaded: () => false,
    downloadedTracks: () => [],
    markGone: vi.fn(),
  },
}));
vi.mock("$lib/player/engine.svelte", () => ({ player: { openFull: vi.fn() } }));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: {
    shuffle: false,
    current: null,
    playing: false,
    stopped: false,
    isCurrentContext: () => false,
    playContext: h.playContext,
    startRadio: (...a: unknown[]) => h.startRadio(...a),
    toggleShuffle: vi.fn(),
  },
}));
vi.mock("$lib/music/AddToPlaylistSheet.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/ui/toast.svelte", () => ({ toast: { show: h.show } }));
vi.mock(
  "$lib/music/likes.svelte",
  async () => (await import("$lib/testing/likes-mock")).likesModule,
);

import { ApiError } from "$lib/api/client";
import { sharesStore } from "$lib/shares/store.svelte";
import { fakeLikes } from "$lib/testing/likes-mock";
import Page from "./+page.svelte";

function track(n: number) {
  return {
    id: `t${n}`,
    albumId: `al${n}`,
    albumTitle: `Album ${n}`,
    libraryId: "l1",
    disc: 1,
    number: 1,
    title: `Song ${n}`,
    artists: [{ id: "ar", name: "Bach" }],
    albumArtist: { id: "ar", name: "Bach" },
    durationMs: 60_000,
    size: 1,
    mime: "audio/mpeg",
    coverHash: null,
    canDownload: true,
  };
}

function pl(over: Record<string, unknown> = {}) {
  const tracks = (over.tracks as ReturnType<typeof track>[]) ?? [track(1), track(2)];
  return {
    id: "p1",
    name: "Road trip",
    trackCount: tracks.length,
    durationMs: 120_000,
    updatedAt: 5,
    createdAt: 1,
    unavailableCount: 0,
    unavailableIds: [] as string[],
    ...over,
    tracks,
  };
}

async function rowMenu(title: string, item: string) {
  await fireEvent.click(await screen.findByRole("button", { name: `More options for ${title}` }));
  await fireEvent.click(screen.getByRole("button", { name: item }));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.offline.v = false;
  h.playlist.mockResolvedValue(pl());
  fakeLikes.reset();
});

describe("Playlist cover", () => {
  const withArt = () =>
    pl({
      tracks: [
        { ...track(1), coverHash: "h1" },
        { ...track(2), coverHash: "h2" },
      ],
    });
  const header = (c: HTMLElement) => c.querySelector(".art img");

  it("Choose cover offers the playlist's albums, then sets the pick on the header", async () => {
    h.playlist.mockResolvedValue(withArt());
    h.setCover.mockResolvedValue({
      id: "p1",
      name: "Road trip",
      trackCount: 2,
      durationMs: 120_000,
      updatedAt: 9,
      coverAlbumId: "al2",
      coverHash: "h2",
    });
    const { container } = render(Page);
    await screen.findByRole("heading", { name: "Road trip" });
    expect(header(container)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    await fireEvent.click(screen.getByRole("button", { name: "Choose cover" }));
    const grid = await screen.findByRole("list", { name: "From this playlist" });
    expect(within(grid).getAllByRole("button")).toHaveLength(2);
    await fireEvent.click(within(grid).getByRole("button", { name: "Album 2" }));
    expect(h.setCover).toHaveBeenCalledWith("p1", "al2");
    await waitFor(() => expect(header(container)?.getAttribute("src")).toContain("/al2/cover"));
    expect(h.show).toHaveBeenCalledWith("Cover updated");
  });

  it("draws the stored cover in the header", async () => {
    h.playlist.mockResolvedValue({ ...withArt(), coverAlbumId: "al1", coverHash: "h1" });
    const { container } = render(Page);
    await screen.findByRole("heading", { name: "Road trip" });
    expect(header(container)?.getAttribute("src")).toContain("/al1/cover");
  });
});

describe("Playlist radio", () => {
  it("the row menu's Start radio seeds a radio from that track", async () => {
    render(Page);
    await rowMenu("Song 2", "Start radio");
    expect(h.startRadio).toHaveBeenCalledWith({ type: "track", id: "t2" });
  });
});

describe("Playlist likes", () => {
  it("a row's heart toggles through the store and shows the state", async () => {
    fakeLikes.liked = new Set(["t2"]);
    render(Page);
    await screen.findByRole("heading", { name: "Road trip" });
    const hearts = screen.getAllByRole("button", { name: /^(Like|Remove from Liked Songs)$/ });
    expect(hearts[0]).toHaveAttribute("aria-pressed", "false");
    expect(hearts[1]).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(hearts[0] as HTMLElement);
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
  });

  it("the row menu has Like, and Remove from Liked Songs for a liked track", async () => {
    fakeLikes.liked = new Set(["t2"]);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options for Song 1" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Like" }));
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
    await fireEvent.click(screen.getByRole("button", { name: "More options for Song 2" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from Liked Songs" }),
    );
    expect(fakeLikes.toggle).toHaveBeenLastCalledWith("t2");
  });
});

describe("Playlist detail", () => {
  it("shows name, counts and rows", async () => {
    render(Page);
    expect(await screen.findByRole("heading", { name: "Road trip" })).toBeInTheDocument();
    expect(screen.getByText("2 songs · 2 min")).toBeInTheDocument();
    expect(screen.getByText("Bach · Album 1")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/)).toBeNull();
  });

  it("shows the empty state", async () => {
    h.playlist.mockResolvedValue(pl({ tracks: [] }));
    render(Page);
    expect(
      await screen.findByText("Nothing here yet. Add songs from an album or the Songs tab."),
    ).toBeInTheDocument();
  });

  it("shows the unavailable line", async () => {
    h.playlist.mockResolvedValue(pl({ unavailableCount: 2, unavailableIds: ["x", "y"] }));
    render(Page);
    expect(await screen.findByText(/2 unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/They'll return if the files come back/)).toBeInTheDocument();
  });

  it("removes without confirming and offers Undo, which re-adds the song", async () => {
    h.removeTrack.mockResolvedValue(undefined);
    h.add.mockResolvedValue({ added: 1, skipped: 0 });
    render(Page);
    await rowMenu("Song 1", "Remove from playlist");
    await waitFor(() => expect(h.removeTrack).toHaveBeenCalledWith("p1", "t1"));
    await waitFor(() => expect(screen.queryByText("Song 1")).toBeNull());
    const opts = h.show.mock.calls.at(-1)?.[1] as { action: { label: string; run: () => void } };
    expect(opts.action.label).toBe("Undo");
    opts.action.run();
    await waitFor(() => expect(h.add).toHaveBeenCalledWith("p1", { trackIds: ["t1"] }));
    await waitFor(() => expect(h.playlist).toHaveBeenCalledTimes(2));
  });

  it("renames, and shows a name conflict", async () => {
    h.rename.mockRejectedValueOnce(new ApiError({ kind: "http", status: 409, code: "name_taken" }));
    h.rename.mockResolvedValueOnce({ id: "p1", name: "Long drive", updatedAt: 9 });
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    await fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const input = screen.getByLabelText("Name");
    await fireEvent.input(input, { target: { value: "Taken" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("You already have a playlist with that name."),
    ).toBeInTheDocument();
    await fireEvent.input(input, { target: { value: "Long drive" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("heading", { name: "Long drive" })).toBeInTheDocument();
    expect(h.rename).toHaveBeenLastCalledWith("p1", "Long drive");
  });

  it("deletes after a confirm sheet", async () => {
    h.del.mockResolvedValue(undefined);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    await fireEvent.click(screen.getByRole("button", { name: "Delete playlist" }));
    expect(h.del).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.del).toHaveBeenCalledWith("p1"));
    expect(h.goto).toHaveBeenCalledWith("/music?tab=playlists", expect.anything());
  });

  it("Move down sends the full order including unavailable ids", async () => {
    h.playlist.mockResolvedValue(pl({ unavailableCount: 1, unavailableIds: ["gone"] }));
    h.reorder.mockResolvedValue(
      pl({ tracks: [track(2), track(1)], unavailableCount: 1, unavailableIds: ["gone"] }),
    );
    render(Page);
    await rowMenu("Song 1", "Move down");
    await waitFor(() => expect(h.reorder).toHaveBeenCalledWith("p1", ["t2", "t1", "gone"]));
    const rows = await screen.findAllByRole("button", { name: /^Song \d/ });
    expect(rows[0]).toHaveTextContent("Song 2");
  });

  it("refetches on 409 order_mismatch", async () => {
    h.reorder.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "order_mismatch" }),
    );
    render(Page);
    await rowMenu("Song 2", "Move up");
    await waitFor(() => expect(h.playlist).toHaveBeenCalledTimes(2));
    expect(h.show).toHaveBeenCalledWith("The playlist changed. Reloaded.");
  });

  it("rolls back on other failures", async () => {
    h.reorder.mockRejectedValue(new ApiError({ kind: "network" }));
    render(Page);
    await rowMenu("Song 2", "Move up");
    await waitFor(() => expect(h.show).toHaveBeenCalledWith("Couldn't save the new order"));
    const rows = await screen.findAllByRole("button", { name: /^Song \d/ });
    expect(rows[0]).toHaveTextContent("Song 1");
  });

  it("has no drag handles offline", async () => {
    h.offline.v = true;
    render(Page);
    // offline and not downloaded: nothing to show
    expect(await screen.findByText("You're offline")).toBeInTheDocument();
  });

  it("has a drag handle per row online", async () => {
    render(Page);
    expect(await screen.findByRole("button", { name: "Reorder Song 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reorder Song 2" })).toBeInTheDocument();
  });
});

describe("Playlist: Share playlist", () => {
  const limits = {
    enabled: true,
    minMs: 5000,
    maxMusicMs: 60_000,
    maxSpokenMs: 300_000,
    ttlDays: 30,
    maxActive: 100,
    maxPlaylistTracks: 200,
  };
  const items = async () => {
    render(Page);
    await screen.findByRole("heading", { name: "Road trip" });
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
  };
  afterEach(() => sharesStore.reset());

  it("is not in the menu until the server allows playlist sharing", async () => {
    sharesStore.reset();
    await items();
    expect(screen.queryByRole("button", { name: "Share playlist" })).toBeNull();
    cleanup();
    sharesStore.limits = { ...limits, maxPlaylistTracks: 0 };
    await items();
    expect(screen.queryByRole("button", { name: "Share playlist" })).toBeNull();
  });

  it("opens the sheet for the whole playlist with its song count and longest song", async () => {
    sharesStore.limits = { ...limits };
    await items();
    await fireEvent.click(screen.getByRole("button", { name: "Share playlist" }));
    expect(sharesStore.target).toMatchObject({
      kind: "playlist",
      id: "p1",
      title: "Road trip",
      playlist: { trackCount: 2, longestMs: 60_000, liked: false },
    });
  });

  it("is there for a smart playlist too", async () => {
    sharesStore.limits = { ...limits };
    h.playlist.mockResolvedValue(
      pl({ kind: "smart", rules: { sort: { field: "title", dir: "asc" } } }),
    );
    await items();
    expect(screen.getByRole("button", { name: "Share playlist" })).toBeInTheDocument();
  });
});
