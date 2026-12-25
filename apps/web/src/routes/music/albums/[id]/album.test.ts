import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  album: vi.fn(),
  status: { v: "none" as string },
  rec: { v: undefined as unknown },
  stale: { v: false as boolean },
  downloaded: { v: new Set<string>() },
  offline: { v: false },
  start: vi.fn(),
  remove: vi.fn(),
  playContext: vi.fn(),
  startRadio: vi.fn(() => Promise.resolve(true)),
  toggleShuffle: vi.fn(),
  openFull: vi.fn(),
  mp: {
    shuffle: false,
    current: null as { id: string } | null,
    playing: false,
    stopped: false,
    isCurrentContext: (_t: string, _id: string): boolean => false,
    play: vi.fn(),
  },
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({
  page: { params: { id: "a1" }, url: new URL("http://x/music/albums/a1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { album: h.album },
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
    statusOf: () => h.status.v,
    recordOf: () => h.rec.v,
    progressOf: () => ({ bytesDone: 0, bytesTotal: 10, tracksDone: 1, tracksTotal: 3, pct: 10 }),
    skippedCount: () => 0,
    isStale: () => h.stale.v,
    isTrackDownloaded: (id: string) => h.downloaded.v.has(id),
    start: h.start,
    remove: h.remove,
    cancel: vi.fn(),
    update: vi.fn(),
    markGone: vi.fn(),
  },
}));
vi.mock("$lib/player/engine.svelte", () => ({ player: { openFull: h.openFull } }));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: {
    get shuffle() {
      return h.mp.shuffle;
    },
    get current() {
      return h.mp.current;
    },
    get playing() {
      return h.mp.playing;
    },
    get stopped() {
      return h.mp.stopped;
    },
    isCurrentContext: (t: string, id: string) => h.mp.isCurrentContext(t, id),
    play: h.mp.play,
    startRadio: h.startRadio,
    playContext: h.playContext,
    toggleShuffle: h.toggleShuffle,
  },
}));
vi.mock("$lib/music/AddToPlaylistSheet.svelte", async () => ({
  default: (await import("$lib/testing/Empty.svelte")).default,
}));
vi.mock("$lib/ui/toast.svelte", () => ({ toast: { show: vi.fn() } }));
vi.mock(
  "$lib/music/likes.svelte",
  async () => (await import("$lib/testing/likes-mock")).likesModule,
);

import { sharesStore } from "$lib/shares/store.svelte";
import { fakeLikes } from "$lib/testing/likes-mock";
import Page from "./+page.svelte";

function track(n: number, disc = 1) {
  return {
    id: `t${disc}${n}`,
    albumId: "a1",
    albumTitle: "Goldberg",
    libraryId: "l1",
    disc,
    number: n,
    title: `Song ${disc}-${n}`,
    artists: [{ id: "ar", name: "Bach" }],
    albumArtist: { id: "ar", name: "Bach" },
    durationMs: 65_000,
    size: 1000,
    mime: "audio/mpeg",
    coverHash: null,
    canDownload: true,
  };
}

function album(over: Record<string, unknown> = {}) {
  const tracks = (over.tracks as ReturnType<typeof track>[]) ?? [track(1), track(2)];
  return {
    kind: "album",
    id: "a1",
    libraryId: "l1",
    title: "Goldberg",
    albumArtist: { id: "ar", name: "Bach" },
    year: 1741,
    type: "album",
    trackCount: tracks.length,
    durationMs: 130_000,
    coverHash: null,
    addedAt: 1,
    discCount: 1,
    sizeBytes: 2000,
    canDownload: true,
    ...over,
    tracks,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.album.mockResolvedValue(album());
  h.status.v = "none";
  h.rec.v = undefined;
  h.stale.v = false;
  h.downloaded.v = new Set();
  h.offline.v = false;
  h.mp.shuffle = false;
  h.mp.current = null;
  h.mp.isCurrentContext = () => false;
  fakeLikes.reset();
});

describe("Album track menu: Share a clip", () => {
  it("has no Share entry while sharing is off", async () => {
    sharesStore.reset();
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options for Song 1-2" }));
    const menu = within(screen.getByRole("dialog"));
    expect(menu.getByRole("button", { name: "Add to playlist" })).toBeInTheDocument();
    expect(menu.queryByRole("button", { name: /Share a clip/ })).toBeNull();
  });

  it("opens the Share sheet for that track when sharing is on", async () => {
    sharesStore.limits = {
      enabled: true,
      minMs: 5000,
      maxMusicMs: 60_000,
      maxSpokenMs: 300_000,
      ttlDays: 30,
      maxActive: 100,
      maxPlaylistTracks: 200,
    };
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options for Song 1-2" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: /Share a clip/ }),
    );
    expect(sharesStore.target).toMatchObject({
      kind: "track",
      id: "t12",
      title: "Song 1-2",
      subtitle: "Bach",
    });
    sharesStore.reset();
  });
});

describe("Album radio", () => {
  it("the menu's Start radio seeds a radio from the album", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    const menu = within(screen.getByRole("dialog"));
    await fireEvent.click(menu.getByRole("button", { name: "Start radio" }));
    expect(h.startRadio).toHaveBeenCalledWith({ type: "album", id: "a1" });
  });

  it("is disabled offline", async () => {
    h.offline.v = true;
    h.rec.v = { snapshot: album() };
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    const menu = within(screen.getByRole("dialog"));
    expect(menu.getByRole("button", { name: /Start radio/ })).toBeDisabled();
  });
});

describe("Album likes", () => {
  it("the menu's Like all likes every track on the album", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    const menu = within(screen.getByRole("dialog"));
    await fireEvent.click(menu.getByRole("button", { name: "Like all" }));
    expect(fakeLikes.setMany).toHaveBeenCalledWith(["t11", "t12"], true);
  });

  it("offers to remove them all once every track is liked", async () => {
    fakeLikes.liked = new Set(["t11", "t12"]);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More options" }));
    const menu = within(screen.getByRole("dialog"));
    await fireEvent.click(menu.getByRole("button", { name: "Remove all from Liked Songs" }));
    expect(fakeLikes.setMany).toHaveBeenCalledWith(["t11", "t12"], false);
  });

  it("the selection bar's Like all likes the picked songs", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Select songs" }));
    await fireEvent.click(screen.getByRole("button", { name: /Song 1-2/ }));
    await fireEvent.click(
      within(screen.getByRole("toolbar")).getByRole("button", { name: "Like all" }),
    );
    expect(fakeLikes.setMany).toHaveBeenCalledWith(["t12"], true);
  });
});

describe("Album detail", () => {
  it("shows the header, meta line and tracks", async () => {
    render(Page);
    expect(await screen.findByRole("heading", { name: "Goldberg" })).toBeInTheDocument();
    expect(screen.getByText("Album · 1741 · 2 tracks")).toBeInTheDocument();
    expect(screen.getByText("Song 1-2")).toBeInTheDocument();
    expect(screen.queryByText("Disc 1")).toBeNull();
  });

  it("adds Disc subheaders with more than one disc", async () => {
    h.album.mockResolvedValue(
      album({ discCount: 2, tracks: [track(1, 1), track(1, 2)], trackCount: 2 }),
    );
    render(Page);
    expect(await screen.findByText("Disc 1")).toBeInTheDocument();
    expect(screen.getByText("Disc 2")).toBeInTheDocument();
    expect(screen.getByText(/2 discs/)).toBeInTheDocument();
  });

  it("the shuffle toggle reflects and changes the shared state", async () => {
    h.mp.shuffle = true;
    render(Page);
    const btn = await screen.findByRole("button", { name: "Shuffle on" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(btn);
    expect(h.toggleShuffle).toHaveBeenCalled();
  });

  it("Play starts the album and opens the player; a row plays from that track", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Play album" }));
    await waitFor(() => expect(h.playContext).toHaveBeenCalled());
    expect(h.playContext.mock.calls[0]?.[1]).toBeNull();
    expect(h.openFull).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: /^\d+\s*Song 1-2/ }));
    expect(h.playContext.mock.calls[1]?.[1]).toBe("t12");
    expect(h.playContext.mock.calls[1]?.[0]).toMatchObject({ type: "album", id: "a1" });
  });

  it("highlights the current track", async () => {
    h.mp.current = { id: "t12" };
    h.mp.isCurrentContext = (t: string, id: string): boolean => t === "album" && id === "a1";
    render(Page);
    const row = await screen.findByRole("button", { name: /Song 1-2 · playing/ });
    expect(row).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /^\d+\s*Song 1-1/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("download states: none, in flight, complete", async () => {
    const view = render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Download album" }));
    expect(h.start).toHaveBeenCalledWith("album", expect.objectContaining({ id: "a1" }));
    expect(screen.getByText(/tap the download icon/)).toBeInTheDocument();
    view.unmount();

    h.status.v = "queued";
    h.rec.v = { note: "Waiting for Wi-Fi" };
    const v2 = render(Page);
    expect(await screen.findByText(/Waiting for Wi-Fi/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel download" })).toBeInTheDocument();
    v2.unmount();

    h.status.v = "complete";
    h.rec.v = {};
    h.stale.v = true;
    render(Page);
    expect(await screen.findByText("Downloaded to this phone")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update download" })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Remove album download" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(h.remove).toHaveBeenCalledWith("album", "a1");
  });

  it("offline: uses the downloaded snapshot and marks other tracks unavailable", async () => {
    h.offline.v = true;
    h.status.v = "complete";
    h.rec.v = { snapshot: album() };
    h.downloaded.v = new Set(["t11"]);
    render(Page);
    expect(await screen.findByRole("heading", { name: "Goldberg" })).toBeInTheDocument();
    expect(h.album).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^\d+\s*Song 1-2/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^\d+\s*Song 1-1/ })).toBeEnabled();
  });

  it("offline and not downloaded says You're offline", async () => {
    h.offline.v = true;
    render(Page);
    expect(await screen.findByText("You're offline")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go back" })).toBeInTheDocument();
  });
});

describe("genre chips", () => {
  it("links each genre to its page", async () => {
    h.album.mockResolvedValue(
      album({
        genres: [
          { id: "g1", name: "Baroque" },
          { id: "g2", name: "Classical" },
        ],
      }),
    );
    render(Page);
    const list = await screen.findByRole("list", { name: "Genres" });
    const links = within(list).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Baroque", "/music/genres/g1"],
      ["Classical", "/music/genres/g2"],
    ]);
  });

  it("shows none for an album without genres, or from an older offline snapshot", async () => {
    h.album.mockResolvedValue(album({ genres: [] }));
    render(Page);
    expect(await screen.findByRole("heading", { name: "Goldberg" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Genres" })).toBeNull();
    cleanup();
    h.offline.v = true;
    h.status.v = "complete";
    h.rec.v = { snapshot: album() };
    render(Page);
    expect(await screen.findByRole("heading", { name: "Goldberg" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Genres" })).toBeNull();
  });
});
