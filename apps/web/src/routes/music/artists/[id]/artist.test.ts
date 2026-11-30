import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const h = vi.hoisted(() => ({
  artist: vi.fn(),
  offline: { v: false },
  albums: { v: [] as unknown[] },
  downloaded: { v: new Set<string>() },
  startRadio: vi.fn((..._a: unknown[]) => Promise.resolve(true)),
}));

vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: { startRadio: (...a: unknown[]) => h.startRadio(...a) },
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({
  page: { params: { id: "ar" }, url: new URL("http://x/music/artists/ar") },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { artist: h.artist },
}));
vi.mock("$lib/auth/session.svelte", () => ({
  session: {
    get offline() {
      return h.offline.v;
    },
  },
}));
vi.mock("$lib/offline/music-downloads.svelte", () => ({
  musicDownloads: {
    downloadedAlbums: () => h.albums.v,
    isDownloaded: (_k: string, id: string) => h.downloaded.v.has(id),
  },
}));
vi.mock("$lib/music/AlbumCard.svelte", async () => ({
  default: (await import("$lib/testing/AlbumCardStub.svelte")).default,
}));

import Page from "./+page.svelte";

function alb(id: string, title: string, artistId = "ar") {
  return {
    kind: "album",
    id,
    libraryId: "l1",
    title,
    albumArtist: { id: artistId, name: artistId === "ar" ? "Bach" : "Other" },
    year: 1741,
    type: "album",
    trackCount: 1,
    durationMs: 1000,
    coverHash: null,
    addedAt: 1,
    tracks: [
      {
        id: `t-${id}`,
        albumId: id,
        albumTitle: title,
        libraryId: "l1",
        disc: 1,
        number: 1,
        title: "x",
        artists: [{ id: "ar", name: "Bach" }],
        albumArtist: { id: artistId, name: "n" },
        durationMs: 1,
        size: 1,
        mime: "audio/mpeg",
        coverHash: null,
        canDownload: true,
      },
    ],
  };
}

function detail(appearsOn: unknown[] = []) {
  return {
    artist: { id: "ar", libraryId: "l1", name: "Bach", albumCount: 2, trackCount: 20 },
    albums: [alb("a1", "Goldberg"), alb("a2", "Partitas")],
    appearsOn,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.offline.v = false;
  h.albums.v = [];
  h.downloaded.v = new Set();
  h.artist.mockResolvedValue(detail());
});

describe("Artist radio", () => {
  it("Start radio seeds a radio from the artist", async () => {
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: /Start radio/ }));
    expect(h.startRadio).toHaveBeenCalledWith({ type: "artist", id: "ar" });
  });

  it("is disabled offline", async () => {
    h.offline.v = true;
    h.albums.v = [alb("a1", "Goldberg")];
    h.downloaded.v = new Set(["a1"]);
    render(Page);
    expect(await screen.findByRole("button", { name: /Start radio/ })).toBeDisabled();
  });
});

describe("Artist detail", () => {
  it("shows the albums and no Appears on when empty", async () => {
    render(Page);
    expect(await screen.findByRole("heading", { name: "Bach" })).toBeInTheDocument();
    expect(screen.getByText("2 albums · 20 songs")).toBeInTheDocument();
    expect(screen.getByText("Goldberg")).toBeInTheDocument();
    expect(screen.getByText("Partitas")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Appears on" })).toBeNull();
  });

  it("shows the artist's cover image when present, else the initial", async () => {
    render(Page);
    await screen.findByRole("heading", { name: "Bach" });
    expect(screen.queryByTestId("artist-art")).toBeNull();
    cleanup();
    const d = detail();
    h.artist.mockResolvedValue({
      ...d,
      artist: { ...d.artist, coverAlbumId: "a2", coverHash: "hh" },
    });
    render(Page);
    const art = await screen.findByTestId("artist-art");
    expect(art.querySelector("img")?.getAttribute("src")).toBe(
      "/api/items/a2/cover?size=full&v=hh",
    );
  });

  it("shows Appears on when present", async () => {
    h.artist.mockResolvedValue(detail([alb("a9", "Various Hits", "va")]));
    render(Page);
    expect(await screen.findByRole("heading", { name: "Appears on" })).toBeInTheDocument();
    expect(screen.getByText("Various Hits")).toBeInTheDocument();
  });

  it("offline shows only downloaded albums, built from snapshots", async () => {
    h.offline.v = true;
    h.albums.v = [alb("a1", "Goldberg"), alb("a9", "Various Hits", "va")];
    h.downloaded.v = new Set(["a1", "a9"]);
    render(Page);
    expect(await screen.findByRole("heading", { name: "Bach" })).toBeInTheDocument();
    expect(h.artist).not.toHaveBeenCalled();
    expect(screen.getByText("Goldberg")).toBeInTheDocument();
    expect(screen.getByText("Various Hits")).toBeInTheDocument();
    expect(screen.queryByText("Partitas")).toBeNull();
  });

  it("offline with nothing downloaded says You're offline", async () => {
    h.offline.v = true;
    render(Page);
    expect(await screen.findByText("You're offline")).toBeInTheDocument();
  });
});
