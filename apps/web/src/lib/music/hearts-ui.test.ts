/** Heart buttons, the Songs-tab row menu and the selection bar's "Like all", against the real store. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tracks: vi.fn(),
  playlists: vi.fn(),
  likeIds: vi.fn(),
  likeTrack: vi.fn(),
  unlikeTrack: vi.fn(),
  bulkLike: vi.fn(),
  playAlbumFrom: vi.fn(),
  playTracks: vi.fn(),
  goto: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));
vi.mock("./play", () => ({
  playAlbumFrom: (...a: unknown[]) => h.playAlbumFrom(...a),
  playTracks: (...a: unknown[]) => h.playTracks(...a),
}));

import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import HeartButton from "./HeartButton.svelte";
import { allLiked, likeAllMenuItem, likeMenuItem } from "./like-menu";
import { LIKES_OFFLINE_HINT, likes } from "./likes.svelte";
import SongsTab from "./SongsTab.svelte";

const track = (id: string, title: string) => ({
  id,
  albumId: "al1",
  albumTitle: "Nocturnes",
  libraryId: "m1",
  disc: 1,
  number: 1,
  title,
  artists: [{ id: "a", name: "Chopin" }],
  albumArtist: { id: "a", name: "Chopin" },
  durationMs: 1000,
  size: 1,
  mime: "audio/mpeg",
  coverHash: null,
  canDownload: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  likes.clear();
  toast.items = [];
  session.me = { id: "u1" } as never;
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.likeIds.mockResolvedValue({ ids: ["t2"], updatedAt: 1 });
  h.likeTrack.mockResolvedValue({ liked: true, likedAt: 2 });
  h.unlikeTrack.mockResolvedValue({ liked: false });
  h.bulkLike.mockResolvedValue({ changed: 2, skipped: 0, updatedAt: 3 });
  h.tracks.mockResolvedValue({
    tracks: [track("t1", "One"), track("t2", "Two"), track("t3", "Three")],
    total: 3,
  });
  h.playlists.mockResolvedValue({ playlists: [] });
});
afterEach(cleanup);

describe("HeartButton", () => {
  it("shows the state, toggles through the store and flips at once", async () => {
    render(HeartButton, { trackId: "t1" });
    const off = await screen.findByRole("button", { name: "Like" });
    expect(off).toHaveAttribute("aria-pressed", "false");
    await fireEvent.click(off);
    await waitFor(() => expect(h.likeTrack).toHaveBeenCalledWith("t1"));
    const on = await screen.findByRole("button", { name: "Remove from Liked Songs" });
    expect(on).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(on);
    expect(h.unlikeTrack).toHaveBeenCalledWith("t1");
    expect(await screen.findByRole("button", { name: "Like" })).toBeInTheDocument();
  });

  it("starts filled for a liked track", async () => {
    render(HeartButton, { trackId: "t2" });
    expect(await screen.findByRole("button", { name: "Remove from Liked Songs" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("is disabled offline with the connection hint", () => {
    session.onlineFlag = false;
    render(HeartButton, { trackId: "t1" });
    const b = screen.getByRole("button", { name: "Like" });
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute("title", LIKES_OFFLINE_HINT);
  });
});

describe("like menu entries", () => {
  it("one track: Like, or Remove from Liked Songs when liked", async () => {
    await likes.ensureLoaded();
    expect(likeMenuItem("t1")).toMatchObject({ label: "Like", icon: "heart", disabled: false });
    const liked = likeMenuItem("t2");
    expect(liked).toMatchObject({ label: "Remove from Liked Songs", icon: "heart-filled" });
    liked.onselect();
    expect(h.unlikeTrack).toHaveBeenCalledWith("t2");
  });

  it("many tracks: Like all, or Remove all once every one is liked", async () => {
    await likes.ensureLoaded();
    expect(allLiked(["t2"])).toBe(true);
    expect(allLiked([])).toBe(false);
    expect(likeAllMenuItem(["t1", "t2"]).label).toBe("Like all");
    expect(likeAllMenuItem(["t2"]).label).toBe("Remove all from Liked Songs");
    likeAllMenuItem(["t1", "t2"]).onselect();
    await waitFor(() => expect(h.bulkLike).toHaveBeenCalledWith(["t1", "t2"], true));
  });

  it("is disabled offline", () => {
    session.onlineFlag = false;
    expect(likeMenuItem("t1").disabled).toBe(true);
    expect(likeAllMenuItem(["t1"]).disabled).toBe(true);
  });
});

describe("SongsTab hearts", () => {
  it("has a heart per row, filled for liked songs, that toggles", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Remove from Liked Songs" })).toHaveLength(1),
    );
    const open = screen.getAllByRole("button", { name: "Like" });
    expect(open).toHaveLength(2);
    await fireEvent.click(open[0] as HTMLElement);
    await waitFor(() => expect(h.likeTrack).toHaveBeenCalledWith("t1"));
  });

  it("the row menu offers Like and, for a liked song, Remove from Liked Songs", async () => {
    render(SongsTab);
    await fireEvent.click(await screen.findByRole("button", { name: "More for One" }));
    const menu = within(screen.getByRole("dialog"));
    await fireEvent.click(menu.getByRole("button", { name: "Like" }));
    await waitFor(() => expect(h.likeTrack).toHaveBeenCalledWith("t1"));

    await likes.ensureLoaded();
    await fireEvent.click(screen.getByRole("button", { name: "More for Two" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from Liked Songs" }),
    );
    await waitFor(() => expect(h.unlikeTrack).toHaveBeenCalledWith("t2"));
  });

  it("selection: Like all likes the picked songs in list order", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.click(screen.getByRole("button", { name: /^Three/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^One/ }));
    const bar = within(screen.getByRole("toolbar"));
    await fireEvent.click(bar.getByRole("button", { name: "Like all" }));
    await waitFor(() => expect(h.bulkLike).toHaveBeenCalledWith(["t1", "t3"], true));
  });

  it("selection: Like all is disabled until something is picked", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const bar = within(screen.getByRole("toolbar"));
    expect(bar.getByRole("button", { name: "Like all" })).toBeDisabled();
  });
});
