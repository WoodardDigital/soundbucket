/** The Liked Songs tile in the playlists grid. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ playlists: vi.fn(), goto: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { playlists: h.playlists },
}));

import { session } from "$lib/auth/session.svelte";
import PlaylistsTab from "./PlaylistsTab.svelte";

const liked = {
  id: "liked",
  kind: "liked",
  name: "Liked Songs",
  trackCount: 42,
  durationMs: 1,
  updatedAt: 1,
};
const road = { id: "p1", name: "Road trip", trackCount: 12, durationMs: 2_700_000, updatedAt: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1" } as never;
  h.playlists.mockResolvedValue({ playlists: [liked, road] });
});
afterEach(cleanup);

describe("Liked Songs tile", () => {
  it("asks for the system entry and shows the tile first, linking to /music/liked", async () => {
    render(PlaylistsTab);
    const grid = screen.getByLabelText("Your playlists");
    const link = await within(grid).findByRole("link", { name: /Liked Songs/ });
    expect(h.playlists).toHaveBeenCalledWith(undefined, { system: true });
    expect(link).toHaveAttribute("href", "/music/liked");
    expect(link).toHaveTextContent("42 songs");
    const links = within(grid).getAllByRole("link");
    expect(links[0]).toBe(link);
    expect(links[1]).toHaveAttribute("href", "/music/playlists/p1");
    // the system entry is not listed a second time as an ordinary playlist
    expect(within(grid).getAllByRole("link", { name: /Liked Songs/ })).toHaveLength(1);
  });

  it("still lists the other playlists when there is no liked entry", async () => {
    h.playlists.mockResolvedValue({ playlists: [road] });
    render(PlaylistsTab);
    expect(await screen.findByRole("link", { name: /Road trip/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Liked Songs/ })).toBeNull();
  });

  it("is not shown offline, where only downloaded playlists are", async () => {
    render(PlaylistsTab);
    await screen.findByRole("link", { name: /Liked Songs/ });
    session.onlineFlag = false;
    await waitFor(() => expect(screen.queryByRole("link", { name: /Liked Songs/ })).toBeNull());
  });
});
