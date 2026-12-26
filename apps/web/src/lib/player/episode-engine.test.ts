/**
 * Episode mode of the book engine (4b.5): progress with targetType, per-show speed, the source choice
 * with its one-time proxy fallback, Media Session set-up, and mixed listening with books and music.
 */
import type {
  EpisodeStreamResponse,
  PlayPut,
  StreamResponse,
  TrackSummary,
} from "@soundbucket/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { downloads } from "../offline/downloads.svelte";
import { episodeDownloads } from "../offline/episode-downloads.svelte";
import { getBookSpeed, resetDbForTests } from "../offline/idb";
import { episodeFile, getFile } from "../offline/opfs";
import { getQueuedProgress, queueProgress, snapshotQueue } from "../offline/progress-queue";
import { progressStore } from "../progress.svelte";
import { detail } from "../testing/fixtures";
import { memoryStore } from "../testing/memory-store";
import { track } from "../testing/music-fixtures";
import { episodeDetail } from "../testing/podcast-fixtures";
import { player } from "./engine.svelte";
import { playerMode } from "./mode.svelte";
import { type MusicEngineDeps, MusicPlayer } from "./music-engine.svelte";

// Queued progress belongs to the signed-in account.
beforeEach(() => {
  session.offlineUser = { id: "u1", username: "u1", displayName: null };
});

// Offline copies are off by default (null = not on disk); tests that want one set a File.
vi.mock("../offline/opfs", async (orig) => ({
  ...(await orig<typeof import("../offline/opfs")>()),
  episodeFile: vi.fn(async () => null),
  getFile: vi.fn(async () => null),
}));

const handlers: Record<string, unknown> = {};
let events: string[];
let now: number;
let plays: PlayPut[];
let atSuspend: Awaited<ReturnType<typeof getQueuedProgress>>;
let meta: { init: Record<string, unknown> } | null;

const bookStream = {
  expiresAt: Date.now() + 3_600_000,
  files: [{ fileId: "f0", url: "https://s3.example/f0" }],
} as unknown as StreamResponse;
const epStream = (over: Partial<EpisodeStreamResponse> = {}): EpisodeStreamResponse => ({
  expiresAt: Date.now() + 3_600_000,
  source: "direct",
  url: "https://pub.example/e1.mp3",
  mime: "audio/mpeg",
  durationMs: 2_760_000,
  mediaKind: "audio",
  fallbackUrl: "/api/episodes/e1/fetch",
  watch: null,
  ...over,
});

function el() {
  const e = player.element();
  Object.defineProperty(e, "src", {
    configurable: true,
    get: () => e.getAttribute("data-src") ?? "",
    set: (v: string) => {
      events.push(`src:${v}`);
      e.setAttribute("data-src", v);
    },
  });
  return e;
}

function musicPlayer(): MusicPlayer {
  const e = el();
  const deps: MusicEngineDeps = {
    element: () => e,
    suspendBook: async () => {
      await player.suspendForMusic();
      events.push("suspended");
      atSuspend = await getQueuedProgress("u1", "e1");
    },
    streams: async (ids) => ({
      expiresAt: now + 3_600_000,
      tracks: ids.map((id) => ({
        trackId: id,
        url: `https://s3.example/${id}`,
        mime: "audio/mpeg",
        durationMs: 200_000,
      })),
      unavailable: [],
    }),
    offlineFile: async () => null,
    isDownloaded: () => false,
    isOffline: () => false,
    recordPlay: (p) => void plays.push(p),
    now: () => now,
    newId: () => `p${plays.length + 1}`,
    sleep: async () => {},
    random: () => 0.5,
    notify: () => {},
    coverFull: () => null,
    store: memoryStore(),
    userId: () => "u1",
    report: () => {},
  };
  return new MusicPlayer(deps);
}
const tracks: TrackSummary[] = [1, 2].map((n) => track({ id: `t${n}`, title: `Song ${n}` }));
const ctx = { type: "album" as const, id: "alb1", name: "Album One", tracks };

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  localStorage.clear();
  progressStore.clear();
  events = [];
  plays = [];
  now = 1_000_000;
  meta = null;
  playerMode.current = "book";
  playerMode.releaseMusic = null;
  for (const k of Object.keys(handlers)) delete handlers[k];
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      get metadata() {
        return meta;
      },
      set metadata(v: { init: Record<string, unknown> } | null) {
        meta = v;
      },
      playbackState: "none",
      setActionHandler: (a: string, fn: unknown) => {
        handlers[a] = fn;
      },
      setPositionState: () => {},
    },
  });
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(public init: Record<string, unknown>) {}
    },
  );
  vi.spyOn(api, "stream").mockResolvedValue(bookStream);
  vi.spyOn(api, "episodeStream").mockResolvedValue(epStream());
  vi.spyOn(api, "sync").mockResolvedValue({ progress: [], bookmarks: [], plays: [] });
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
  vi.unstubAllGlobals();
});

describe("loading an episode", () => {
  it("plays the stream url straight from the source, without crossOrigin, and shows the target", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 5000 });
    const a = player.element();
    expect(a.src).toBe("https://pub.example/e1.mp3");
    expect(a.crossOrigin).toBeNull();
    expect(player.target?.targetType).toBe("episode");
    expect(player.item).toBeNull(); // book-only view stays null
    expect(player.episode?.id).toBe("e1");
    expect(player.positionMs).toBe(5000);
    expect(player.chapters).toEqual([]);
  });

  it("resumes from the freshest of server, local store and queue; a finished episode restarts at 0", async () => {
    const withProgress = (positionMs: number, isFinished = false, updatedAt = 10) =>
      episodeDetail({
        id: "e1",
        progress: { positionMs, durationMs: 2_760_000, isFinished, updatedAt },
      });
    const ep = (id: string, positionMs: number, isFinished = false, updatedAt = 10) =>
      episodeDetail({
        id,
        progress: { positionMs, durationMs: 2_760_000, isFinished, updatedAt },
      });
    void withProgress;
    await player.loadEpisode(ep("r1", 60_000));
    expect(player.positionMs).toBe(60_000); // server only
    // a newer local write wins over the server
    progressStore.apply("r2", {
      positionMs: 90_000,
      durationMs: 2_760_000,
      isFinished: false,
      clientUpdatedAt: 50,
    });
    await player.loadEpisode(ep("r2", 60_000));
    expect(player.positionMs).toBe(90_000);
    // a newer queued write wins over both
    await queueProgress({
      userId: "u1",
      itemId: "r3",
      targetType: "episode",
      body: {
        positionMs: 120_000,
        durationMs: 2_760_000,
        isFinished: false,
        clientUpdatedAt: 500,
        deviceId: "d",
      },
    });
    progressStore.apply("r3", {
      positionMs: 90_000,
      durationMs: 2_760_000,
      isFinished: false,
      clientUpdatedAt: 50,
    });
    await player.loadEpisode(ep("r3", 60_000));
    expect(player.positionMs).toBe(120_000);
    // a finished episode restarts from 0
    await player.loadEpisode(ep("r4", 2_760_000, true, 99));
    expect(player.positionMs).toBe(0);
  });

  it("writes progress as an episode through the queue and sync", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 10_000, autoplay: true });
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "e1")).toBeDefined());
    const q = await getQueuedProgress("u1", "e1");
    expect(q?.targetType).toBe("episode");
    expect(q?.body).toMatchObject({
      positionMs: 10_000,
      durationMs: 2_760_000,
      isFinished: false,
      streamed: true,
    });
    const snap = await snapshotQueue("u1");
    expect(snap.progress.map((p) => p.itemId)).toEqual(["e1"]);
  });

  it("flags an episode played from a downloaded copy as not streamed", async () => {
    vi.spyOn(episodeDownloads, "isDownloaded").mockReturnValue(true);
    vi.mocked(episodeFile).mockResolvedValueOnce(new File(["x"], "e1.mp3"));
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:ep", revokeObjectURL: () => {} }),
    );
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 10_000, autoplay: true });
    expect(player.offlineSource).toBe(true);
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "e1")).toBeDefined());
    expect((await getQueuedProgress("u1", "e1"))?.body.streamed).toBe(false);
    expect((await snapshotQueue("u1")).progress[0]).toMatchObject({ body: { streamed: false } });
  });

  it("flags a book played from a downloaded copy as not streamed", async () => {
    vi.spyOn(downloads, "isDownloaded").mockReturnValue(true);
    vi.mocked(getFile).mockResolvedValueOnce(new File(["x"], "f0"));
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:book", revokeObjectURL: () => {} }),
    );
    await player.load(detail({ id: "b2", fileSizes: [3000] }), { startMs: 1000, autoplay: true });
    expect(player.offlineSource).toBe(true);
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "b2")).toBeDefined());
    expect((await getQueuedProgress("u1", "b2"))?.body.streamed).toBe(false);
  });

  it("flags a streamed book as streamed", async () => {
    await player.load(detail({ id: "b3", fileSizes: [3000] }), { startMs: 1000, autoplay: true });
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "b3")).toBeDefined());
    expect((await getQueuedProgress("u1", "b3"))?.body.streamed).toBe(true);
  });

  it("books still queue without a targetType field", async () => {
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 1000, autoplay: true });
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "b1")).toBeDefined());
    expect(await getQueuedProgress("u1", "b1")).not.toHaveProperty("targetType");
  });

  it("adopts the real duration the element reports when the feed had none", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1", durationMs: null }));
    expect(player.durationMs).toBe(0);
    const a = player.element();
    Object.defineProperty(a, "duration", { configurable: true, value: 1800 });
    a.dispatchEvent(new Event("loadedmetadata"));
    expect(player.durationMs).toBe(1_800_000);
  });
});

describe("per-show speed", () => {
  it("is stored under show:<podcastId> and isolated from books and other shows", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1", podcastId: "p1" }));
    player.setSpeed(1.5);
    await vi.waitFor(async () => expect(await getBookSpeed("show:p1")).toBe(1.5));
    expect(await getBookSpeed("e1")).toBeUndefined();
    expect(await getBookSpeed("p1")).toBeUndefined();

    // a book keeps its own speed, and does not touch the show's
    await player.load(detail({ id: "b1", fileSizes: [3000] }));
    expect(player.speed).toBe(1.5); // device default = last picked
    player.setSpeed(2);
    await vi.waitFor(async () => expect(await getBookSpeed("b1")).toBe(2));
    expect(await getBookSpeed("show:p1")).toBe(1.5);

    // back to the show: its own speed wins over the device default
    await player.loadEpisode(episodeDetail({ id: "e1", podcastId: "p1" }));
    expect(player.speed).toBe(1.5);
    expect(player.element().playbackRate).toBe(1.5);
    // another show falls back to the device default
    await player.loadEpisode(episodeDetail({ id: "e9", podcastId: "p2" }));
    expect(player.speed).toBe(2);
  });
});

describe("source choice and the one-time proxy fallback", () => {
  it("retries once through the proxy at the same position on an error event", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 42_000 });
    const a = player.element();
    expect(a.src).toBe("https://pub.example/e1.mp3");
    a.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(a.src).toBe("/api/episodes/e1/fetch"));
    // the position is carried to the new source
    Object.defineProperty(a, "currentTime", { configurable: true, writable: true, value: 0 });
    a.dispatchEvent(new Event("loadedmetadata"));
    expect(a.currentTime).toBe(42);
    expect(player.error).toBeNull();
  });

  it("falls back at most once: a second failure goes through the normal retries, not the proxy again", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 1000 });
    const a = player.element();
    a.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(a.src).toBe("/api/episodes/e1/fetch"));
    const srcSets = events.filter((e) => e.startsWith("src:")).length;
    const before = vi.mocked(api.episodeStream).mock.calls.length;
    a.dispatchEvent(new Event("error"));
    // the first normal retry waits 1 s, then refreshes the stream (no second proxy fallback)
    await vi.waitFor(
      () => expect(vi.mocked(api.episodeStream).mock.calls.length).toBe(before + 1),
      {
        timeout: 3000,
      },
    );
    // still on the proxy: the retry re-opens the same source rather than "falling back" again
    expect(a.src).toBe("/api/episodes/e1/fetch");
    expect(events.filter((e) => e === "src:https://pub.example/e1.mp3")).toHaveLength(1);
    expect(srcSets).toBeGreaterThan(0);
  });

  it("the metadata timeout is 12 s by default", () => {
    expect(player.metadataTimeoutMs).toBe(12_000);
  });

  it("falls back when no loadedmetadata arrives in time", async () => {
    player.metadataTimeoutMs = 40;
    try {
      await player.loadEpisode(episodeDetail({ id: "e1" }));
      const a = player.element();
      expect(a.src).toBe("https://pub.example/e1.mp3");
      await vi.waitFor(() => expect(a.src).toBe("/api/episodes/e1/fetch"));
    } finally {
      player.metadataTimeoutMs = 12_000;
    }
  });

  it("does not fall back when metadata arrives in time", async () => {
    player.metadataTimeoutMs = 60;
    try {
      await player.loadEpisode(episodeDetail({ id: "e1" }));
      const a = player.element();
      a.dispatchEvent(new Event("loadedmetadata"));
      await new Promise((r) => setTimeout(r, 150));
      expect(a.src).toBe("https://pub.example/e1.mp3");
    } finally {
      player.metadataTimeoutMs = 12_000;
    }
  });

  it("a proxy source never falls back again", async () => {
    player.metadataTimeoutMs = 40;
    try {
      vi.mocked(api.episodeStream).mockResolvedValue(
        epStream({ source: "proxy", url: "/api/episodes/e1/fetch" }),
      );
      await player.loadEpisode(episodeDetail({ id: "e1" }));
      const a = player.element();
      await new Promise((r) => setTimeout(r, 150));
      expect(a.src).toBe("/api/episodes/e1/fetch");
      expect(events.filter((e) => e.startsWith("src:"))).toHaveLength(1);
    } finally {
      player.metadataTimeoutMs = 12_000;
    }
  });

  it("a presigned preserved copy is used as given", async () => {
    vi.mocked(api.episodeStream).mockResolvedValue(
      epStream({ source: "presigned", url: "https://s3.example/signed" }),
    );
    await player.loadEpisode(episodeDetail({ id: "e1" }));
    expect(player.element().src).toBe("https://s3.example/signed");
  });
});

describe("Media Session for an episode", () => {
  it("sets metadata from the show and clears previous/next; a book restores them", async () => {
    await player.load(detail({ id: "b1", fileSizes: [3000] }));
    expect(handlers.previoustrack).toBeTypeOf("function");
    expect(handlers.nexttrack).toBeTypeOf("function");

    await player.loadEpisode(
      episodeDetail({ id: "e1", title: "Night trains", podcastTitle: "Field Notes" }),
      {
        showCoverHash: "cv",
      },
    );
    expect(meta?.init).toMatchObject({
      title: "Night trains",
      artist: "Field Notes",
      album: "Field Notes",
    });
    const artwork = (meta?.init.artwork ?? []) as { src: string }[];
    expect(artwork[0]?.src).toContain("/api/items/p1/cover?size=full");
    expect(handlers.play).toBeTypeOf("function");
    expect(handlers.pause).toBeTypeOf("function");
    expect(handlers.seekbackward).toBeTypeOf("function");
    expect(handlers.seekforward).toBeTypeOf("function");
    expect(handlers.seekto).toBeTypeOf("function");
    expect(handlers.previoustrack).toBeNull();
    expect(handlers.nexttrack).toBeNull();

    await player.load(detail({ id: "b1", fileSizes: [3000] }));
    expect(handlers.previoustrack).toBeTypeOf("function");
    expect(handlers.nexttrack).toBeTypeOf("function");
  });
});

describe("mixed listening with episodes", () => {
  it("book to episode: the book's progress is queued before the episode src is set", async () => {
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 20_000, autoplay: true });
    events.length = 0;
    const a = player.element();
    const orig = vi.spyOn(HTMLMediaElement.prototype, "pause");
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 1000 });
    const q = await getQueuedProgress("u1", "b1");
    expect(q?.body.positionMs).toBe(20_000);
    expect(q).not.toHaveProperty("targetType");
    expect(a.src).toBe("https://pub.example/e1.mp3");
    expect(orig).toHaveBeenCalled();
    expect(player.target?.id).toBe("e1");
  });

  it("episode to book: the episode's entry carries targetType 'episode' before the book src", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 30_000, autoplay: true });
    let atBookSrc: Awaited<ReturnType<typeof getQueuedProgress>>;
    const a = player.element();
    const set = Object.getOwnPropertyDescriptor(a, "src")?.set as (v: string) => void;
    Object.defineProperty(a, "src", {
      configurable: true,
      get: () => a.getAttribute("data-src") ?? "",
      set: (v: string) => {
        if (v.startsWith("https://s3.example/f0")) {
          void getQueuedProgress("u1", "e1").then((q) => (atBookSrc = q));
        }
        set(v);
      },
    });
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 0 });
    await vi.waitFor(() => expect(atBookSrc).toBeDefined());
    expect(atBookSrc?.targetType).toBe("episode");
    expect(atBookSrc?.body.positionMs).toBe(30_000);
  });

  it("episode to music: progress is written with targetType, the timer and handlers are reset, nothing queued for music", async () => {
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 10_000, autoplay: true });
    player.setSpeed(1.5);
    player.cycleSleep();
    expect(player.sleep.mode).not.toBe("off");
    const mp = musicPlayer();
    await mp.playContext(ctx);

    expect(events.indexOf("suspended")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("suspended")).toBeLessThan(
      events.findIndex((e) => e.startsWith("src:https://s3.example/t1")),
    );
    expect(atSuspend?.targetType).toBe("episode");
    expect(atSuspend?.body.positionMs).toBe(10_000);
    expect(player.sleep.mode).toBe("off");
    expect(player.target).toBeNull();
    expect(playerMode.current).toBe("music");
    expect(player.element().playbackRate).toBe(1);
    expect(handlers.seekbackward).toBeNull();
    expect(handlers.nexttrack).toBeTypeOf("function");
    expect((await snapshotQueue("u1")).progress.every((p) => p.itemId === "e1")).toBe(true);
  });

  it("music to episode: music lets go first, then the episode takes the element", async () => {
    const mp = musicPlayer();
    await mp.playContext(ctx);
    expect(playerMode.current).toBe("music");
    const release = vi.fn(playerMode.releaseMusic ?? (() => {}));
    playerMode.releaseMusic = release;
    await player.loadEpisode(episodeDetail({ id: "e1" }), { startMs: 2000 });
    expect(release).toHaveBeenCalled();
    expect(playerMode.current).toBe("book");
    expect(player.element().src).toBe("https://pub.example/e1.mp3");
    expect(handlers.previoustrack).toBeNull();
    expect(handlers.seekforward).toBeTypeOf("function");
  });
});

describe("an idle player never pushes back an old position", () => {
  const setVisibility = (v: "hidden" | "visible") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: v });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const seekable = () => {
    const a = player.element();
    Object.defineProperty(a, "currentTime", { configurable: true, writable: true, value: 0 });
    return a;
  };
  afterEach(() =>
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" }),
  );

  it("a book loaded on one device and left paused saves nothing on tab hide or page close", async () => {
    // Desktop opened the book at 0:30 and the listener carried on on the phone. Hiding the desktop
    // tab used to save 0:30 with a fresh time, and that write beat the phone's progress.
    const a = seekable();
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 30_000 });
    a.dispatchEvent(new Event("loadedmetadata"));
    a.dispatchEvent(new Event("seeked"));
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(await getQueuedProgress("u1", "b1")).toBeUndefined();
    expect(progressStore.get("b1")).toBeUndefined();
  });

  it("a seek while paused, and play then pause, still save", async () => {
    seekable();
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 30_000 });
    await player.seekTo(45_000);
    await vi.waitFor(async () =>
      expect((await getQueuedProgress("u1", "b1"))?.body.positionMs).toBe(45_000),
    );
    await player.load(detail({ id: "b2", fileSizes: [3000] }), { startMs: 5_000 });
    await player.play();
    player.pause();
    await vi.waitFor(async () => expect(await getQueuedProgress("u1", "b2")).toBeDefined());
  });

  it("the element's reset to 0 before the resume seek lands is not taken as the position", async () => {
    const a = seekable();
    await player.load(detail({ id: "b1", fileSizes: [3000] }), { startMs: 30_000 });
    a.dispatchEvent(new Event("timeupdate"));
    expect(player.positionMs).toBe(30_000);
    a.dispatchEvent(new Event("loadedmetadata"));
    expect(a.currentTime).toBe(30);
    a.dispatchEvent(new Event("timeupdate"));
    expect(player.positionMs).toBe(30_000);
  });
});
