import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { musicPlayer, player } = vi.hoisted(() => ({
  musicPlayer: {
    current: null as unknown,
    playing: false,
    positionMs: 72_000,
    durationMs: 283_000,
    percent: 25,
    shuffle: false,
    repeat: "off" as "off" | "all" | "one",
    toggle: vi.fn(),
    next: vi.fn(() => Promise.resolve()),
    previous: vi.fn(() => Promise.resolve()),
    toggleShuffle: vi.fn(),
    cycleRepeat: vi.fn(),
  },
  player: { openFull: vi.fn() },
}));

vi.mock("$lib/player/music-engine.svelte", () => ({ musicPlayer }));
vi.mock("$lib/player/engine.svelte", () => ({ player }));

import { track } from "$lib/testing/music-fixtures";
import { theme } from "$lib/theme.svelte";
import MusicMiniPlayer from "./MusicMiniPlayer.svelte";
import { viewport } from "./viewport.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  musicPlayer.current = track({ id: "t1", title: "Aria" });
  musicPlayer.playing = true;
  musicPlayer.shuffle = false;
  musicPlayer.repeat = "off";
  theme.adopt({ theme: "modern", scheme: "system" });
  viewport.desktop = false;
  viewport.tablet = false;
});
afterEach(cleanup);

describe("player bar (Classic, and Modern on the desktop)", () => {
  it("keeps the phone mini player for Modern below the desktop width", () => {
    render(MusicMiniPlayer);
    expect(screen.queryByRole("region", { name: "Now playing" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open player: Aria" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Previous track" })).toBeNull();
  });

  it("shows the full bar with transport controls in Classic", async () => {
    theme.adopt({ theme: "classic", scheme: "light" });
    render(MusicMiniPlayer);
    const bar = screen.getByRole("region", { name: "Now playing" });
    expect(bar).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(musicPlayer.toggle).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Next track" }));
    expect(musicPlayer.next).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Previous track" }));
    expect(musicPlayer.previous).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: /^Shuffle off/ }));
    expect(musicPlayer.toggleShuffle).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: /^Repeat off/ }));
    expect(musicPlayer.cycleRepeat).toHaveBeenCalledOnce();
    expect(screen.getByText("1:12 / 4:43")).toBeInTheDocument();
  });

  it("opens the full player from the title and the expand button", async () => {
    theme.adopt({ theme: "classic", scheme: "dark" });
    render(MusicMiniPlayer);
    await fireEvent.click(screen.getByRole("button", { name: "Open player: Aria" }));
    await fireEvent.click(screen.getByRole("button", { name: "Expand player" }));
    expect(player.openFull).toHaveBeenCalledTimes(2);
  });

  it("is the full bar for Modern on the desktop", () => {
    viewport.desktop = true;
    render(MusicMiniPlayer);
    expect(screen.getByRole("region", { name: "Now playing" })).toBeInTheDocument();
  });

  it("reflects shuffle as a pressed toggle", () => {
    theme.adopt({ theme: "classic", scheme: "light" });
    musicPlayer.shuffle = true;
    render(MusicMiniPlayer);
    expect(screen.getByRole("button", { name: /^Shuffle on/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
