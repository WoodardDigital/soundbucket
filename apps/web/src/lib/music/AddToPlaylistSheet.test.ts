import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  playlists: vi.fn(),
  addToPlaylist: vi.fn(),
  createPlaylist: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import AddToPlaylistSheet, { type AddTarget } from "./AddToPlaylistSheet.svelte";

const track = {
  id: "t1",
  albumId: "al1",
  albumTitle: "Nocturnes",
  libraryId: "m1",
  disc: 1,
  number: 1,
  title: "Op. 9",
  artists: [{ id: "a", name: "Chopin" }],
  albumArtist: { id: "a", name: "Chopin" },
  durationMs: 1000,
  size: 1,
  mime: "audio/mpeg",
  coverHash: null,
  canDownload: true,
};

const pl = (id: string, name: string, n: number, containsTrack?: boolean) => ({
  id,
  name,
  trackCount: n,
  durationMs: 1000,
  updatedAt: 1,
  containsTrack,
});

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.playlists.mockResolvedValue({
    playlists: [pl("p1", "Road trip", 3, true), pl("p2", "Focus", 5, false)],
  });
});
afterEach(cleanup);

describe("AddToPlaylistSheet", () => {
  it("asks for the track's playlists and marks the ones that already hold it", async () => {
    render(AddToPlaylistSheet, { props: { open: true, target: { kind: "track", track } } });
    expect(await screen.findByRole("button", { name: /Road trip/ })).toBeDisabled();
    expect(screen.getByText("Already added")).toBeInTheDocument();
    expect(screen.getByText("5 songs")).toBeInTheDocument();
    expect(h.playlists).toHaveBeenCalledWith("t1");
  });

  it("adds a track to a playlist and toasts", async () => {
    h.addToPlaylist.mockResolvedValue({ added: 1, skipped: 0 });
    render(AddToPlaylistSheet, { props: { open: true, target: { kind: "track", track } } });
    await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
    expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { trackIds: ["t1"] });
    await waitFor(() => expect(toast.items[0]?.text).toBe("Added to Focus"));
  });

  it("reports how many album songs were new, or that nothing was", async () => {
    h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5)] });
    h.addToPlaylist.mockResolvedValueOnce({ added: 7, skipped: 2 });
    render(AddToPlaylistSheet, {
      props: { open: true, target: { kind: "album", id: "al1", title: "Nocturnes" } },
    });
    await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
    expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { albumId: "al1" });
    await waitFor(() => expect(toast.items[0]?.text).toBe("Added 7 songs to Focus"));
    expect(h.playlists).toHaveBeenCalledWith(undefined);
  });

  it("says Already in when an album added nothing new", async () => {
    h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5)] });
    h.addToPlaylist.mockResolvedValue({ added: 0, skipped: 9 });
    render(AddToPlaylistSheet, {
      props: { open: true, target: { kind: "album", id: "al1", title: "N" } },
    });
    await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
    await waitFor(() => expect(toast.items[0]?.text).toBe("Already in Focus"));
  });

  it("creates a new playlist with the target in it", async () => {
    h.createPlaylist.mockResolvedValue({ id: "p9", name: "Fresh" });
    render(AddToPlaylistSheet, { props: { open: true, target: { kind: "track", track } } });
    await fireEvent.click(await screen.findByRole("button", { name: /New playlist/ }));
    await fireEvent.input(screen.getByLabelText("Playlist name"), { target: { value: " Fresh " } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(h.createPlaylist).toHaveBeenCalledWith({ name: "Fresh", trackIds: ["t1"] }),
    );
    await waitFor(() => expect(toast.items[0]?.text).toBe("Added to Fresh"));
  });

  it("shows the name conflict message", async () => {
    h.createPlaylist.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "name_taken" }),
    );
    render(AddToPlaylistSheet, { props: { open: true, target: { kind: "track", track } } });
    await fireEvent.click(await screen.findByRole("button", { name: /New playlist/ }));
    await fireEvent.input(screen.getByLabelText("Playlist name"), { target: { value: "Focus" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You already have a playlist with that name.",
    );
  });

  describe("bulk targets", () => {
    const tracks: AddTarget = { kind: "tracks", trackIds: ["t1", "t2", "t3"], label: "3 songs" };
    const albums: AddTarget = { kind: "albums", albumIds: ["al1", "al2"], label: "2 albums" };

    it("adds several songs in one request, says how many and how many were already there", async () => {
      h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5)] });
      h.addToPlaylist.mockResolvedValue({ added: 2, skipped: 1 });
      const onadded = vi.fn();
      render(AddToPlaylistSheet, { props: { open: true, target: tracks, onadded } });
      expect(await screen.findByText("3 songs")).toBeInTheDocument();
      await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
      expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { trackIds: ["t1", "t2", "t3"] });
      await waitFor(() =>
        expect(toast.items[0]?.text).toBe("Added 2 songs to Focus · 1 already there"),
      );
      expect(onadded).toHaveBeenCalledOnce();
      // the per-track "contains" marks only make sense for one song
      expect(h.playlists).toHaveBeenCalledWith(undefined);
    });

    it("uses albumIds for several albums", async () => {
      h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5)] });
      h.addToPlaylist.mockResolvedValue({ added: 20, skipped: 0 });
      render(AddToPlaylistSheet, { props: { open: true, target: albums } });
      await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
      expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { albumIds: ["al1", "al2"] });
      await waitFor(() => expect(toast.items[0]?.text).toBe("Added 20 songs to Focus"));
    });

    it("says Already in when nothing was new", async () => {
      h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5)] });
      h.addToPlaylist.mockResolvedValue({ added: 0, skipped: 3 });
      render(AddToPlaylistSheet, { props: { open: true, target: tracks } });
      await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
      await waitFor(() => expect(toast.items[0]?.text).toBe("Already in Focus"));
    });

    it("keeps the sheet and the selection when the playlist is full", async () => {
      h.playlists.mockResolvedValue({ playlists: [pl("p2", "Focus", 5000)] });
      h.addToPlaylist.mockRejectedValue(
        new ApiError({ kind: "http", status: 409, code: "playlist_full" }),
      );
      const onadded = vi.fn();
      render(AddToPlaylistSheet, { props: { open: true, target: tracks, onadded } });
      await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
      await waitFor(() => expect(toast.items[0]?.text).toBe("That playlist is full."));
      expect(onadded).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /Focus/ })).toBeEnabled();
    });

    it("creates a new playlist holding the songs", async () => {
      h.createPlaylist.mockResolvedValue({ id: "p9", name: "Fresh", trackCount: 3, skipped: 0 });
      const onadded = vi.fn();
      render(AddToPlaylistSheet, { props: { open: true, target: tracks, onadded } });
      await fireEvent.click(await screen.findByRole("button", { name: /New playlist/ }));
      await fireEvent.input(screen.getByLabelText("Playlist name"), { target: { value: "Fresh" } });
      await fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() =>
        expect(h.createPlaylist).toHaveBeenCalledWith({
          name: "Fresh",
          trackIds: ["t1", "t2", "t3"],
        }),
      );
      await waitFor(() => expect(toast.items[0]?.text).toBe("Added 3 songs to Fresh"));
      expect(onadded).toHaveBeenCalledOnce();
    });

    it("creates a new playlist from several albums", async () => {
      h.createPlaylist.mockResolvedValue({ id: "p9", name: "Fresh", trackCount: 18, skipped: 2 });
      render(AddToPlaylistSheet, { props: { open: true, target: albums } });
      await fireEvent.click(await screen.findByRole("button", { name: /New playlist/ }));
      await fireEvent.input(screen.getByLabelText("Playlist name"), { target: { value: "Fresh" } });
      await fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() =>
        expect(h.createPlaylist).toHaveBeenCalledWith({ name: "Fresh", albumIds: ["al1", "al2"] }),
      );
      await waitFor(() =>
        expect(toast.items[0]?.text).toBe("Added 18 songs to Fresh · 2 already there"),
      );
    });
  });

  it("explains that editing needs the network when offline", async () => {
    session.onlineFlag = false;
    render(AddToPlaylistSheet, { props: { open: true, target: { kind: "track", track } } });
    expect(screen.getByText("Playlists can be edited when you're online.")).toBeInTheDocument();
    expect(h.playlists).not.toHaveBeenCalled();
  });
});
