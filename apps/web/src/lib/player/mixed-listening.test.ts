/**
 * 3b.5 mixed listening, driven end to end: the real book engine and a music engine sharing one
 * (jsdom) element. A book mid-way, a track started, then a book again.
 */
import type { PlayPut, StreamResponse, TrackSummary } from "@soundbucket/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { session } from "../auth/session.svelte";
import { getBookSpeed, resetDbForTests } from "../offline/idb";
import { getQueuedProgress, snapshotQueue } from "../offline/progress-queue";
import { detail } from "../testing/fixtures";
import { memoryStore } from "../testing/memory-store";
import { track } from "../testing/music-fixtures";
import { player } from "./engine.svelte";
import { playerMode } from "./mode.svelte";
import { type MusicEngineDeps, MusicPlayer } from "./music-engine.svelte";

// Queued progress belongs to the signed-in account.
beforeEach(() => {
  session.offlineUser = { id: "u1", username: "u1", displayName: null };
});

type Handlers = Record<string, unknown>;
const handlers: Handlers = {};

const tracks: TrackSummary[] = [1, 2, 3].map((n) => track({ id: `t${n}`, title: `Song ${n}` }));
const ctx = { type: "album" as const, id: "alb1", name: "Album One", tracks };

let events: string[];
let now: number;
let plays: PlayPut[];
let atSuspend: Awaited<ReturnType<typeof getQueuedProgress>>;

function musicPlayer(): MusicPlayer {
  const el = player.element();
  Object.defineProperty(el, "src", {
    configurable: true,
    get: () => el.getAttribute("data-src") ?? "",
    set: (v: string) => {
      events.push(`src:${v}`);
      el.setAttribute("data-src", v);
    },
  });
  const deps: MusicEngineDeps = {
    element: () => el,
    suspendBook: async () => {
      await player.suspendForMusic();
      events.push("suspended");
      atSuspend = await getQueuedProgress("u1", "b1");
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
    recordPlay: (e) => void plays.push(e),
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

const book = (id: string) => detail({ id, fileSizes: [3000] });
const stream: StreamResponse = {
  expiresAt: Date.now() + 3_600_000,
  files: [{ fileId: "f0", url: "https://s3.example/f0" }],
} as unknown as StreamResponse;

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  localStorage.clear();
  events = [];
  plays = [];
  now = 1_000_000;
  playerMode.current = "book";
  playerMode.releaseMusic = null;
  for (const k of Object.keys(handlers)) delete handlers[k];
  Object.defineProperty(navigator, "mediaSession", {
    configurable: true,
    value: {
      metadata: null,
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
      constructor(public init: unknown) {}
    },
  );
  vi.spyOn(api, "stream").mockResolvedValue(stream);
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
});

afterEach(() => {
  player.unload();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("starting music while a book is loaded (rule 1)", () => {
  it("queues the book's progress before the track src is set, cancels the sleep timer, plays at 1.0 and never writes music progress", async () => {
    await player.load(book("b1"), { startMs: 10_000, autoplay: true });
    player.setSpeed(1.5);
    player.cycleSleep();
    expect(player.sleep.mode).not.toBe("off");
    expect(handlers.seekbackward).toBeTypeOf("function");
    const mp = musicPlayer();
    await mp.playContext(ctx);

    // order: the book was suspended (progress queued) before the first byte of the track was requested
    expect(events.indexOf("suspended")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("suspended")).toBeLessThan(
      events.findIndex((e) => e.startsWith("src:https://s3.example/t1")),
    );
    expect(atSuspend?.body.positionMs).toBe(10_000);
    expect(atSuspend?.body.isFinished).toBe(false);

    expect(player.sleep.mode).toBe("off");
    expect(player.item).toBeNull();
    expect(playerMode.current).toBe("music");
    const el = player.element();
    expect(el.playbackRate).toBe(1);
    expect(el.volume).toBe(1);
    // music handlers: no seek back/forward, previous/next present
    expect(handlers.seekbackward).toBeNull();
    expect(handlers.seekforward).toBeNull();
    expect(handlers.nexttrack).toBeTypeOf("function");

    // play a track fully: no progress entry for it, only the book's
    now += 60_000;
    await mp.next();
    const snap = await snapshotQueue("u1");
    expect(snap.progress.map((p) => p.itemId)).toEqual(["b1"]);
    expect(plays).toHaveLength(1);
    // music never changes the per-book or the device speed
    expect(await getBookSpeed("b1")).toBe(1.5);
    expect(localStorage.getItem("sb.speed")).toBe("1.5");
  });

  it("the book is not auto-resumed and the book's blob/handlers are gone", async () => {
    await player.load(book("b1"), { startMs: 5_000, autoplay: true });
    const mp = musicPlayer();
    await mp.playContext(ctx);
    expect(player.playing).toBe(false);
    expect(player.item).toBeNull();
    await mp.next();
    expect(player.item).toBeNull();
  });
});

describe("starting a book while music is loaded (rules 2, 3, 7)", () => {
  it("flushes the pending play, clears context, shuffle and repeat, and restores THAT book's speed", async () => {
    await player.load(book("b1"), { startMs: 10_000, autoplay: true });
    player.setSpeed(1.5);
    const mp = musicPlayer();
    await mp.playContext(ctx);
    mp.setShuffle(true);
    mp.cycleRepeat();
    now += 45_000; // heard long enough for a play
    expect(mp.context).not.toBeNull();

    await player.load(book("b1"), { autoplay: false });
    expect(plays).toHaveLength(1);
    expect(plays[0]).toMatchObject({ contextType: "album", contextId: "alb1" });
    expect(mp.context).toBeNull();
    // The stored repeat/shuffle preference comes back (it is not forced off).
    expect(mp.shuffle).toBe(true);
    expect(mp.repeat).toBe("all");
    expect(mp.current).toBeNull();
    expect(playerMode.current).toBe("book");
    expect(player.speed).toBe(1.5);
    expect(player.element().playbackRate).toBe(1.5);
    // seekback/seekforward handlers return for the book
    expect(handlers.seekbackward).toBeTypeOf("function");
    expect(handlers.seekforward).toBeTypeOf("function");
    // resume uses the queued progress written when music started (not 0)
    expect(player.positionMs).toBe(10_000);
  });

  it("re-applies the book's speed when a new file loads (browsers reset the rate on load)", async () => {
    await player.load(book("b1"), { startMs: 0 });
    player.setSpeed(1.5);
    // a page reload: the book loads again with its saved speed, then the browser's load algorithm
    // resets the element to 1x before loadedmetadata fires
    await player.load(book("b1"), { startMs: 0, autoplay: false });
    const el = player.element();
    el.playbackRate = 1;
    el.dispatchEvent(new Event("loadedmetadata"));
    expect(player.speed).toBe(1.5);
    expect(el.playbackRate).toBe(1.5);
  });

  it("each book keeps its own speed; a book with none uses the last speed picked for any book", async () => {
    await player.load(book("b1"), { startMs: 0 });
    player.setSpeed(1.5);
    await player.load(book("b2"), { startMs: 0 });
    // b2 has no saved speed: the device default is the last speed picked (1.5)
    expect(player.speed).toBe(1.5);
    player.setSpeed(2);
    expect(await getBookSpeed("b2")).toBe(2);
    expect(await getBookSpeed("b1")).toBe(1.5);
    await player.load(book("b1"), { startMs: 0 });
    expect(player.speed).toBe(1.5); // its own
    await player.load(book("b3"), { startMs: 0 });
    expect(player.speed).toBe(2); // device default = last picked
  });
});
