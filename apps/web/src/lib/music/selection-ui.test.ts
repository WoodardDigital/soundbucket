import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tracks: vi.fn(),
  albums: vi.fn(),
  playlists: vi.fn(),
  addToPlaylist: vi.fn(),
  createPlaylist: vi.fn(),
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
import AlbumsTab from "./AlbumsTab.svelte";
import { longpress } from "./longpress";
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

const album = (id: string, title: string) => ({
  kind: "album" as const,
  id,
  libraryId: "m1",
  title,
  albumArtist: { id: "a", name: "Chopin" },
  year: 1840,
  type: "album" as const,
  trackCount: 9,
  durationMs: 3_000_000,
  coverHash: null,
  addedAt: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.tracks.mockResolvedValue({
    tracks: [track("t1", "One"), track("t2", "Two"), track("t3", "Three")],
    total: 3,
  });
  h.albums.mockResolvedValue({
    albums: [album("al1", "Nocturnes"), album("al2", "Etudes")],
    total: 2,
  });
  h.playlists.mockResolvedValue({
    playlists: [{ id: "p2", name: "Focus", trackCount: 5, durationMs: 1, updatedAt: 1 }],
  });
});
afterEach(cleanup);

describe("SongsTab selection", () => {
  it("plays on tap until Select is pressed; then taps toggle and the bar counts", async () => {
    render(SongsTab);
    await fireEvent.click(await screen.findByRole("button", { name: /^One/ }));
    expect(h.playAlbumFrom).toHaveBeenCalledWith("al1", "t1");

    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
    h.playAlbumFrom.mockClear();
    const two = screen.getByRole("button", { name: /^Two/ });
    expect(two).toHaveAttribute("aria-pressed", "false");
    await fireEvent.click(two);
    expect(two).toHaveAttribute("aria-pressed", "true");
    expect(h.playAlbumFrom).not.toHaveBeenCalled();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    // row menus step aside while selecting
    expect(screen.queryByRole("button", { name: /More for/ })).toBeNull();
  });

  it("shift-click selects a range and Select all takes every loaded row", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.click(screen.getByRole("button", { name: /^One/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Three/ }), { shiftKey: true });
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("toolbar")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();
  });

  it("adds the picked songs in list order, then leaves selection mode", async () => {
    h.addToPlaylist.mockResolvedValue({ added: 2, skipped: 0 });
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.click(screen.getByRole("button", { name: /^Three/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^One/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Add 2 to playlist" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
    expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { trackIds: ["t1", "t3"] });
    await waitFor(() => expect(toast.items[0]?.text).toBe("Added 2 songs to Focus"));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
  });

  it("Play queues the picked songs", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.click(screen.getByRole("button", { name: /^Two/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(h.playTracks).toHaveBeenCalledOnce();
    expect(h.playTracks.mock.calls[0]?.[0].map((t: { id: string }) => t.id)).toEqual(["t2"]);
  });

  it("Escape leaves selection mode without reloading the list", async () => {
    render(SongsTab);
    await screen.findByRole("button", { name: /^One/ });
    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(h.tracks).toHaveBeenCalledTimes(1);
  });
});

describe("AlbumsTab selection", () => {
  it("opens the album on tap, toggles while selecting, and adds by albumIds", async () => {
    h.addToPlaylist.mockResolvedValue({ added: 14, skipped: 4 });
    render(AlbumsTab);
    const link = await screen.findByRole("link", { name: /Nocturnes/ });
    expect(link).toHaveAttribute("href", "/music/albums/al1");

    await fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.queryByRole("link", { name: /Nocturnes/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /Etudes/ }));
    await fireEvent.click(screen.getByRole("button", { name: /Nocturnes/ }));
    expect(screen.getByRole("button", { name: /Etudes/ })).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(screen.getByRole("button", { name: "Add 2 albums to playlist" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Focus/ }));
    // grid order, not click order
    expect(h.addToPlaylist).toHaveBeenCalledWith("p2", { albumIds: ["al1", "al2"] });
    await waitFor(() =>
      expect(toast.items[0]?.text).toBe("Added 14 songs to Focus · 4 already there"),
    );
  });
});

describe("longpress action", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const press = (node: HTMLElement, type: string, x = 0) => {
    const e = new Event("pointerdown", { bubbles: true });
    Object.assign(e, { pointerType: type, clientX: x, clientY: 0 });
    node.dispatchEvent(e);
  };

  it("fires after the hold on touch and swallows the click that follows", () => {
    const node = document.createElement("div");
    const fn = vi.fn();
    const onclick = vi.fn();
    node.addEventListener("click", onclick);
    const a = longpress(node, fn);
    press(node, "touch");
    vi.advanceTimersByTime(499);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(fn).toHaveBeenCalledOnce();
    node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onclick).not.toHaveBeenCalled();
    // later clicks go through
    node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onclick).toHaveBeenCalledOnce();
    a.destroy();
  });

  it("does nothing for a mouse, an early release, or a moved finger", () => {
    const node = document.createElement("div");
    const fn = vi.fn();
    const a = longpress(node, fn);
    press(node, "mouse");
    vi.advanceTimersByTime(1000);
    press(node, "touch");
    vi.advanceTimersByTime(200);
    node.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(1000);
    press(node, "touch", 0);
    const move = new Event("pointermove");
    Object.assign(move, { clientX: 40, clientY: 0 });
    node.dispatchEvent(move);
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
    a.destroy();
  });
});
