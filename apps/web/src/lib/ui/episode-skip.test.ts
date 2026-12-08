import type { EpisodeSegment } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { player } = vi.hoisted(() => ({
  player: {
    target: {
      targetType: "episode",
      id: "e1",
      title: "The lighthouse keepers",
      subtitle: "Field Notes",
      showId: "p1",
      showTitle: "Field Notes",
      episode: { coverHash: null, canDownload: false },
      mediaKind: "audio",
    } as unknown,
    playing: true,
    loading: false,
    error: null as string | null,
    positionMs: 0,
    durationMs: 1_000_000,
    speed: 1,
    sleep: { mode: "off", remainingMs: 0, untilBookMs: null },
    percent: 0,
    leftMs: 1_000_000,
    watching: false,
    segments: [] as EpisodeSegment[],
    activeSegment: null as EpisodeSegment | null,
    play: vi.fn(),
    toggle: vi.fn(),
    skip: vi.fn(),
    seekTo: vi.fn(),
    cycleSpeed: vi.fn(),
    cycleSleep: vi.fn(),
    closeFull: vi.fn(),
    startWatch: vi.fn(),
    skipSegment: vi.fn(),
    turnOffSegment: vi.fn(async () => {}),
    reportSegment: vi.fn(async () => {}),
  },
}));
vi.mock("$lib/player/engine.svelte", () => ({ player }));

import EpisodePlayerOverlay from "./EpisodePlayerOverlay.svelte";

const seg = (over: Partial<EpisodeSegment> = {}): EpisodeSegment => ({
  id: "s1",
  startMs: 100_000,
  endMs: 130_000,
  category: "sponsor",
  source: "sponsorblock",
  confidence: 0.9,
  action: "button",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  player.segments = [];
  player.activeSegment = null;
});
afterEach(cleanup);

describe("episode player skipping", () => {
  it("shows nothing about skipping without segments", () => {
    render(EpisodePlayerOverlay);
    expect(screen.queryByRole("button", { name: /^Skip / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Skipped parts of this episode" })).toBeNull();
    expect(document.querySelector(".marks")).toBeNull();
  });

  it("marks each segment on the scrubber in its category colour and position", () => {
    player.segments = [seg(), seg({ id: "s2", category: "intro", startMs: 0, endMs: 50_000 })];
    render(EpisodePlayerOverlay);
    const marks = [...document.querySelectorAll<HTMLElement>(".mark")];
    expect(marks.map((m) => m.dataset.category)).toEqual(["sponsor", "intro"]);
    expect(marks[0]?.style.left).toBe("10%");
    expect(marks[0]?.style.width).toBe("3%");
    expect(marks[1]?.style.left).toBe("0%");
  });

  it("shows 'Skip sponsor' while inside a segment, and tapping seeks past it", async () => {
    const s = seg();
    player.segments = [s];
    player.activeSegment = s;
    render(EpisodePlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Skip sponsor" }));
    expect(player.skipSegment).toHaveBeenCalledWith(s);
  });

  it("labels the button by category", () => {
    for (const [category, label] of [
      ["selfpromo", "Skip promo"],
      ["intro", "Skip intro"],
      ["outro", "Skip outro"],
    ] as const) {
      const s = seg({ category });
      player.segments = [s];
      player.activeSegment = s;
      render(EpisodePlayerOverlay);
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
      cleanup();
    }
  });

  it("lets the listener report or turn off a segment", async () => {
    const s = seg();
    player.segments = [s];
    render(EpisodePlayerOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Skipped parts of this episode" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Not an ad" }));
    await waitFor(() => expect(player.reportSegment).toHaveBeenCalledWith(s, "not_an_ad"));
    await fireEvent.click(screen.getByRole("button", { name: "Wrong place" }));
    await waitFor(() => expect(player.reportSegment).toHaveBeenCalledWith(s, "wrong_place"));
    await fireEvent.click(screen.getByRole("button", { name: "Turn off this segment" }));
    await waitFor(() => expect(player.turnOffSegment).toHaveBeenCalledWith(s));
  });
});
