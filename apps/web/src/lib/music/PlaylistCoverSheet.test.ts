import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ albums: vi.fn(), setPlaylistCover: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { ApiError } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import PlaylistCoverSheet from "./PlaylistCoverSheet.svelte";

function track(n: number, albumId: string, coverHash: string | null) {
  return {
    id: `t${n}`,
    albumId,
    albumTitle: `Album ${albumId}`,
    libraryId: "l1",
    disc: 1,
    number: 1,
    title: `Song ${n}`,
    artists: [{ id: "ar", name: "Bach" }],
    albumArtist: { id: "ar", name: "Bach" },
    durationMs: 1000,
    size: 1,
    mime: "audio/mpeg",
    coverHash,
    canDownload: true,
  };
}

const tracks = [
  track(1, "b", "hb"),
  track(2, "b", "hb"),
  track(3, "noart", null),
  track(4, "a", "ha"),
];

const summary = (cover: string | null) => ({
  id: "p1",
  name: "Mix",
  trackCount: 4,
  durationMs: 4000,
  updatedAt: 9,
  coverAlbumId: cover,
  coverHash: cover ? `h${cover}` : null,
});

function mount(props: Partial<{ coverAlbumId: string | null; onchosen: () => void }> = {}) {
  const onchosen = props.onchosen ?? vi.fn();
  render(PlaylistCoverSheet, {
    props: { open: true, playlistId: "p1", tracks, ...props, onchosen },
  });
  return onchosen;
}

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
});
afterEach(cleanup);

describe("PlaylistCoverSheet", () => {
  it("offers the playlist's albums first: distinct, in order, with art only", () => {
    mount();
    expect(screen.getByRole("dialog", { name: "Choose a cover" })).toBeInTheDocument();
    expect(screen.getByText("From this playlist")).toBeInTheDocument();
    const grid = screen.getByRole("list", { name: "From this playlist" });
    expect(
      within(grid)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Album b", "Album a"]);
    expect(screen.getByRole("searchbox", { name: "Search albums" })).toBeInTheDocument();
    expect(screen.queryByText("Use the default")).toBeNull();
  });

  it("choosing an album saves it, closes, tells the page and toasts", async () => {
    h.setPlaylistCover.mockResolvedValue(summary("a"));
    const onchosen = mount();
    await fireEvent.click(screen.getByRole("button", { name: "Album a" }));
    expect(h.setPlaylistCover).toHaveBeenCalledWith("p1", "a");
    await waitFor(() => expect(onchosen).toHaveBeenCalledWith(summary("a")));
    expect(toast.items[0]?.text).toBe("Cover updated");
  });

  it("Use the default clears the cover and only shows while one is set", async () => {
    h.setPlaylistCover.mockResolvedValue(summary(null));
    const onchosen = mount({ coverAlbumId: "a" });
    await fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(h.setPlaylistCover).toHaveBeenCalledWith("p1", null);
    await waitFor(() => expect(onchosen).toHaveBeenCalledWith(summary(null)));
  });

  it("searches albums and lists only the ones with a cover", async () => {
    h.albums.mockResolvedValue({
      total: 2,
      albums: [
        { id: "x", title: "Xylo", coverHash: "hx" },
        { id: "y", title: "Yarn", coverHash: null },
      ],
    });
    h.setPlaylistCover.mockResolvedValue(summary("x"));
    mount();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search albums" }), {
      target: { value: "  x " },
    });
    const grid = await screen.findByRole("list", { name: "Matching albums" });
    expect(h.albums).toHaveBeenCalledWith(
      expect.objectContaining({ q: "x" }),
      expect.any(AbortSignal),
    );
    expect(within(grid).getAllByRole("button")).toHaveLength(1);
    await fireEvent.click(within(grid).getByRole("button", { name: "Xylo" }));
    expect(h.setPlaylistCover).toHaveBeenCalledWith("p1", "x");
  });

  it("says so when nothing with a cover matches", async () => {
    h.albums.mockResolvedValue({ total: 0, albums: [] });
    mount();
    await fireEvent.input(screen.getByRole("searchbox", { name: "Search albums" }), {
      target: { value: "zzz" },
    });
    expect(await screen.findByText("No albums with a cover match.")).toBeInTheDocument();
  });

  it("keeps the sheet open and toasts when the server refuses", async () => {
    h.setPlaylistCover.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_cover" }),
    );
    const onchosen = mount();
    await fireEvent.click(screen.getByRole("button", { name: "Album b" }));
    await waitFor(() => expect(toast.items[0]?.text).toBe("That album isn't available."));
    expect(onchosen).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
