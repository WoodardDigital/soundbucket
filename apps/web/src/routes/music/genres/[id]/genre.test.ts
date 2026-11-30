import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  genre: vi.fn(),
  offline: { v: false },
  playGenre: vi.fn(),
  playAlbumFrom: vi.fn(),
  playTracks: vi.fn(),
  genreTrackIds: vi.fn(),
  startRadio: vi.fn((..._a: unknown[]) => Promise.resolve(true)),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({
  page: { params: { id: "g1" }, url: new URL("http://x/music/genres/g1") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { genre: h.genre, genreTrackIds: h.genreTrackIds },
}));
vi.mock("$lib/auth/session.svelte", () => ({
  session: {
    get offline() {
      return h.offline.v;
    },
  },
}));
vi.mock("$lib/music/play", () => ({
  playGenre: (...a: unknown[]) => h.playGenre(...a),
  playAlbumFrom: (...a: unknown[]) => h.playAlbumFrom(...a),
  playTracks: (...a: unknown[]) => h.playTracks(...a),
}));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: { startRadio: (...a: unknown[]) => h.startRadio(...a) },
}));
vi.mock("$lib/music/AlbumCard.svelte", async () => ({
  default: (await import("$lib/testing/AlbumCardStub.svelte")).default,
}));
vi.mock("$lib/music/AddToPlaylistSheet.svelte", async () => ({
  default: (await import("$lib/testing/SheetSpy.svelte")).default,
}));

vi.mock(
  "$lib/music/likes.svelte",
  async () => (await import("$lib/testing/likes-mock")).likesModule,
);

import { ApiError } from "$lib/api/client";
import { fakeLikes } from "$lib/testing/likes-mock";
import Page from "./+page.svelte";

const track = (id: string, title: string) => ({
  id,
  albumId: "a1",
  albumTitle: "Goldberg",
  libraryId: "l1",
  disc: 1,
  number: 1,
  title,
  artists: [{ id: "ar", name: "Bach" }],
  albumArtist: { id: "ar", name: "Bach" },
  durationMs: 65_000,
  size: 1000,
  mime: "audio/mpeg",
  coverHash: null,
  canDownload: true,
});

const detail = (over: Record<string, unknown> = {}) => ({
  genre: { id: "g1", libraryId: "l1", name: "Baroque", albumCount: 2, trackCount: 2 },
  albums: [
    { id: "a1", title: "Goldberg" },
    { id: "a2", title: "Brandenburg" },
  ],
  tracks: [track("t1", "Aria"), track("t2", "Variation 1")],
  total: 2,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.offline.v = false;
  h.genre.mockResolvedValue(detail());
  fakeLikes.reset();
});

describe("genre page radio", () => {
  it("the Start radio button seeds a radio from the genre", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: /Start radio/ }));
    expect(h.startRadio).toHaveBeenCalledWith({ type: "genre", id: "g1" });
  });

  it("a song's menu offers Start radio for that track", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More for Aria" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Start radio" }),
    );
    expect(h.startRadio).toHaveBeenCalledWith({ type: "track", id: "t1" });
  });
});

describe("genre page likes", () => {
  it("a song's heart toggles it", async () => {
    fakeLikes.liked = new Set(["t2"]);
    render(Page);
    await screen.findByRole("button", { name: /^Aria/ });
    const hearts = screen.getAllByRole("button", { name: /^(Like|Remove from Liked Songs)$/ });
    expect(hearts[1]).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(hearts[0] as HTMLElement);
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
  });

  it("the song menu has Like / Remove from Liked Songs", async () => {
    fakeLikes.liked = new Set(["t2"]);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "More for Aria" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Like" }));
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
    await fireEvent.click(screen.getByRole("button", { name: "More for Variation 1" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from Liked Songs" }),
    );
    expect(fakeLikes.toggle).toHaveBeenLastCalledWith("t2");
  });

  it("the selection bar's Like all likes the picked songs", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^Aria/ });
    await fireEvent.click(screen.getByRole("button", { name: /^Select$/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Aria/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Variation 1/ }));
    await fireEvent.click(
      within(screen.getByRole("toolbar")).getByRole("button", { name: "Like all" }),
    );
    expect(fakeLikes.setMany).toHaveBeenCalledWith(["t1", "t2"], true);
  });
});

describe("genre page", () => {
  it("shows the name, counts, albums and songs", async () => {
    render(Page);
    expect(await screen.findByRole("heading", { name: "Baroque" })).toBeInTheDocument();
    expect(screen.getByText("2 albums · 2 songs")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Goldberg" })).toHaveAttribute(
      "href",
      "/music/albums/a1",
    );
    expect(await screen.findByRole("button", { name: /^Aria/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Variation 1/ })).toBeInTheDocument();
    expect(h.genre.mock.calls[0]?.slice(0, 2)).toEqual(["g1", { limit: 50, offset: 0 }]);
  });

  it("Play all and Shuffle start the genre", async () => {
    render(Page);
    await screen.findByRole("heading", { name: "Baroque" });
    await fireEvent.click(screen.getByRole("button", { name: /Play all/ }));
    await waitFor(() =>
      expect(h.playGenre).toHaveBeenCalledWith("g1", "Baroque", { shuffle: false }),
    );
    await fireEvent.click(screen.getByRole("button", { name: /Shuffle/ }));
    await waitFor(() =>
      expect(h.playGenre).toHaveBeenLastCalledWith("g1", "Baroque", { shuffle: true }),
    );
  });

  it("tapping a song plays its album from that song", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: /^Variation 1/ }));
    expect(h.playAlbumFrom).toHaveBeenCalledWith("a1", "t2");
  });

  it("says so for a genre that is gone", async () => {
    h.genre.mockRejectedValue(new ApiError({ kind: "http", status: 404, code: "not_found" }));
    render(Page);
    expect(await screen.findByText("Genre not found")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Play all/ })).toBeNull();
  });

  it("offers a retry after a server error", async () => {
    h.genre.mockRejectedValueOnce(new ApiError({ kind: "http", status: 500, code: "internal" }));
    render(Page);
    expect(await screen.findByText("Couldn't load this genre")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Baroque" })).toBeInTheDocument();
  });

  it("offline asks for nothing and says it needs a connection", async () => {
    h.offline.v = true;
    render(Page);
    expect(await screen.findByText("Genres need a connection.")).toBeInTheDocument();
    expect(h.genre).not.toHaveBeenCalled();
  });
});

describe("genre page, adding to a playlist", () => {
  it("Add all fetches every song id in the genre and opens the picker with them", async () => {
    h.genreTrackIds.mockResolvedValue({ trackIds: ["t1", "t2", "t3"], total: 3 });
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: /Add all to playlist/ }));
    expect(await screen.findByTestId("sheet")).toHaveTextContent(
      "tracks|t1,t2,t3|Baroque · 3 songs",
    );
    expect(h.genreTrackIds).toHaveBeenCalledWith("g1");
  });

  it("picked songs go to the picker in list order; tapping no longer plays", async () => {
    render(Page);
    await screen.findByRole("button", { name: /^Aria/ });
    await fireEvent.click(screen.getByRole("button", { name: /^Select$/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Variation 1/ }));
    await fireEvent.click(screen.getByRole("button", { name: /^Aria/ }));
    expect(h.playAlbumFrom).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Add 2 to playlist" }));
    expect(await screen.findByTestId("sheet")).toHaveTextContent("tracks|t1,t2|2 songs");
  });
});
