import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { musicPlayer, player, isTrackDownloaded, goto } = vi.hoisted(() => ({
  musicPlayer: {
    current: null as unknown,
    context: null as unknown,
    playing: false,
    loading: false,
    error: null as string | null,
    positionMs: 72_000,
    durationMs: 283_000,
    percent: 25,
    shuffle: false,
    repeat: "off" as "off" | "all" | "one",
    upNext: [] as unknown[],
    remaining: [] as unknown[],
    autoplayFrom: null as string | null,
    stopAutoplay: vi.fn(),
    startRadio: vi.fn(() => Promise.resolve(true)),
    toggle: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
    next: vi.fn(() => Promise.resolve()),
    previous: vi.fn(() => Promise.resolve()),
    toggleShuffle: vi.fn(),
    cycleRepeat: vi.fn(),
    seekTo: vi.fn(),
    jumpToOrder: vi.fn(() => Promise.resolve()),
  },
  player: { openFull: vi.fn(), closeFull: vi.fn(), item: null as unknown },
  isTrackDownloaded: vi.fn(() => false),
  goto: vi.fn(),
}));

vi.mock("$lib/player/music-engine.svelte", () => ({ musicPlayer }));
vi.mock("$lib/player/engine.svelte", () => ({ player }));
vi.mock("$lib/offline/music-downloads.svelte", () => ({
  musicDownloads: { isTrackDownloaded },
}));
vi.mock("$app/navigation", () => ({ goto }));
vi.mock(
  "$lib/music/likes.svelte",
  async () => (await import("$lib/testing/likes-mock")).likesModule,
);

import { session } from "$lib/auth/session.svelte";
import { fakeLikes } from "$lib/testing/likes-mock";
import { track } from "$lib/testing/music-fixtures";
import MiniPlayer from "./MiniPlayer.svelte";
import MusicMiniPlayer from "./MusicMiniPlayer.svelte";
import MusicPlayerOverlay from "./MusicPlayerOverlay.svelte";

const t1 = track({ id: "t1", title: "Aria" });
const next = (n: number) => track({ id: `n${n}`, title: `Next ${n}` });

function queue(n: number) {
  return Array.from({ length: n }, (_, i) => ({ track: next(i + 1), pos: i + 1 }));
}

beforeEach(() => {
  vi.clearAllMocks();
  musicPlayer.current = t1;
  musicPlayer.context = { type: "album", id: "a1", name: "Goldberg Variations", tracks: [t1] };
  musicPlayer.playing = false;
  musicPlayer.error = null;
  musicPlayer.autoplayFrom = null;
  session.onlineFlag = true;
  session.networkFailed = false;
  musicPlayer.shuffle = false;
  musicPlayer.repeat = "off";
  musicPlayer.upNext = queue(3);
  musicPlayer.remaining = queue(6);
  isTrackDownloaded.mockReturnValue(false);
  fakeLikes.reset();
});
afterEach(cleanup);

describe("hearts in the players", () => {
  it("the mini player's heart reflects and toggles the current track", async () => {
    render(MusicMiniPlayer);
    const heart = screen.getByRole("button", { name: "Like" });
    expect(heart).toHaveAttribute("aria-pressed", "false");
    await fireEvent.click(heart);
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
    expect(player.openFull).not.toHaveBeenCalled();
  });

  it("the mini player shows a liked track as liked", () => {
    fakeLikes.liked = new Set(["t1"]);
    render(MusicMiniPlayer);
    expect(screen.getByRole("button", { name: "Remove from Liked Songs" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("the mini player's heart is disabled offline", () => {
    fakeLikes.canEdit = false;
    render(MusicMiniPlayer);
    expect(screen.getByRole("button", { name: "Like" })).toBeDisabled();
  });

  it("the overlay has a heart and a Like menu entry", async () => {
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Like" }));
    expect(fakeLikes.toggle).toHaveBeenCalledWith("t1");
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const menu = screen.getByRole("dialog", { name: "More" });
    await fireEvent.click(within(menu).getByRole("button", { name: "Like" }));
    expect(fakeLikes.toggle).toHaveBeenCalledTimes(2);
  });

  it("the overlay menu says Remove from Liked Songs for a liked track", async () => {
    fakeLikes.liked = new Set(["t1"]);
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const menu = screen.getByRole("dialog", { name: "More" });
    expect(
      within(menu).getByRole("button", { name: "Remove from Liked Songs" }),
    ).toBeInTheDocument();
  });

  it("says Liked Songs when playing from the liked context", () => {
    musicPlayer.context = { type: "liked", id: "liked", name: "Liked Songs", tracks: [t1] };
    render(MusicPlayerOverlay);
    expect(screen.getByText("Playing from Liked Songs")).toBeInTheDocument();
    expect(screen.getByText("Up next from Liked Songs")).toBeInTheDocument();
  });
});

describe("radio and autoplay in the overlay", () => {
  it("the menu's Start radio seeds a radio from the current track", async () => {
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const menu = screen.getByRole("dialog", { name: "More" });
    await fireEvent.click(within(menu).getByRole("button", { name: "Start radio" }));
    expect(musicPlayer.startRadio).toHaveBeenCalledWith({ type: "track", id: "t1" });
  });

  it("Start radio is disabled offline with the hint", async () => {
    session.onlineFlag = false;
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const menu = screen.getByRole("dialog", { name: "More" });
    const b = within(menu).getByRole("button", { name: /Start radio/ });
    expect(b).toBeDisabled();
    expect(within(menu).getByText("Radio needs a connection.")).toBeInTheDocument();
  });

  it("shows no autoplay banner by default", () => {
    render(MusicPlayerOverlay);
    expect(screen.queryByText(/Autoplay: similar to/)).toBeNull();
  });

  it("shows 'Autoplay: similar to <name>' and the x stops it", async () => {
    musicPlayer.autoplayFrom = "Goldberg Variations";
    render(MusicPlayerOverlay);
    expect(screen.getByText("Autoplay: similar to Goldberg Variations")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Stop autoplay" }));
    expect(musicPlayer.stopAutoplay).toHaveBeenCalledOnce();
  });
});

describe("MusicMiniPlayer", () => {
  it("shows title and artist, toggles without opening, opens on tap", async () => {
    render(MusicMiniPlayer);
    expect(screen.getByText("Aria")).toBeInTheDocument();
    expect(screen.getByText("Artist")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(musicPlayer.toggle).toHaveBeenCalledOnce();
    expect(player.openFull).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Open player: Aria" }));
    expect(player.openFull).toHaveBeenCalledOnce();
  });

  it("shows Pause while playing", () => {
    musicPlayer.playing = true;
    render(MusicMiniPlayer);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });

  it("renders nothing without a track", () => {
    musicPlayer.current = null;
    render(MusicMiniPlayer);
    expect(screen.queryByRole("button", { name: /Open player/ })).toBeNull();
  });
});

describe("book MiniPlayer stays a book player", () => {
  it("renders nothing when no book is loaded", () => {
    render(MiniPlayer);
    expect(screen.queryByRole("button", { name: /Open player/ })).toBeNull();
  });
});

describe("MusicPlayerOverlay", () => {
  it("shows where it plays from and the track", () => {
    render(MusicPlayerOverlay);
    expect(screen.getByText("Playing from album · Goldberg Variations")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Aria" })).toBeInTheDocument();
    expect(screen.getByText("Up next from this album")).toBeInTheDocument();
    expect(screen.queryByLabelText("Downloaded")).toBeNull();
  });

  it("says playlist for a playlist context and shows the Downloaded check", () => {
    musicPlayer.context = { type: "playlist", id: "p1", name: "Road trip", tracks: [t1] };
    isTrackDownloaded.mockReturnValue(true);
    render(MusicPlayerOverlay);
    expect(screen.getByText("Playing from playlist · Road trip")).toBeInTheDocument();
    expect(screen.getByText("Up next from this playlist")).toBeInTheDocument();
    expect(screen.getByLabelText("Downloaded")).toBeInTheDocument();
  });

  it("has no speed, sleep, bookmark or chapter controls", () => {
    render(MusicPlayerOverlay);
    expect(screen.queryByText("Speed")).toBeNull();
    expect(screen.queryByLabelText(/Sleep/)).toBeNull();
    expect(screen.queryByLabelText(/bookmark/i)).toBeNull();
    expect(screen.queryByLabelText(/chapter/i)).toBeNull();
  });

  it("scrubber is a native range with spoken value text", () => {
    render(MusicPlayerOverlay);
    const r = screen.getByRole("slider", { name: "Track position" });
    expect(r).toHaveAttribute("type", "range");
    expect(r.getAttribute("aria-valuetext")).toMatch(/1 minute 12 seconds of 4 minutes 43 seconds/);
  });

  it("shuffle shows its dot and reflects the state", async () => {
    const view = render(MusicPlayerOverlay);
    expect(screen.queryByTestId("shuffle-dot")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /Shuffle off/ }));
    expect(musicPlayer.toggleShuffle).toHaveBeenCalledOnce();
    view.unmount();
    musicPlayer.shuffle = true;
    render(MusicPlayerOverlay);
    expect(screen.getByTestId("shuffle-dot")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Shuffle on/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("repeat cycles on tap and shows the 1 badge only for repeat one", async () => {
    const view = render(MusicPlayerOverlay);
    expect(screen.queryByTestId("repeat-badge")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Repeat off, tap to change" }));
    expect(musicPlayer.cycleRepeat).toHaveBeenCalledOnce();
    view.unmount();
    musicPlayer.repeat = "one";
    render(MusicPlayerOverlay);
    expect(screen.getByTestId("repeat-badge")).toHaveTextContent("1");
    expect(screen.getByText("Repeating this song")).toBeInTheDocument();
  });

  it("transport buttons call the engine", async () => {
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Next track" }));
    await fireEvent.click(screen.getByRole("button", { name: "Previous track" }));
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(musicPlayer.next).toHaveBeenCalledOnce();
    expect(musicPlayer.previous).toHaveBeenCalledOnce();
    expect(musicPlayer.toggle).toHaveBeenCalledOnce();
  });

  it("Up next lists three, Show all expands the rest, tapping a row jumps", async () => {
    render(MusicPlayerOverlay);
    expect(screen.getByText("Next 3")).toBeInTheDocument();
    expect(screen.queryByText("Next 4")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText("Next 6")).toBeInTheDocument();
    await fireEvent.click(screen.getByText("Next 5"));
    expect(musicPlayer.jumpToOrder).toHaveBeenCalledWith(5);
  });

  it("no Show all when everything already fits", () => {
    musicPlayer.remaining = queue(2);
    musicPlayer.upNext = queue(2);
    render(MusicPlayerOverlay);
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("More offers add to playlist, go to album and go to artist", async () => {
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(screen.getAllByRole("button", { name: /Add to playlist/ }).length).toBeGreaterThan(1);
    expect(screen.getByRole("button", { name: /Go to artist/ })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: /Go to album/ }));
    expect(player.closeFull).toHaveBeenCalled();
    expect(goto).toHaveBeenCalledWith("/music/albums/alb1");
  });

  it("minimise closes the overlay", async () => {
    render(MusicPlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Minimise player" }));
    expect(player.closeFull).toHaveBeenCalled();
  });
});
