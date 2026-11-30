/** The Home rows above the playlists grid (8b.2). */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  musicHome: vi.fn(),
  playlist: vi.fn(),
  album: vi.fn(),
  listLikes: vi.fn(),
  playContext: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    musicHome: h.musicHome,
    playlist: h.playlist,
    album: h.album,
    listLikes: h.listLikes,
  },
}));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: { playContext: h.playContext },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { track } from "$lib/testing/music-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import HomeRows from "./HomeRows.svelte";

const albumSummary = (id: string, title: string) => ({
  kind: "album" as const,
  id,
  libraryId: "l1",
  title,
  albumArtist: { id: "ar1", name: "Artist" },
  year: 2001,
  type: "album" as const,
  trackCount: 10,
  durationMs: 1,
  coverHash: null,
  addedAt: 1,
});

const t1 = track({ id: "t1", title: "First" });
const t2 = track({ id: "t2", title: "Second" });
const t3 = track({ id: "t3", title: "Third" });

const ROWS = [
  {
    id: "recent",
    title: "Recently played",
    items: [
      { kind: "album", id: "al9", title: "Kind of Blue", coverHash: null, lastPlayedAt: 5 },
      { kind: "playlist", id: "p1", title: "Road trip", coverHash: null, lastPlayedAt: 4 },
      { kind: "liked", id: "liked", title: "Liked Songs", coverHash: null, lastPlayedAt: 3 },
      { kind: "smart", id: "sp1", title: "Never played", coverHash: null, lastPlayedAt: 2 },
    ],
  },
  { id: "jump_back", title: "Jump back in", items: [albumSummary("al1", "Nocturnes")] },
  { id: "top_month", title: "Most played this month", playAll: true, items: [t1, t2, t3] },
  { id: "added", title: "Recently added", items: [albumSummary("al2", "Fresh")] },
  { id: "rediscover", title: "Rediscover", playAll: true, items: [t3, t1] },
];

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1" } as never;
  h.musicHome.mockResolvedValue({ rows: ROWS });
});
afterEach(cleanup);

describe("Home rows", () => {
  it("renders each row under its title, in the order returned", async () => {
    render(HomeRows);
    await screen.findByRole("heading", { name: "Recently played" });
    const titles = screen.getAllByRole("heading").map((e) => e.textContent);
    expect(titles).toEqual([
      "Recently played",
      "Jump back in",
      "Most played this month",
      "Recently added",
      "Rediscover",
    ]);
    expect(h.musicHome).toHaveBeenCalledTimes(1);
  });

  it("shows context tiles, album cards and track cards", async () => {
    render(HomeRows);
    const recent = (await screen.findByRole("heading", { name: "Recently played" })).closest(
      "section",
    ) as HTMLElement;
    for (const name of ["Kind of Blue", "Road trip", "Liked Songs", "Never played"]) {
      expect(within(recent).getByRole("button", { name: `Play ${name}` })).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: /Nocturnes/ })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
    expect(screen.getByRole("link", { name: /Fresh/ })).toHaveAttribute(
      "href",
      "/music/albums/al2",
    );
    const top = (await screen.findByRole("heading", { name: "Most played this month" })).closest(
      "section",
    ) as HTMLElement;
    expect(
      within(top).getAllByRole("button", { name: /^Play (First|Second|Third)$/ }),
    ).toHaveLength(3);
  });

  it("only the track rows have Play all", async () => {
    render(HomeRows);
    await screen.findByRole("heading", { name: "Rediscover" });
    expect(screen.getAllByRole("button", { name: /^Play all/ })).toHaveLength(2);
  });

  it("Play all plays the row's tracks in order as a virtual context named after the row", async () => {
    render(HomeRows);
    await fireEvent.click(
      await screen.findByRole("button", { name: "Play all: Most played this month" }),
    );
    expect(h.playContext).toHaveBeenCalledWith(
      {
        type: "playlist",
        id: "home-top_month",
        name: "Most played this month",
        tracks: [t1, t2, t3],
        virtual: true,
      },
      null,
    );
    await fireEvent.click(screen.getByRole("button", { name: "Play all: Rediscover" }));
    expect(h.playContext).toHaveBeenLastCalledWith(
      {
        type: "playlist",
        id: "home-rediscover",
        name: "Rediscover",
        tracks: [t3, t1],
        virtual: true,
      },
      null,
    );
  });

  it("tapping a track card starts the row at that track", async () => {
    render(HomeRows);
    const top = (await screen.findByRole("heading", { name: "Most played this month" })).closest(
      "section",
    ) as HTMLElement;
    await fireEvent.click(within(top).getByRole("button", { name: "Play Second" }));
    expect(h.playContext).toHaveBeenCalledTimes(1);
    const [ctx, start] = h.playContext.mock.calls[0] as [
      { tracks: unknown[]; name: string },
      string,
    ];
    expect(start).toBe("t2");
    expect(ctx.name).toBe("Most played this month");
    expect(ctx.tracks).toEqual([t1, t2, t3]);
  });

  it("tapping a playlist or smart tile plays it as a playlist context under its id", async () => {
    h.playlist.mockImplementation(async (id: string) => ({
      id,
      name: id === "sp1" ? "Never played" : "Road trip",
      tracks: [t1],
    }));
    render(HomeRows);
    await fireEvent.click(await screen.findByRole("button", { name: "Play Road trip" }));
    await waitFor(() => expect(h.playContext).toHaveBeenCalledTimes(1));
    expect(h.playContext).toHaveBeenLastCalledWith(
      { type: "playlist", id: "p1", name: "Road trip", tracks: [t1] },
      null,
    );
    await fireEvent.click(screen.getByRole("button", { name: "Play Never played" }));
    await waitFor(() => expect(h.playContext).toHaveBeenCalledTimes(2));
    expect(h.playContext).toHaveBeenLastCalledWith(
      { type: "playlist", id: "sp1", name: "Never played", tracks: [t1] },
      null,
    );
  });

  it("tapping an album tile plays the album, the liked tile plays Liked Songs", async () => {
    h.album.mockResolvedValue({ id: "al9", title: "Kind of Blue", tracks: [t1] });
    h.listLikes.mockResolvedValue({ tracks: [t2, t3], total: 2 });
    render(HomeRows);
    await fireEvent.click(await screen.findByRole("button", { name: "Play Kind of Blue" }));
    await waitFor(() => expect(h.playContext).toHaveBeenCalledTimes(1));
    expect(h.playContext).toHaveBeenLastCalledWith(
      { type: "album", id: "al9", name: "Kind of Blue", tracks: [t1] },
      null,
    );
    await fireEvent.click(screen.getByRole("button", { name: "Play Liked Songs" }));
    await waitFor(() => expect(h.playContext).toHaveBeenCalledTimes(2));
    expect(h.playContext).toHaveBeenLastCalledWith(
      { type: "liked", id: "liked", name: "Liked Songs", tracks: [t2, t3] },
      null,
      {},
    );
  });

  it("shows skeletons while loading, then the rows", async () => {
    let done: (v: unknown) => void = () => {};
    h.musicHome.mockReturnValue(new Promise((r) => (done = r)));
    render(HomeRows);
    expect(await screen.findByRole("status", { name: "Loading your music" })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
    done({ rows: ROWS });
    await screen.findByRole("heading", { name: "Recently played" });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing for an empty response", async () => {
    h.musicHome.mockResolvedValue({ rows: [] });
    const { container } = render(HomeRows);
    await waitFor(() => expect(h.musicHome).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("heading")).toBeNull();
    expect(container.querySelector("section")).toBeNull();
  });

  it("renders nothing when the call fails", async () => {
    h.musicHome.mockRejectedValue(new ApiError({ kind: "http", status: 500 }));
    render(HomeRows);
    await waitFor(() => expect(h.musicHome).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders nothing when the network is down", async () => {
    h.musicHome.mockRejectedValue(new ApiError({ kind: "network" }));
    render(HomeRows);
    await waitFor(() => expect(h.musicHome).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("does not ask the server while offline", async () => {
    session.onlineFlag = false;
    render(HomeRows);
    await Promise.resolve();
    expect(h.musicHome).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
