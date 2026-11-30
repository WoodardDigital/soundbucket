/** "New smart playlist" in the playlists grid (8b.3). */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  playlists: vi.fn(),
  createSmartPlaylist: vi.fn(),
  previewSmartPlaylist: vi.fn(),
  musicSearch: vi.fn(),
  goto: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { session } from "$lib/auth/session.svelte";
import PlaylistsTab from "./PlaylistsTab.svelte";

const road = { id: "p1", name: "Road trip", trackCount: 12, durationMs: 2_700_000, updatedAt: 1 };
const mix = {
  id: "sp1",
  name: "Never played",
  kind: "smart",
  trackCount: 7,
  durationMs: 1_000_000,
  updatedAt: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", libraries: [] } as never;
  h.playlists.mockResolvedValue({ playlists: [road] });
  h.previewSmartPlaylist.mockResolvedValue({ total: 0, tracks: [] });
  h.createSmartPlaylist.mockResolvedValue({ ...mix, skipped: 0 });
});
afterEach(cleanup);

describe("New smart playlist", () => {
  it("sits next to New playlist and opens the editor", async () => {
    render(PlaylistsTab);
    expect(screen.getByRole("button", { name: "New playlist" })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "New smart playlist" }));
    expect(await screen.findByRole("heading", { name: "New smart playlist" })).toBeInTheDocument();
  });

  it("saving closes the editor and reloads the playlists", async () => {
    render(PlaylistsTab);
    await screen.findByRole("link", { name: /Road trip/ });
    await fireEvent.click(screen.getByRole("button", { name: "New smart playlist" }));
    h.playlists.mockResolvedValue({ playlists: [road, mix] });
    await fireEvent.input(screen.getByLabelText("Playlist name"), {
      target: { value: "Never played" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Never played" }));
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.createSmartPlaylist).toHaveBeenCalled());
    const grid = screen.getByLabelText("Your playlists");
    const link = await within(grid).findByRole("link", { name: /Never played/ });
    expect(link).toHaveTextContent("Smart · 7 songs");
    expect(h.playlists).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is not offered offline", async () => {
    session.onlineFlag = false;
    render(PlaylistsTab);
    expect(screen.queryByRole("button", { name: "New smart playlist" })).toBeNull();
  });
});
