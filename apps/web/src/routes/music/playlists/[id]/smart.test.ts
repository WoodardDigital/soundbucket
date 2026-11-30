/** The playlist page for a smart playlist (8b.3). */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  playlist: vi.fn(),
  freeze: vi.fn(),
  reshuffle: vi.fn(),
  update: vi.fn(),
  preview: vi.fn(),
  goto: vi.fn(),
  show: vi.fn(),
  offline: { v: false },
  playContext: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: h.goto }));
vi.mock("$app/state", () => ({
  page: { params: { id: "sp1" }, url: new URL("http://x/music/playlists/sp1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    playlist: h.playlist,
    freezePlaylist: h.freeze,
    reshufflePlaylist: h.reshuffle,
    updatePlaylist: h.update,
    previewSmartPlaylist: h.preview,
    musicSearch: vi.fn(),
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

import { fakeLikes } from "$lib/testing/likes-mock";
import { playlist, track } from "$lib/testing/music-fixtures";
import Page from "./+page.svelte";

const tracks = [track({ id: "t1", title: "Song 1" }), track({ id: "t2", title: "Song 2" })];

function rules(field: "added" | "random" = "added") {
  return {
    match: "all" as const,
    rules: [{ field: "genre" as const, op: "contains" as const, value: "Jazz" }],
    sort: { field, order: "desc" as const },
    limit: 100,
  };
}

function smart(sortField: "added" | "random" = "added") {
  return playlist("sp1", tracks, {
    name: "Jazz mix",
    kind: "smart",
    rules: rules(sortField),
    contentHash: "abc",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.offline.v = false;
  h.playlist.mockResolvedValue(smart());
  fakeLikes.reset();
});

describe("Smart playlist page", () => {
  it("shows a Smart badge, Edit rules and Save as playlist, but no Reshuffle for a non-random sort", async () => {
    render(Page);
    await screen.findByRole("heading", { name: "Jazz mix" });
    expect(screen.getByText("Smart")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit rules" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save as playlist" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reshuffle" })).toBeNull();
  });

  it("hides reorder handles and the remove and move actions", async () => {
    render(Page);
    await screen.findByRole("heading", { name: "Jazz mix" });
    expect(screen.queryByRole("button", { name: /^Reorder / })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "More options for Song 1" }));
    const menu = within(screen.getByRole("dialog"));
    expect(menu.queryByRole("button", { name: "Remove from playlist" })).toBeNull();
    expect(menu.queryByRole("button", { name: "Move up" })).toBeNull();
    expect(menu.queryByRole("button", { name: "Move down" })).toBeNull();
    expect(menu.getByRole("button", { name: "Go to album" })).toBeInTheDocument();
  });

  it("an ordinary playlist has none of the smart controls", async () => {
    h.playlist.mockResolvedValue(playlist("p1", tracks, { name: "Road trip" }));
    render(Page);
    await screen.findByRole("heading", { name: "Road trip" });
    expect(screen.queryByText("Smart")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit rules" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save as playlist" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Reorder / })).toHaveLength(2);
  });

  it("plays through the playlist context", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Play playlist" }));
    expect(h.playContext).toHaveBeenCalledWith(
      expect.objectContaining({ type: "playlist", id: "sp1", name: "Jazz mix", tracks }),
      null,
      { shuffle: false },
    );
  });

  it("Reshuffle (random sort only) calls the server, then reloads", async () => {
    h.playlist.mockResolvedValue(smart("random"));
    h.reshuffle.mockResolvedValue(smart("random"));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Reshuffle" }));
    expect(h.reshuffle).toHaveBeenCalledWith("sp1");
    await waitFor(() => expect(h.playlist).toHaveBeenCalledTimes(2));
  });

  it("Save as playlist freezes the playlist and opens the new one", async () => {
    h.freeze.mockResolvedValue(playlist("p9", tracks, { name: "Jazz mix (saved)" }));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Save as playlist" }));
    expect(h.freeze).toHaveBeenCalledWith("sp1");
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/music/playlists/p9"));
    expect(h.show).toHaveBeenCalledWith("Saved as Jazz mix (saved)");
  });

  it("a failed freeze toasts and stays put", async () => {
    h.freeze.mockRejectedValue(new Error("boom"));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Save as playlist" }));
    await waitFor(() =>
      expect(h.show).toHaveBeenCalledWith("Couldn't save as a playlist. Try again."),
    );
    expect(h.goto).not.toHaveBeenCalled();
  });

  it("Edit rules opens the editor filled from the detail, and saving updates then reloads", async () => {
    h.preview.mockResolvedValue({ total: 0, tracks: [] });
    h.update.mockResolvedValue({
      id: "sp1",
      name: "Jazz mix",
      trackCount: 2,
      durationMs: 1,
      updatedAt: 9,
      kind: "smart",
    });
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Edit rules" }));
    expect(await screen.findByRole("heading", { name: "Edit rules" })).toBeInTheDocument();
    expect(screen.getByLabelText("Rule 1 value")).toHaveValue("Jazz");
    expect(screen.getByLabelText("Playlist name")).toHaveValue("Jazz mix");
    await fireEvent.input(screen.getByLabelText("Rule 1 value"), { target: { value: "Blues" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save rules" }));
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    expect(h.update).toHaveBeenCalledWith("sp1", {
      name: "Jazz mix",
      rules: {
        match: "all",
        rules: [{ field: "genre", op: "contains", value: "Blues" }],
        sort: { field: "added", order: "desc" },
        limit: 100,
      },
    });
    await waitFor(() => expect(h.playlist).toHaveBeenCalledTimes(2));
  });
});
