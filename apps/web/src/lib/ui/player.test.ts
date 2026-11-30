import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { player, isDownloaded } = vi.hoisted(() => {
  const player = {
    item: {
      id: "b1",
      title: "Pride and Prejudice",
      coverHash: null,
      authors: [{ name: "Jane Austen" }],
    } as unknown,
    playing: false,
    loading: false,
    error: null as string | null,
    positionMs: 462_000,
    speed: 1.2,
    sleep: { mode: "off", remainingMs: 0, untilBookMs: null },
    scope: {
      positionMs: 462_000,
      durationMs: 1_091_000,
      startMs: 0,
      endMs: 1_091_000,
      title: "Chapter 34",
      number: 34,
    },
    chapterIndex: 1,
    percent: 62,
    leftMs: 22_320_000,
    chapters: [
      { idx: 0, title: "Chapter 33", startMs: 0, endMs: 1000 },
      { idx: 1, title: "Chapter 34", startMs: 1000, endMs: 2000 },
    ],
    play: vi.fn(() => Promise.resolve()),
    toggle: vi.fn(),
    skip: vi.fn(),
    seekTo: vi.fn(() => Promise.resolve()),
    cycleSpeed: vi.fn(),
    cycleSleep: vi.fn(),
    addBookmark: vi.fn(() => Promise.resolve()),
    previousChapter: vi.fn(() => Promise.resolve()),
    nextChapter: vi.fn(() => Promise.resolve()),
    openFull: vi.fn(),
    closeFull: vi.fn(),
  };
  return { player, isDownloaded: vi.fn(() => true) };
});

vi.mock("$lib/player/engine.svelte", () => ({ player }));
vi.mock("$lib/offline/downloads.svelte", () => ({ downloads: { isDownloaded } }));

import MiniPlayer from "./MiniPlayer.svelte";
import PlayerOverlay from "./PlayerOverlay.svelte";

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  player.error = null;
  player.playing = false;
});

describe("MiniPlayer", () => {
  it("shows chapter and time left, toggles play without opening", async () => {
    render(MiniPlayer);
    expect(screen.getByText("Chapter 34")).toBeInTheDocument();
    expect(screen.getByText(/Pride and Prejudice · 6h 12m left/)).toBeInTheDocument();
    expect(screen.getByLabelText("Downloaded")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(player.toggle).toHaveBeenCalledOnce();
    expect(player.openFull).not.toHaveBeenCalled();
  });

  it("opens the full player on tap and Enter", async () => {
    render(MiniPlayer);
    const dock = screen.getByRole("button", { name: /Open player/ });
    await fireEvent.click(dock);
    await fireEvent.keyDown(dock, { key: "Enter" });
    expect(player.openFull).toHaveBeenCalledTimes(2);
  });
});

describe("PlayerOverlay", () => {
  it("renders chapter title, scrubber with spoken value and book line", () => {
    render(PlayerOverlay);
    expect(screen.getByRole("heading", { name: "Chapter 34" })).toBeInTheDocument();
    const range = screen.getByRole("slider");
    expect(range).toHaveAttribute(
      "aria-valuetext",
      expect.stringContaining("7 minutes 42 seconds"),
    );
    expect(screen.getByText("Book: 62% · 6h 12m left")).toBeInTheDocument();
    expect(screen.getByText("-10:29")).toBeInTheDocument();
  });

  it("commits a seek on change, relative to the chapter start", async () => {
    render(PlayerOverlay);
    const range = screen.getByRole("slider");
    await fireEvent.input(range, { target: { value: "60000" } });
    expect(player.seekTo).not.toHaveBeenCalled();
    await fireEvent.change(range, { target: { value: "60000" } });
    expect(player.seekTo).toHaveBeenCalledWith(60000);
  });

  it("wires the controls to the engine", async () => {
    render(PlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Back 15 seconds" }));
    expect(player.skip).toHaveBeenCalledWith(-15000);
    await fireEvent.click(screen.getByRole("button", { name: "Forward 30 seconds" }));
    expect(player.skip).toHaveBeenCalledWith(30000);
    await fireEvent.click(screen.getByRole("button", { name: /Playback speed/ }));
    expect(player.cycleSpeed).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: /Sleep timer off/ }));
    expect(player.cycleSleep).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Add bookmark" }));
    expect(player.addBookmark).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(player.toggle).toHaveBeenCalled();
  });

  it("closes with the minimise button and Escape", async () => {
    render(PlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Minimise player" }));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(player.closeFull).toHaveBeenCalledTimes(2);
  });

  it("opens the chapters sheet and seeks then plays", async () => {
    render(PlayerOverlay);
    const [btn] = screen.getAllByRole("button", { name: "Chapters" });
    await fireEvent.click(btn as HTMLElement);
    await fireEvent.click(screen.getByRole("button", { name: /Chapter 33/ }));
    expect(player.seekTo).toHaveBeenCalledWith(0);
    await vi.waitFor(() => expect(player.play).toHaveBeenCalled());
  });

  it("shows the error alert with Retry", async () => {
    player.error = "Can't play. Check your connection.";
    render(PlayerOverlay);
    expect(screen.getByRole("alert")).toHaveTextContent("Can't play");
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(player.play).toHaveBeenCalled();
  });
});
