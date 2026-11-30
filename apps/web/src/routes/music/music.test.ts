import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  url: { current: new URL("http://x/music") },
  albums: vi.fn(),
  artists: vi.fn(),
  genres: vi.fn(),
  tracks: vi.fn(),
  playlists: vi.fn(),
  createPlaylist: vi.fn(),
  playAlbumFrom: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return h.url.current;
    },
    params: {},
  },
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    albums: h.albums,
    artists: h.artists,
    genres: h.genres,
    tracks: h.tracks,
    playlists: h.playlists,
    createPlaylist: h.createPlaylist,
  },
}));
vi.mock("$lib/music/play", () => ({
  playAlbumFrom: (...a: unknown[]) => h.playAlbumFrom(...a),
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { clearPagedCache } from "$lib/music/paged.svelte";
import Music from "./+page.svelte";

function album(id: string, title: string, artist = "Chopin", over: Record<string, unknown> = {}) {
  return {
    kind: "album" as const,
    id,
    libraryId: "m1",
    title,
    albumArtist: { id: `ar-${artist}`, name: artist },
    year: 1840,
    type: "album" as const,
    trackCount: 9,
    durationMs: 3_000_000,
    coverHash: null,
    addedAt: 1,
    ...over,
  };
}
function track(id: string, title: string) {
  return {
    id,
    albumId: "al1",
    albumTitle: "Nocturnes",
    libraryId: "m1",
    disc: 1,
    number: 1,
    title,
    artists: [{ id: "ar1", name: "Chopin" }],
    albumArtist: { id: "ar1", name: "Chopin" },
    durationMs: 187_000,
    size: 1000,
    mime: "audio/mpeg",
    coverHash: null,
    canDownload: true,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  clearPagedCache();
  h.url.current = new URL("http://x/music");
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { id: "u1", isAdmin: false, libraries: [] } as never;
  h.albums.mockResolvedValue({
    albums: [album("al1", "Nocturnes"), album("al2", "Etudes")],
    total: 2,
  });
  h.artists.mockResolvedValue({
    artists: [{ id: "ar1", libraryId: "m1", name: "Chopin", albumCount: 2, trackCount: 14 }],
    total: 1,
  });
  h.tracks.mockResolvedValue({ tracks: [track("t1", "Op. 9 No. 2")], total: 1 });
  h.playlists.mockResolvedValue({
    playlists: [
      { id: "p1", name: "Road trip", trackCount: 12, durationMs: 2_700_000, updatedAt: 1 },
    ],
  });
});
afterEach(cleanup);

describe("Music tab segments", () => {
  it("opens on Overview: playlists grid with a New tile, then albums", async () => {
    render(Music);
    expect(screen.getByRole("heading", { name: "Music" })).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Music sections" });
    expect(
      within(group)
        .getAllByRole("button")
        .map((b) => b.textContent?.trim()),
    ).toEqual(["Overview", "Playlists", "Artists", "Genres", "Songs"]);
    expect(within(group).getByRole("button", { name: "Overview" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Playlists" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Albums" })).toBeInTheDocument();
    const grid = screen.getByLabelText("Your playlists");
    expect(within(grid).getByRole("button", { name: "New playlist" })).toBeInTheDocument();
    const link = await within(grid).findByRole("link", { name: /Road trip/ });
    expect(link).toHaveAttribute("href", "/music/playlists/p1");
    expect(link).toHaveTextContent("12 songs · 45 min");
    expect(await screen.findByRole("link", { name: /Nocturnes/ })).toHaveAttribute(
      "href",
      "/music/albums/al1",
    );
  });

  it("maps ?tab=albums to Overview and ?tab=playlists to its own Playlists tab", async () => {
    h.url.current = new URL("http://x/music?tab=albums");
    render(Music);
    expect(screen.getByRole("button", { name: "Overview" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    cleanup();
    h.url.current = new URL("http://x/music?tab=playlists");
    render(Music);
    expect(screen.getByRole("button", { name: "Playlists" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Overview" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    // The tab shows the playlists on their own: no Albums section.
    const grid = await screen.findByLabelText("Your playlists");
    expect(within(grid).getByRole("button", { name: "New playlist" })).toBeInTheDocument();
    expect(await within(grid).findByRole("link", { name: /Road trip/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Albums" })).toBeNull();
  });

  it("the account default can be Playlists", () => {
    session.me = { id: "u1", libraries: [], preferences: { musicView: "playlists" } } as never;
    render(Music);
    expect(screen.getByRole("button", { name: "Playlists" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("?tab= wins over the account default, which wins over Overview", async () => {
    session.me = { id: "u1", libraries: [], preferences: { musicView: "songs" } } as never;
    render(Music);
    expect(screen.getByRole("button", { name: "Songs" })).toHaveAttribute("aria-pressed", "true");
    cleanup();
    h.url.current = new URL("http://x/music?tab=artists");
    render(Music);
    expect(screen.getByRole("button", { name: "Artists" })).toHaveAttribute("aria-pressed", "true");
  });

  it("writes a picked segment to the URL without touching the saved default", async () => {
    render(Music);
    await fireEvent.click(screen.getByRole("button", { name: "Songs" }));
    expect(h.goto).toHaveBeenCalledWith(
      "/music?tab=songs",
      expect.objectContaining({ replaceState: true }),
    );
    expect(localStorage.getItem("sb.music.tab")).toBeNull();
  });

  it("starts the albums on the saved library, or All when it is missing", async () => {
    const libs = [
      { id: "m1", name: "Main", kind: "music", role: "listener", canDownload: true },
      { id: "m2", name: "Vinyl", kind: "music", role: "listener", canDownload: true },
    ];
    session.me = { id: "u1", libraries: libs, preferences: { musicLibrary: "m2" } } as never;
    render(Music);
    await waitFor(() => expect(h.albums.mock.calls.at(-1)?.[0]).toMatchObject({ library: "m2" }));
    cleanup();
    h.albums.mockClear();
    session.me = { id: "u1", libraries: libs, preferences: { musicLibrary: "gone" } } as never;
    render(Music);
    await waitFor(() => expect(h.albums).toHaveBeenCalled());
    expect(h.albums.mock.calls[0]?.[0].library).toBeUndefined();
  });

  it("shows only the New playlist tiles and a hint with no playlists", async () => {
    h.playlists.mockResolvedValue({ playlists: [] });
    render(Music);
    expect(
      await screen.findByText("No playlists yet. Make one from any album or song."),
    ).toBeInTheDocument();
    const grid = screen.getByLabelText("Your playlists");
    // "New playlist" and "New smart playlist"
    expect(within(grid).getAllByRole("button")).toHaveLength(2);
    expect(within(grid).queryAllByRole("link")).toHaveLength(0);
  });

  it("creates a playlist from the New playlist row and reports a name conflict", async () => {
    h.createPlaylist.mockRejectedValueOnce(
      new ApiError({ kind: "http", status: 409, code: "name_taken" }),
    );
    render(Music);
    await fireEvent.click(screen.getByRole("button", { name: "New playlist" }));
    await fireEvent.input(screen.getByLabelText("Playlist name"), {
      target: { value: "Road trip" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(
      await screen.findByText("You already have a playlist with that name."),
    ).toBeInTheDocument();

    h.createPlaylist.mockResolvedValueOnce({ id: "p9", name: "Fresh" });
    await fireEvent.input(screen.getByLabelText("Playlist name"), { target: { value: "Fresh" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.goto).toHaveBeenCalledWith("/music/playlists/p9"));
  });

  it("offline hides New playlist and shows no server playlists", async () => {
    session.onlineFlag = false;
    render(Music);
    expect(screen.queryByRole("button", { name: "New playlist" })).toBeNull();
    expect(screen.getByText("No downloaded playlists on this phone.")).toBeInTheDocument();
    expect(h.playlists).not.toHaveBeenCalled();
  });
});

describe("Albums tab", () => {
  it("lists albums as links and re-queries when the sort changes", async () => {
    render(Music);
    const link = await screen.findByRole("link", { name: /Nocturnes/ });
    expect(link).toHaveAttribute("href", "/music/albums/al1");
    expect(h.albums.mock.calls[0]?.[0]).toMatchObject({
      limit: 50,
      offset: 0,
      sort: "added",
      order: "desc",
    });
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "title" } });
    await waitFor(() =>
      expect(h.albums.mock.calls.at(-1)?.[0]).toMatchObject({ sort: "title", order: "asc" }),
    );
  });

  it("shows the library switcher only with more than one music library", async () => {
    session.me = {
      id: "u1",
      isAdmin: false,
      libraries: [
        { id: "m1", name: "Main", kind: "music", role: "listener", canDownload: true },
        { id: "m2", name: "Vinyl", kind: "music", role: "listener", canDownload: true },
      ],
    } as never;
    render(Music);
    await fireEvent.click(screen.getByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Vinyl" }));
    await waitFor(() => expect(h.albums.mock.calls.at(-1)?.[0]).toMatchObject({ library: "m2" }));
  });
});

describe("Artists tab", () => {
  it("shows rows with counts linking to Artist detail", async () => {
    h.url.current = new URL("http://x/music?tab=artists");
    render(Music);
    const link = await screen.findByRole("link", { name: /Chopin/ });
    expect(link).toHaveAttribute("href", "/music/artists/ar1");
    expect(link).toHaveTextContent("2 albums · 14 songs");
    // No art: the initial circle, no image.
    expect(link.querySelector("img")).toBeNull();
    expect(screen.queryByTestId("artist-art")).toBeNull();
    expect(link).toHaveTextContent("C");
  });

  it("shows the cover of the artist's album in the circle when there is one", async () => {
    h.artists.mockResolvedValue({
      artists: [
        {
          id: "ar1",
          libraryId: "m1",
          name: "Chopin",
          albumCount: 2,
          trackCount: 14,
          coverAlbumId: "al1",
          coverHash: "abc",
        },
      ],
      total: 1,
    });
    h.url.current = new URL("http://x/music?tab=artists");
    render(Music);
    const link = await screen.findByRole("link", { name: /Chopin/ });
    expect(screen.getByTestId("artist-art")).toBeInTheDocument();
    expect(link.querySelector("img")?.getAttribute("src")).toBe(
      "/api/items/al1/cover?size=thumb&v=abc",
    );
  });
});

describe("Coming back to Music", () => {
  const twoLibs = {
    id: "u1",
    isAdmin: false,
    libraries: [
      { id: "m1", name: "Main", kind: "music", role: "listener", canDownload: true },
      { id: "m2", name: "Vinyl", kind: "music", role: "listener", canDownload: true },
    ],
  } as never;

  it("keeps the library choice and the song sort after leaving and returning", async () => {
    session.me = twoLibs;
    h.url.current = new URL("http://x/music?tab=songs");
    const first = render(Music);
    await fireEvent.click(screen.getByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Vinyl" }));
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "artist" } });
    await waitFor(() =>
      expect(h.tracks.mock.calls.at(-1)?.[0]).toMatchObject({ library: "m2", sort: "artist" }),
    );
    first.unmount();

    render(Music);
    expect(screen.getByRole("button", { name: /current: Vinyl/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Sort")).toHaveValue("artist");
  });

  it("keeps 'All libraries' over the account's default library", async () => {
    session.me = { ...(twoLibs as object), preferences: { musicLibrary: "m2" } } as never;
    const first = render(Music);
    await fireEvent.click(screen.getByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "All libraries" }));
    first.unmount();
    render(Music);
    expect(screen.getByRole("button", { name: /current: All libraries/ })).toBeInTheDocument();
  });

  it("lists the songs at once on return, before the server answers", async () => {
    h.url.current = new URL("http://x/music?tab=songs");
    const first = render(Music);
    await screen.findByRole("button", { name: /^Op\. 9 No\. 2/ });
    first.unmount();

    h.tracks.mockReturnValue(new Promise(() => {})); // the refresh never answers
    render(Music);
    expect(screen.getByRole("button", { name: /^Op\. 9 No\. 2/ })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });
});

describe("Genres tab", () => {
  const rock = { id: "g1", libraryId: "m1", name: "Rock", albumCount: 3, trackCount: 40 };
  const jazz = { id: "g2", libraryId: "m1", name: "Jazz", albumCount: 1, trackCount: 1 };

  it("shows tappable tiles with counts linking to the genre page", async () => {
    h.genres.mockResolvedValue({ genres: [jazz, rock] });
    h.url.current = new URL("http://x/music?tab=genres");
    render(Music);
    const link = await screen.findByRole("link", { name: /Rock/ });
    expect(link).toHaveAttribute("href", "/music/genres/g1");
    expect(link).toHaveTextContent("3 albums · 40 songs");
    expect(screen.getByRole("link", { name: /Jazz/ })).toHaveTextContent("1 album · 1 song");
    // Server order is kept.
    const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs.filter((x) => x?.startsWith("/music/genres/"))).toEqual([
      "/music/genres/g2",
      "/music/genres/g1",
    ]);
    expect(screen.getByRole("button", { name: "Genres" })).toHaveAttribute("aria-pressed", "true");
  });

  it("asks for the picked library only, and says so when there are no genres", async () => {
    h.genres.mockResolvedValue({ genres: [] });
    session.me = {
      id: "u1",
      isAdmin: false,
      libraries: [
        { id: "m1", name: "Main", kind: "music", role: "listener", canDownload: true },
        { id: "m2", name: "Vinyl", kind: "music", role: "listener", canDownload: true },
      ],
    } as never;
    h.url.current = new URL("http://x/music?tab=genres");
    render(Music);
    expect(await screen.findByText(/No genres yet/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: /Switch library/ }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Vinyl" }));
    await waitFor(() => expect(h.genres.mock.calls.at(-1)?.[0]).toEqual({ library: "m2" }));
  });

  it("offline needs a connection and asks for nothing", async () => {
    session.onlineFlag = false;
    h.url.current = new URL("http://x/music?tab=genres");
    render(Music);
    expect(screen.getByText("Genres need a connection.")).toBeInTheDocument();
    expect(h.genres).not.toHaveBeenCalled();
  });

  it("is a choice for the account's default view", () => {
    session.me = { id: "u1", libraries: [], preferences: { musicView: "genres" } } as never;
    h.genres.mockResolvedValue({ genres: [] });
    render(Music);
    expect(screen.getByRole("button", { name: "Genres" })).toHaveAttribute("aria-pressed", "true");
  });

  it("offers a retry when loading fails", async () => {
    h.genres.mockRejectedValueOnce(new Error("boom"));
    h.genres.mockResolvedValue({ genres: [rock] });
    h.url.current = new URL("http://x/music?tab=genres");
    render(Music);
    expect(await screen.findByText("Couldn't load genres.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /Rock/ })).toBeInTheDocument();
  });
});

describe("Songs tab", () => {
  it("plays the album from the tapped track", async () => {
    h.url.current = new URL("http://x/music?tab=songs");
    render(Music);
    const row = await screen.findByRole("button", { name: /^Op\. 9 No\. 2/ });
    expect(row).toHaveTextContent("Chopin · Nocturnes");
    expect(row).toHaveTextContent("3:07");
    await fireEvent.click(row);
    expect(h.playAlbumFrom).toHaveBeenCalledWith("al1", "t1");
  });

  it("sorts through the API and offers the More menu", async () => {
    h.url.current = new URL("http://x/music?tab=songs");
    render(Music);
    await screen.findByRole("button", { name: /^Op\. 9 No\. 2/ });
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "album" } });
    await waitFor(() =>
      expect(h.tracks.mock.calls.at(-1)?.[0]).toMatchObject({ sort: "album", order: "asc" }),
    );
    await fireEvent.click(await screen.findByRole("button", { name: /More for Op\. 9/ }));
    expect(screen.getByRole("button", { name: "Add to playlist" })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Go to album" }));
    expect(h.goto).toHaveBeenCalledWith("/music/albums/al1");
  });
});
