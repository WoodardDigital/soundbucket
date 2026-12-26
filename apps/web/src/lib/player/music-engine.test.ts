import type { PlayPut, TrackStreamsResponse, TrackSummary } from "@soundbucket/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests } from "../offline/idb";
import { snapshotQueue } from "../offline/progress-queue";
import { memoryStore } from "../testing/memory-store";
import { track } from "../testing/music-fixtures";
import { playerMode } from "./mode.svelte";
import {
  MUSIC_PREFS_KEY,
  type MusicEngineDeps,
  MusicPlayer,
  type MusicStore,
  musicSessionKey,
  SKIPS_BEFORE_STOP,
} from "./music-engine.svelte";
import type { MusicContext } from "./music-queue";

class FakeAudio extends EventTarget {
  private _src = "";
  srcLog: string[] = [];
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  paused = true;
  get src() {
    return this._src;
  }
  set src(v: string) {
    this._src = v;
    this.srcLog.push(v);
  }
  async play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  load() {}
  removeAttribute() {}
}

type Handlers = Record<string, ((d?: unknown) => void) | null>;
function stubMediaSession() {
  const handlers: Handlers = {};
  const ms = {
    metadata: null as unknown,
    playbackState: "none",
    setActionHandler: (a: string, fn: ((d?: unknown) => void) | null) => {
      handlers[a] = fn;
    },
    setPositionState: vi.fn(),
  };
  Object.defineProperty(navigator, "mediaSession", { value: ms, configurable: true });
  vi.stubGlobal(
    "MediaMetadata",
    class {
      constructor(public init: unknown) {}
    },
  );
  return { ms, handlers };
}

const tracks = (n: number): TrackSummary[] =>
  Array.from({ length: n }, (_, i) =>
    track({
      id: `t${i + 1}`,
      title: `Song ${i + 1}`,
      number: i + 1,
      artists: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
    }),
  );

const ctx = (n = 6): MusicContext<TrackSummary> => ({
  type: "album",
  id: "alb1",
  name: "Album One",
  tracks: tracks(n),
});

interface SetupOpts {
  store?: MusicStore;
  userId?: string | null;
}

function setup(opts: SetupOpts = {}) {
  const el = new FakeAudio();
  let now = 1_000_000;
  let ids = 0;
  const unavailable = new Set<string>();
  const downloaded = new Set<string>();
  const store = opts.store ?? memoryStore();
  let userId = opts.userId === undefined ? "u1" : opts.userId;
  const o = {
    offline: false,
    plays: [] as PlayPut[],
    notes: [] as string[],
    streamCalls: [] as string[][],
    offlineOpens: [] as string[],
    reports: [] as { message: string; context: Record<string, unknown> }[],
    suspended: 0,
  };
  const deps: MusicEngineDeps = {
    element: () => el as unknown as HTMLAudioElement,
    suspendBook: async () => {
      o.suspended++;
      playerMode.current = "music";
    },
    streams: async (req): Promise<TrackStreamsResponse> => {
      o.streamCalls.push(req);
      return {
        expiresAt: now + 3_600_000,
        tracks: req
          .filter((id) => !unavailable.has(id))
          .map((id) => ({
            trackId: id,
            url: `https://s3.example/${id}?sig=${o.streamCalls.length}`,
            mime: "audio/mpeg",
            durationMs: 200_000,
          })),
        unavailable: req.filter((id) => unavailable.has(id)),
      };
    },
    offlineFile: async (id) => {
      o.offlineOpens.push(id);
      return new File(["x"], id);
    },
    isDownloaded: (id) => downloaded.has(id),
    isOffline: () => o.offline,
    recordPlay: (e) => void o.plays.push(e),
    now: () => now,
    newId: () => `play-${++ids}`,
    sleep: async () => {},
    random: () => 0.5,
    notify: (t) => void o.notes.push(t),
    coverFull: (t) => (t.coverHash ? `/api/items/${t.albumId}/cover?size=full` : null),
    store,
    userId: () => userId,
    report: (message, context) => void o.reports.push({ message, context }),
  };
  const mp = new MusicPlayer(deps);
  return {
    mp,
    setUser: (u: string | null) => {
      userId = u;
    },
    el,
    o,
    store,
    unavailable,
    downloaded,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  playerMode.current = "book";
  playerMode.releaseMusic = null;
});
afterEach(() => vi.unstubAllGlobals());

describe("starting a context", () => {
  it("plays track 1 at position 0 from a presigned URL fetched for the current and next two", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    expect(s.o.streamCalls[0]).toEqual(["t1", "t2", "t3"]);
    expect(s.el.src).toContain("https://s3.example/t1");
    expect(s.mp.current?.id).toBe("t1");
    expect(s.mp.playing).toBe(true);
    expect(s.mp.positionMs).toBe(0);
    expect(s.el.playbackRate).toBe(1);
    expect(s.el.volume).toBe(1);
    expect(playerMode.current).toBe("music");
    expect(s.mp.upNext.map((u) => u.track.id)).toEqual(["t2", "t3", "t4"]);
  });

  it("Up next is the head of what remains, and the queue is not rebuilt twice on a track change", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    expect(s.mp.upNext).toEqual(s.mp.remaining.slice(0, 3));
    // the view is replaced whole (raw state), so the same track object comes back, not a proxy
    expect(s.mp.current).toBe(s.mp.context?.tracks[0]);
    const q = (s.mp as unknown as { queue: { remaining(): unknown[] } }).queue;
    const spy = vi.spyOn(q, "remaining");
    await s.mp.next();
    expect(s.mp.current?.id).toBe("t2");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(s.mp.upNext.map((u) => u.track.id)).toEqual(["t3", "t4", "t5"]);
  });

  it("starts at the tapped track, and a downloaded track plays from the OPFS copy (blob URL, revoked later)", async () => {
    const s = setup();
    const created: string[] = [];
    const revoked: string[] = [];
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: () => {
          const u = `blob:${created.length}`;
          created.push(u);
          return u;
        },
        revokeObjectURL: (u: string) => void revoked.push(u),
      }),
    );
    s.downloaded.add("t3");
    await s.mp.playContext(ctx(), "t3");
    expect(s.el.src).toBe("blob:0");
    expect(s.mp.offlineSource).toBe(true);
    expect(s.o.streamCalls.flat()).not.toContain("t3");
    await s.mp.next();
    expect(revoked).toContain("blob:0");
    expect(s.mp.offlineSource).toBe(false);
  });
});

describe("URL prefetch and refresh", () => {
  it("tops up when fewer than two upcoming URLs are valid and refreshes near expiry (injected clock)", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    expect(s.o.streamCalls).toHaveLength(1);
    await s.mp.next();
    expect(s.o.streamCalls[1]).toEqual(["t2", "t3", "t4"]);
    await s.mp.prefetch();
    expect(s.o.streamCalls).toHaveLength(2); // all valid: no request
    s.advance(3_600_000 - 4 * 60_000); // expiry within 5 minutes
    await s.mp.prefetch();
    expect(s.o.streamCalls).toHaveLength(3);
  });

  it("makes no request while offline", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    const n = s.o.streamCalls.length;
    s.o.offline = true;
    await s.mp.prefetch();
    expect(s.o.streamCalls).toHaveLength(n);
  });
});

describe("waiting for audio", () => {
  it("is busy while the audio has run dry mid-play, and not once sound flows or the listener pauses", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    expect(s.mp.busy).toBe(false);
    s.el.dispatchEvent(new Event("waiting"));
    expect(s.mp.buffering).toBe(true);
    expect(s.mp.busy).toBe(true);
    s.el.dispatchEvent(new Event("playing"));
    expect(s.mp.busy).toBe(false);
    s.el.dispatchEvent(new Event("waiting"));
    expect(s.mp.busy).toBe(true);
    s.el.dispatchEvent(new Event("pause"));
    expect(s.mp.busy).toBe(false);
  });
});

describe("track changes", () => {
  it("on ended the next track's src is set at once", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    s.el.dispatchEvent(new Event("ended"));
    await tick();
    expect(s.mp.current?.id).toBe("t2");
    expect(s.el.src).toContain("https://s3.example/t2");
  });

  it("repeat one replays on ended; Next still advances", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    s.mp.cycleRepeat();
    s.mp.cycleRepeat();
    expect(s.mp.repeat).toBe("one");
    s.el.dispatchEvent(new Event("ended"));
    await tick();
    expect(s.mp.current?.id).toBe("t1");
    await s.mp.next();
    expect(s.mp.current?.id).toBe("t2");
  });

  it("the last track ending with repeat off rests paused at 0 with the context kept", async () => {
    const s = setup();
    await s.mp.playContext(ctx(2), "t2");
    s.el.dispatchEvent(new Event("ended"));
    await tick();
    expect(s.mp.playing).toBe(false);
    expect(s.mp.positionMs).toBe(0);
    expect(s.mp.context?.id).toBe("alb1");
    expect(s.mp.stopped).toBe(true);
    expect(playerMode.current).toBe("music"); // a book is never started implicitly
  });

  it("previous restarts after 3 s and goes back before that", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t3");
    s.el.currentTime = 10;
    s.el.dispatchEvent(new Event("timeupdate"));
    await s.mp.previous();
    expect(s.mp.current?.id).toBe("t3");
    expect(s.el.currentTime).toBe(0);
    await s.mp.previous();
    expect(s.mp.current?.id).toBe("t2");
  });

  it("shuffle and repeat survive a new context; the shuffle toggle is shared with the start", async () => {
    const s = setup();
    s.mp.setShuffle(true);
    await s.mp.playContext(ctx(), "t2");
    expect(s.mp.shuffle).toBe(true);
    expect(s.mp.current?.id).toBe("t2");
  });
});

describe("failures", () => {
  it("retries the track 3 times with a fresh URL then skips it with the toast", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    const calls = s.o.streamCalls.length;
    for (let i = 0; i < 3; i++) {
      s.el.dispatchEvent(new Event("error"));
      await tick();
      expect(s.mp.current?.id).toBe("t1");
    }
    expect(s.o.streamCalls.length).toBeGreaterThan(calls);
    s.el.dispatchEvent(new Event("error"));
    await tick();
    expect(s.o.notes).toEqual(["Couldn't play Song 1, skipped"]);
    expect(s.mp.current?.id).toBe("t2");
  });

  it("three skips in a row stop playback with the connection error", async () => {
    const s = setup();
    for (const t of ["t1", "t2", "t3"]) s.unavailable.add(t);
    await s.mp.playContext(ctx());
    await tick();
    expect(SKIPS_BEFORE_STOP).toBe(3);
    expect(s.o.notes).toHaveLength(2);
    expect(s.mp.error).toBe("Can't play. Check your connection.");
    expect(s.mp.playing).toBe(false);
  });
});

describe("plays and progress", () => {
  it("one play entry per track heard long enough, none for a skip after 10 s, and no progress rows", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    s.advance(10_000);
    await s.mp.next(); // t1 heard 10 s: no entry
    expect(s.o.plays).toHaveLength(0);
    s.advance(45_000);
    s.el.dispatchEvent(new Event("ended")); // t2 heard 45 s: one entry
    await tick();
    expect(s.o.plays).toHaveLength(1);
    expect(s.o.plays[0]).toMatchObject({
      trackId: "t2",
      contextType: "album",
      contextId: "alb1",
      listenedMs: 45_000,
      streamed: true,
    });
    await s.mp.next();
    expect(s.o.plays).toHaveLength(1);
    expect((await snapshotQueue("u1")).progress).toEqual([]);
  });

  it("a play from a downloaded copy is flagged streamed: false", async () => {
    const s = setup();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }),
    );
    s.downloaded.add("t1");
    await s.mp.playContext(ctx(), "t1");
    expect(s.mp.offlineSource).toBe(true);
    s.advance(45_000);
    s.el.dispatchEvent(new Event("ended"));
    await tick();
    expect(s.o.plays[0]).toMatchObject({ trackId: "t1", streamed: false });
  });

  it("the virtual Downloaded playlist records a null context", async () => {
    const s = setup();
    await s.mp.playContext({ ...ctx(), type: "playlist", id: "virtual", virtual: true });
    s.advance(60_000);
    await s.mp.next();
    expect(s.o.plays[0]).toMatchObject({ contextType: null, contextId: null });
  });

  it("a Liked Songs context records contextType liked with id liked", async () => {
    const s = setup();
    await s.mp.playContext({ ...ctx(), type: "liked", id: "liked", name: "Liked Songs" });
    s.advance(60_000);
    await s.mp.next();
    expect(s.o.plays[0]).toMatchObject({ contextType: "liked", contextId: "liked" });
  });

  it("pausing stops the clock for the play", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    s.advance(20_000);
    s.mp.pause();
    s.advance(600_000);
    await s.mp.play();
    s.advance(15_000);
    await s.mp.next();
    expect(s.o.plays[0]?.listenedMs).toBe(35_000);
  });
});

describe("Media Session", () => {
  it("sets metadata, clears seekbackward/seekforward and installs previous/next", async () => {
    const { ms, handlers } = stubMediaSession();
    const s = setup();
    await s.mp.playContext(ctx());
    const meta = (
      ms.metadata as {
        init: { title: string; artist: string; album: string; artwork: { src: string }[] };
      }
    ).init;
    expect(meta.title).toBe("Song 1");
    expect(meta.artist).toBe("A, B");
    expect(meta.album).toBe("Album One");
    expect(meta.artwork[0]?.src).toContain("size=full");
    expect(handlers.seekbackward).toBeNull();
    expect(handlers.seekforward).toBeNull();
    for (const a of ["play", "pause", "seekto", "previoustrack", "nexttrack"])
      expect(handlers[a]).toBeTypeOf("function");
    handlers.nexttrack?.();
    await tick();
    expect(s.mp.current?.id).toBe("t2");
    expect(ms.setPositionState).toHaveBeenCalled();
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe("repeat and shuffle preference", () => {
  it("repeat and shuffle survive a new player with the same store", () => {
    const s = setup();
    s.mp.cycleRepeat(); // off -> all
    s.mp.cycleRepeat(); // all -> one
    s.mp.setShuffle(true);
    const s2 = setup({ store: s.store });
    expect(s2.mp.repeat).toBe("one");
    expect(s2.mp.shuffle).toBe(true);
  });

  it("release() keeps the stored preference, not off/false", async () => {
    const s = setup();
    s.mp.setShuffle(true);
    s.mp.cycleRepeat(); // all
    await s.mp.playContext(ctx(), null, { shuffle: false }); // a one-off override, not saved
    expect(s.mp.shuffle).toBe(false);
    s.mp.release();
    expect(s.mp.repeat).toBe("all");
    expect(s.mp.shuffle).toBe(true);
    expect(JSON.parse(s.store.get(MUSIC_PREFS_KEY) ?? "null")).toEqual({
      repeat: "all",
      shuffle: true,
    });
  });

  it("ignores garbage in the stored preference", () => {
    const store = memoryStore({ [MUSIC_PREFS_KEY]: '{"repeat":"loop","shuffle":"yes"}' });
    const s = setup({ store });
    expect(s.mp.repeat).toBe("off");
    expect(s.mp.shuffle).toBe(false);
  });
});

describe("music session", () => {
  it("restoreLast brings back the track and position paused, without calling play()", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t3");
    s.el.currentTime = 42;
    s.el.dispatchEvent(new Event("timeupdate"));
    s.mp.pause(); // saves the session: paused at 42 s
    const s2 = setup({ store: s.store });
    expect(await s2.mp.restoreLast()).toBe(true);
    expect(s2.mp.current?.id).toBe("t3");
    expect(s2.mp.context?.id).toBe("alb1");
    expect(s2.mp.positionMs).toBe(42_000);
    expect(s2.mp.playing).toBe(false);
    expect(s2.el.paused).toBe(true);
    expect(s2.el.src).toContain("https://s3.example/t3");
    s2.el.dispatchEvent(new Event("loadedmetadata"));
    expect(s2.el.currentTime).toBe(42);
    expect(s2.o.reports).toEqual([]);
  });

  it("reports a session that was playing when the page closed, and restores it paused", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t2");
    expect(s.mp.playing).toBe(true);
    s.el.currentTime = 90;
    s.advance(20_000); // past the 15 s save throttle
    s.el.dispatchEvent(new Event("timeupdate"));
    const s2 = setup({ store: s.store });
    s2.advance(20_000);
    expect(await s2.mp.restoreLast()).toBe(true);
    expect(s2.mp.playing).toBe(false);
    expect(s2.mp.positionMs).toBe(90_000);
    expect(s2.o.reports).toHaveLength(1);
    expect(s2.o.reports[0]).toMatchObject({
      message: "Music session restored after the page closed mid-play",
      context: { positionMs: 90_000, ageMs: 0 },
    });
  });

  it("returns false for a stale (over 7 days) session, a missing track, bad JSON or no user", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t2");
    s.mp.pause();

    const stale = setup({ store: s.store });
    stale.advance(7 * DAY_MS + 1);
    expect(await stale.mp.restoreLast()).toBe(false);
    expect(stale.mp.current).toBeNull();

    const missing = setup({
      store: memoryStore({
        [musicSessionKey("u1")]: JSON.stringify({
          v: 1,
          context: ctx(),
          trackId: "gone",
          positionMs: 0,
          playing: false,
          savedAt: 1_000_000,
        }),
      }),
    });
    expect(await missing.mp.restoreLast()).toBe(false);

    const garbage = setup({ store: memoryStore({ [musicSessionKey("u1")]: "{nope" }) });
    expect(await garbage.mp.restoreLast()).toBe(false);

    const noUser = setup({ store: s.store, userId: null });
    expect(await noUser.mp.restoreLast()).toBe(false);
    expect(noUser.mp.current).toBeNull();
  });

  it("release() and unload() remove the session", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t2");
    expect(s.store.get(musicSessionKey("u1"))).not.toBeNull();
    s.mp.release();
    expect(s.store.get(musicSessionKey("u1"))).toBeNull();

    await s.mp.playContext(ctx(), "t2");
    expect(s.store.get(musicSessionKey("u1"))).not.toBeNull();
    s.mp.unload();
    expect(s.store.get(musicSessionKey("u1"))).toBeNull();
  });

  it("unload() after the session user is already cleared still removes the session", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t2");
    expect(s.store.get(musicSessionKey("u1"))).not.toBeNull();
    s.setUser(null); // session expiry clears the user before the unload hook runs
    s.mp.unload();
    expect(s.store.get(musicSessionKey("u1"))).toBeNull();
  });

  it("a page hidden while playing is saved and reported", async () => {
    const s = setup();
    await s.mp.playContext(ctx(), "t1");
    s.store.remove(musicSessionKey("u1"));
    window.dispatchEvent(new Event("pagehide"));
    expect(s.store.get(musicSessionKey("u1"))).not.toBeNull();
    expect(s.o.reports.map((r) => r.message)).toContain("Music page closed while playing");
    s.mp.pause();
  });
});

describe("downloaded tracks", () => {
  it("a media error on a downloaded track re-opens the file before skipping", async () => {
    const s = setup();
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }),
    );
    s.downloaded.add("t1");
    await s.mp.playContext(ctx(), "t1");
    expect(s.o.offlineOpens).toEqual(["t1"]);
    for (let i = 0; i < 3; i++) {
      s.el.dispatchEvent(new Event("error"));
      await tick();
      expect(s.mp.current?.id).toBe("t1");
    }
    expect(s.o.offlineOpens).toHaveLength(4); // the start plus three retries
    expect(s.o.notes).toEqual([]);
    s.el.dispatchEvent(new Event("error"));
    await tick();
    expect(s.o.notes).toEqual(["Couldn't play Song 1, skipped"]);
    expect(s.mp.current?.id).toBe("t2");
  });
});

describe("why music stopped", () => {
  it("the end of the context is reported with the repeat state", async () => {
    const s = setup();
    await s.mp.playContext(ctx(2), "t2");
    s.el.dispatchEvent(new Event("ended"));
    await tick();
    expect(s.o.reports).toHaveLength(1);
    expect(s.o.reports[0]).toMatchObject({
      message: "Music stopped at the end of the context",
      context: { repeat: "off", contextSize: 2, source: "stream" },
    });
  });

  it("a track skipped after playback errors is reported with the media code", async () => {
    const s = setup();
    await s.mp.playContext(ctx());
    for (let i = 0; i < 4; i++) {
      s.el.dispatchEvent(new Event("error"));
      await tick();
    }
    expect(s.mp.current?.id).toBe("t2");
    expect(s.o.reports.map((r) => r.message)).toEqual([
      "Music track skipped after playback errors",
    ]);
    expect(s.o.reports[0]?.context).toMatchObject({ mediaCode: null, contextSize: 6 });
  });
});
