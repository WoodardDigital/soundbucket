import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  items: vi.fn(),
  musicSearch: vi.fn(),
  playAlbumFrom: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn(), replaceState: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { items: h.items, musicSearch: h.musicSearch },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({ downloads: { isDownloaded: () => false } }));
vi.mock("$lib/music/play", () => ({
  playAlbumFrom: (...a: unknown[]) => h.playAlbumFrom(...a),
}));

import { session } from "$lib/auth/session.svelte";
import { bookSearches, musicSearches } from "$lib/search-cache";
import Search from "./+page.svelte";

const album = {
  kind: "album" as const,
  id: "al1",
  libraryId: "m1",
  title: "Nocturnes",
  albumArtist: { id: "ar1", name: "Chopin" },
  year: 1840,
  type: "album" as const,
  trackCount: 9,
  durationMs: 1,
  coverHash: null,
  addedAt: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  bookSearches.clear();
  musicSearches.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = {
    id: "u",
    isAdmin: false,
    libraries: [{ id: "m1", name: "Music", kind: "music", role: "listener", canDownload: true }],
  } as never;
  h.items.mockResolvedValue({ items: [], total: 0 });
  h.musicSearch.mockResolvedValue({
    albums: [album],
    artists: [{ id: "ar1", libraryId: "m1", name: "Chopin", albumCount: 1, trackCount: 9 }],
    tracks: [
      {
        id: "t1",
        albumId: "al1",
        albumTitle: "Nocturnes",
        libraryId: "m1",
        disc: 1,
        number: 1,
        title: "Op. 9 No. 2",
        artists: [{ id: "ar1", name: "Chopin" }],
        albumArtist: { id: "ar1", name: "Chopin" },
        durationMs: 187_000,
        size: 1,
        mime: "audio/mpeg",
        coverHash: null,
        canDownload: true,
      },
    ],
    playlists: [{ id: "p1", name: "Chopin mix", trackCount: 4, durationMs: 1, updatedAt: 1 }],
  });
});

describe("Search, music section", () => {
  it("shows albums, artists, songs and playlists beside book results", async () => {
    render(Search);
    await fireEvent.input(screen.getByLabelText("Search books and music"), {
      target: { value: "chopin" },
    });
    expect(await screen.findByRole("link", { name: /Nocturnes/ })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
    expect(screen.getByRole("link", { name: /Artist · 9 songs/ })).toHaveAttribute(
      "href",
      "/music/artists/ar1",
    );
    expect(screen.getByRole("link", { name: /Chopin mix/ })).toHaveAttribute(
      "href",
      "/music/playlists/p1",
    );
    expect(h.musicSearch.mock.calls[0]?.[0]).toBe("chopin");
    await fireEvent.click(screen.getByRole("button", { name: /Op\. 9 No\. 2/ }));
    expect(h.playAlbumFrom).toHaveBeenCalledWith("al1", "t1");
  });

  it("does not call the music endpoint without a music library", async () => {
    session.me = { id: "u", isAdmin: false, libraries: [] } as never;
    render(Search);
    await fireEvent.input(screen.getByLabelText("Search books"), { target: { value: "emma" } });
    await screen.findByText(/No books match/);
    expect(h.musicSearch).not.toHaveBeenCalled();
  });
});
