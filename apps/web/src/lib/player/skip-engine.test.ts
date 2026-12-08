/**
 * Skip segments in the engine (YOUTUBE-ADSKIP-SPEC 7.1 and 7.2): the fetch, auto skip with its Undo
 * toast, the button, seeks into a segment, and flags.
 */
import type { EpisodeSegment, EpisodeSegmentsResponse } from "@soundbucket/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api/client";
import { episodeDownloads } from "../offline/episode-downloads.svelte";
import { resetDbForTests } from "../offline/idb";
import { episodeFile } from "../offline/opfs";
import { progressStore } from "../progress.svelte";
import { episodeDetail } from "../testing/podcast-fixtures";
import { toast } from "../ui/toast.svelte";
import { player } from "./engine.svelte";
import { playerMode } from "./mode.svelte";

vi.mock("../offline/opfs", async (orig) => ({
  ...(await orig<typeof import("../offline/opfs")>()),
  episodeFile: vi.fn(async () => null),
  getFile: vi.fn(async () => null),
}));

const seg = (over: Partial<EpisodeSegment> = {}): EpisodeSegment => ({
  id: "s1",
  startMs: 100_000,
  endMs: 130_000,
  category: "sponsor",
  source: "sponsorblock",
  confidence: 0.9,
  action: "auto",
  ...over,
});
const resp = (
  segments: EpisodeSegment[],
  over: Partial<EpisodeSegmentsResponse> = {},
): EpisodeSegmentsResponse => ({ fileId: "f1", durationMs: 2_760_000, segments, ...over });

let segmentsCall: ReturnType<typeof vi.spyOn>;
let clock = 0;

/** The shared element with a settable clock, playing and not seeking. */
function el() {
  const e = player.element();
  Object.defineProperty(e, "src", {
    configurable: true,
    get: () => e.getAttribute("data-src") ?? "",
    set: (v: string) => e.setAttribute("data-src", v),
  });
  Object.defineProperty(e, "currentTime", {
    configurable: true,
    get: () => clock,
    set: (v: number) => {
      clock = v;
    },
  });
  Object.defineProperty(e, "paused", { configurable: true, get: () => false });
  return e;
}
const tick = (sec: number) => {
  clock = sec;
  player.element().dispatchEvent(new Event("timeupdate"));
};

async function load(segments: EpisodeSegment[], over: Partial<EpisodeSegmentsResponse> = {}) {
  segmentsCall.mockResolvedValue(resp(segments, over));
  await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0, autoplay: true });
  player.element().dispatchEvent(new Event("loadedmetadata")); // applies the pending seek
  await vi.waitFor(() =>
    expect(player.segments.length).toBe(over.fileId === null ? 0 : segments.length),
  );
}

beforeEach(async () => {
  await resetDbForTests();
  localStorage.clear();
  progressStore.clear();
  toast.items = [];
  clock = 0;
  playerMode.current = "book";
  playerMode.releaseMusic = null;
  vi.spyOn(api, "episodeStream").mockResolvedValue({
    expiresAt: Date.now() + 3_600_000,
    source: "direct",
    url: "https://pub.example/e1.mp3",
    mime: "audio/mpeg",
    durationMs: 2_760_000,
    mediaKind: "audio",
    fallbackUrl: "/api/episodes/e1/fetch",
    watch: null,
  });
  vi.spyOn(api, "sync").mockResolvedValue({ progress: [], bookmarks: [], plays: [] });
  segmentsCall = vi.spyOn(api, "episodeSegments");
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    this.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  el();
});

afterEach(() => {
  player.unload();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("fetching segments", () => {
  it("fetches when an episode starts and exposes them", async () => {
    await load([seg()]);
    expect(segmentsCall).toHaveBeenCalledWith("e1", expect.objectContaining({ etag: null }));
    expect(player.segments.map((s) => s.id)).toEqual(["s1"]);
  });

  it("re-fetches with the ETag when the stream is refreshed, and when playback resumes after a while", async () => {
    segmentsCall.mockImplementation(
      async (_id: string, opts?: { onEtag?: (t: string) => void }) => {
        opts?.onEtag?.('"v1"');
        return resp([seg()]);
      },
    );
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0 });
    await vi.waitFor(() => expect(player.segments.length).toBe(1));
    segmentsCall.mockClear();
    segmentsCall.mockResolvedValue(null); // 304: nothing changed
    await player.refreshSegments();
    expect(segmentsCall).toHaveBeenCalledWith("e1", expect.objectContaining({ etag: '"v1"' }));
    expect(player.segments.length).toBe(1);
    // a new file id replaces the list
    segmentsCall.mockResolvedValue(resp([seg({ id: "n1" })], { fileId: "f2" }));
    await player.refreshSegments(true);
    expect(player.segments.map((s) => s.id)).toEqual(["n1"]);
    // and the file going away empties it
    segmentsCall.mockResolvedValue(resp([], { fileId: null }));
    await player.refreshSegments(true);
    expect(player.segments).toEqual([]);
  });

  it("applies nothing for an episode with no preserved file", async () => {
    await load([seg()], { fileId: null });
    tick(99.8);
    expect(clock).toBe(99.8);
  });

  it("keeps playing when the fetch fails", async () => {
    segmentsCall.mockRejectedValue(new ApiError({ kind: "network" }));
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0, autoplay: true });
    tick(5);
    expect(player.segments).toEqual([]);
    expect(player.error).toBeNull();
  });

  it("applies no range to a downloaded copy", async () => {
    vi.spyOn(episodeDownloads, "isDownloaded").mockReturnValue(true);
    vi.mocked(episodeFile).mockResolvedValueOnce(new File(["x"], "e1.mp3"));
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:ep", revokeObjectURL: () => {} }),
    );
    segmentsCall.mockResolvedValue(resp([seg()]));
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0, autoplay: true });
    expect(player.offlineSource).toBe(true);
    expect(player.segments).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("clears segments when another episode loads", async () => {
    await load([seg()]);
    segmentsCall.mockResolvedValue(resp([]));
    await player.loadEpisode(episodeDetail({ id: "e2" }), { startMs: 0 });
    await vi.waitFor(() => expect(player.segments).toEqual([]));
  });
});

describe("auto skip", () => {
  it("seeks to the end of the segment and offers an Undo toast for 5 s", async () => {
    await load([seg()]);
    tick(99.8);
    expect(clock).toBe(130);
    const t = toast.items.at(-1);
    expect(t?.text).toBe("Skipped sponsor.");
    expect(t?.action?.label).toBe("Undo");
  });

  it("Undo seeks back to the start and the segment is not skipped again", async () => {
    await load([seg()]);
    tick(99.8);
    toast.items.at(-1)?.action?.run();
    expect(clock).toBe(100);
    await new Promise((r) => setTimeout(r, 900)); // past the skip debounce
    tick(100.5);
    tick(110);
    expect(clock).toBe(110);
  });

  it("does not skip a segment the listener scrubbed into", async () => {
    await load([seg()]);
    clock = 110;
    player.element().dispatchEvent(new Event("seeked"));
    tick(110.2);
    expect(clock).toBe(110.2);
    expect(player.activeSegment?.id).toBe("s1"); // the button still shows
  });

  it("seeks to the end of the file for a segment that runs to the end", async () => {
    await load([seg({ startMs: 2_700_000, endMs: 2_759_500 })]);
    tick(2699.8);
    expect(clock).toBe(2760);
  });

  it("does not skip while paused", async () => {
    await load([seg()]);
    Object.defineProperty(player.element(), "paused", { configurable: true, get: () => true });
    tick(110);
    expect(clock).toBe(110);
  });
});

describe("button mode", () => {
  it("shows the segment while inside and skips to its end", async () => {
    await load([seg({ action: "button", category: "intro" })]);
    tick(50);
    expect(player.activeSegment).toBeNull();
    tick(105);
    expect(clock).toBe(105); // never auto
    expect(player.activeSegment?.category).toBe("intro");
    player.skipSegment(player.activeSegment as EpisodeSegment);
    expect(clock).toBe(130);
    tick(130.1);
    expect(player.activeSegment).toBeNull();
  });
});

describe("flags", () => {
  it("turning a segment off hides it at once and Undo restores it", async () => {
    await load([seg()]);
    const flag = vi.spyOn(api, "flagSegment").mockResolvedValue({
      segmentId: "s1",
      kind: "off",
      suppressed: false,
    });
    const unflag = vi.spyOn(api, "unflagSegment").mockResolvedValue({});
    await player.turnOffSegment(player.segments[0] as EpisodeSegment);
    expect(flag).toHaveBeenCalledWith("s1", { kind: "off" });
    expect(player.segments).toEqual([]);
    segmentsCall.mockResolvedValue(resp([seg()]));
    toast.items.at(-1)?.action?.run();
    await vi.waitFor(() => expect(player.segments.length).toBe(1));
    expect(unflag).toHaveBeenCalledWith("s1");
  });

  it("a report sends the reason and also hides the segment", async () => {
    await load([seg()]);
    const flag = vi.spyOn(api, "flagSegment").mockResolvedValue({
      segmentId: "s1",
      kind: "report",
      suppressed: false,
    });
    await player.reportSegment(player.segments[0] as EpisodeSegment, "not_an_ad");
    expect(flag).toHaveBeenCalledWith("s1", { kind: "report", reason: "not_an_ad" });
    expect(player.segments).toEqual([]);
  });

  it("keeps the segment when the flag fails", async () => {
    await load([seg()]);
    vi.spyOn(api, "flagSegment").mockRejectedValue(new ApiError({ kind: "network" }));
    await player.turnOffSegment(player.segments[0] as EpisodeSegment);
    expect(player.segments.length).toBe(1);
    expect(toast.items.at(-1)?.text).toBe("You're offline");
  });
});

describe("stream file id", () => {
  const streamWith = (fileId: string | null) =>
    vi.spyOn(api, "episodeStream").mockResolvedValue({
      expiresAt: Date.now() + 3_600_000,
      source: "preserved",
      url: "https://s3.example/e1.mp3",
      mime: "audio/mpeg",
      durationMs: 2_760_000,
      mediaKind: "audio",
      fallbackUrl: "/api/episodes/e1/fetch",
      fileId,
      watch: null,
    } as never);

  it("applies segments when the stream plays the same file", async () => {
    streamWith("f1");
    await load([seg()], { fileId: "f1" });
    expect(player.segments.map((s) => s.id)).toEqual(["s1"]);
  });

  it("drops segments when the stream plays another file", async () => {
    streamWith("f2");
    segmentsCall.mockResolvedValue(resp([seg()], { fileId: "f1" }));
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0, autoplay: true });
    await vi.waitFor(() => expect(segmentsCall).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(player.segments).toEqual([]);
  });

  it("trusts the segments response when the stream has no file id", async () => {
    streamWith(null);
    await load([seg()], { fileId: "f1" });
    expect(player.segments.length).toBe(1);
  });
});

describe("a YouTube episode that is not ready", () => {
  it.each([
    ["downloading", /Downloading/],
    ["not_downloaded", /Not downloaded yet/],
    ["failed", /Download failed/],
  ])("says %s instead of a generic error", async (state, text) => {
    const err = new ApiError({ kind: "http", status: 409, code: "youtube_not_ready" });
    err.state = state;
    vi.spyOn(api, "episodeStream").mockRejectedValue(err);
    segmentsCall.mockResolvedValue(resp([]));
    player.element().removeAttribute("data-src"); // no source was ever set
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 0, autoplay: true });
    await vi.waitFor(() => expect(String(player.error)).toMatch(text));
  });
});
