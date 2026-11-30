import type {
  PlayPut,
  RadioRequest,
  RadioResponse,
  TrackStreamsResponse,
  TrackSummary,
} from "@soundbucket/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDbForTests } from "../offline/idb";
import { memoryStore } from "../testing/memory-store";
import { track } from "../testing/music-fixtures";
import { playerMode } from "./mode.svelte";
import { type MusicEngineDeps, MusicPlayer } from "./music-engine.svelte";
import type { MusicContext } from "./music-queue";

class FakeAudio extends EventTarget {
  src = "";
  currentTime = 0;
  playbackRate = 1;
  volume = 1;
  paused = true;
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

const tracks = (ids: string[]): TrackSummary[] => ids.map((id) => track({ id, title: id }));
const album = (ids = ["t1", "t2"]): MusicContext<TrackSummary> => ({
  type: "album",
  id: "alb1",
  name: "Album One",
  tracks: tracks(ids),
});
const batch = (ids: string[], session = "s1"): RadioResponse => ({
  tracks: tracks(ids),
  session,
  seedTitle: "Seed",
});
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(batches: RadioResponse[] = [], opts: { autoplay?: boolean } = {}) {
  const el = new FakeAudio();
  let now = 1_000_000;
  const o = { offline: false, autoplay: opts.autoplay ?? true, plays: [] as PlayPut[] };
  const queue = [...batches];
  const calls: RadioRequest[] = [];
  const radio = vi.fn(async (body: RadioRequest) => {
    calls.push(body);
    const next = queue.shift();
    if (!next) throw new Error("no more batches");
    return next;
  });
  const deps: MusicEngineDeps = {
    element: () => el as unknown as HTMLAudioElement,
    suspendBook: async () => {
      playerMode.current = "music";
    },
    streams: async (req): Promise<TrackStreamsResponse> => ({
      expiresAt: now + 3_600_000,
      tracks: req.map((id) => ({
        trackId: id,
        url: `https://s3.example/${id}`,
        mime: "audio/mpeg",
        durationMs: 200_000,
      })),
      unavailable: [],
    }),
    offlineFile: async (id) => new File(["x"], id),
    isDownloaded: () => false,
    isOffline: () => o.offline,
    recordPlay: (e) => void o.plays.push(e),
    now: () => now,
    newId: () => "p",
    sleep: async () => {},
    random: () => 0.5,
    notify: () => {},
    coverFull: () => null,
    store: memoryStore(),
    userId: () => "u1",
    report: () => {},
    radio,
    autoplayEnabled: () => o.autoplay,
  };
  return {
    mp: new MusicPlayer(deps),
    el,
    o,
    radio,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
    end: async () => {
      el.dispatchEvent(new Event("ended"));
      await tick();
    },
  };
}

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  playerMode.current = "book";
  playerMode.releaseMusic = null;
});

describe("startRadio", () => {
  it("plays the batch as a radio context named after the seed and reports contextType radio", async () => {
    const s = setup([batch(["r1", "r2", "r3", "r4", "r5"])]);
    expect(await s.mp.startRadio({ type: "track", id: "x" })).toBe(true);
    expect(s.calls[0]).toEqual({ seed: { type: "track", id: "x" }, limit: 25 });
    expect(s.mp.context?.type).toBe("radio");
    expect(s.mp.context?.name).toBe("Seed radio");
    expect(s.mp.current?.id).toBe("r1");
    expect(s.mp.autoplayFrom).toBeNull();
    s.advance(60_000);
    await s.mp.next();
    expect(s.o.plays[0]).toMatchObject({ contextType: "radio", contextId: "radio" });
  });

  it("returns false and plays nothing for an empty batch", async () => {
    const s = setup([batch([])]);
    expect(await s.mp.startRadio({ type: "genre", id: "g" })).toBe(false);
    expect(s.mp.context).toBeNull();
  });

  it("fetches the next batch when 3 are left and extends the queue", async () => {
    const s = setup([batch(["r1", "r2", "r3", "r4", "r5"], "s1"), batch(["r6", "r7"], "s2")]);
    await s.mp.startRadio({ type: "liked" });
    expect(s.radio).toHaveBeenCalledTimes(1); // 4 left
    await s.mp.next(); // r2 playing, 3 left
    await tick();
    expect(s.radio).toHaveBeenCalledTimes(2);
    expect(s.calls[1]).toMatchObject({
      seed: { type: "liked" },
      session: "s1",
      exclude: ["r1", "r2", "r3", "r4", "r5"],
    });
    expect(s.mp.remaining.map((r) => r.track.id)).toEqual(["r3", "r4", "r5", "r6", "r7"]);
    expect(s.mp.context?.tracks).toHaveLength(7);
  });

  it("stops fetching after an empty batch and ends like a normal context", async () => {
    const s = setup([batch(["r1", "r2"]), batch([])]);
    await s.mp.startRadio({ type: "liked" });
    await tick();
    expect(s.radio).toHaveBeenCalledTimes(2);
    await s.end(); // r2
    await s.end(); // end of radio
    expect(s.radio).toHaveBeenCalledTimes(2);
    expect(s.mp.stopped).toBe(true);
    expect(s.mp.playing).toBe(false);
  });

  it("a different context clears the radio", async () => {
    const s = setup([batch(["r1", "r2"])]);
    await s.mp.startRadio({ type: "liked" });
    await tick();
    const before = s.radio.mock.calls.length;
    await s.mp.playContext(album(["a1", "a2", "a3", "a4", "a5"]));
    await s.mp.next();
    await tick();
    expect(s.radio.mock.calls.length).toBe(before);
  });
});

describe("autoplay", () => {
  it("an album that ends starts a radio seeded with the last played tracks, excluding the album", async () => {
    const s = setup([batch(["n1", "n2"])]);
    await s.mp.playContext(album(["t1", "t2", "t3", "t4", "t5", "t6", "t7"]));
    for (let i = 0; i < 6; i++) await s.end();
    expect(s.mp.current?.id).toBe("t7");
    await s.end(); // last track ended
    await tick();
    expect(s.calls[0]).toEqual({
      seed: { type: "tracks", ids: ["t3", "t4", "t5", "t6", "t7"] },
      limit: 25,
      exclude: ["t1", "t2", "t3", "t4", "t5", "t6", "t7"],
    });
    expect(s.mp.context?.type).toBe("radio");
    expect(s.mp.autoplayFrom).toBe("Album One");
    expect(s.mp.current?.id).toBe("n1");
    expect(s.mp.playing).toBe(true);
  });

  it("playlists and Liked Songs autoplay too", async () => {
    for (const type of ["playlist", "liked"] as const) {
      const s = setup([batch(["n1"])]);
      await s.mp.playContext({ ...album(["t1"]), type });
      await s.end();
      expect(s.mp.context?.type).toBe("radio");
    }
  });

  it("does not autoplay with repeat all (it loops)", async () => {
    const s = setup([batch(["n1"])]);
    await s.mp.playContext(album(["t1", "t2"]));
    s.mp.cycleRepeat(); // all
    await s.end();
    await s.end();
    expect(s.radio).not.toHaveBeenCalled();
    expect(s.mp.context?.type).toBe("album");
  });

  it("does not autoplay when the setting is off", async () => {
    const s = setup([batch(["n1"])], { autoplay: false });
    await s.mp.playContext(album(["t1"]));
    await s.end();
    expect(s.radio).not.toHaveBeenCalled();
    expect(s.mp.stopped).toBe(true);
    expect(s.mp.playing).toBe(false);
  });

  it("does not autoplay when offline", async () => {
    const s = setup([batch(["n1"])]);
    await s.mp.playContext(album(["t1"]));
    s.o.offline = true;
    await s.end();
    expect(s.radio).not.toHaveBeenCalled();
    expect(s.mp.stopped).toBe(true);
  });

  it("a radio does not autoplay when it ends, nor does a virtual list", async () => {
    const s = setup([batch(["r1"]), batch([])]);
    await s.mp.startRadio({ type: "liked" });
    await tick();
    const before = s.radio.mock.calls.length;
    await s.end();
    expect(s.radio.mock.calls.length).toBe(before);
    expect(s.mp.stopped).toBe(true);

    const v = setup([batch(["n1"])]);
    await v.mp.playContext({
      ...album(["t1"]),
      type: "playlist",
      id: "shuffle-all",
      virtual: true,
    });
    await v.end();
    expect(v.radio).not.toHaveBeenCalled();
  });

  it("stops as before when the radio request fails or is empty", async () => {
    const failing = setup([]); // radio throws
    await failing.mp.playContext(album(["t1"]));
    await failing.end();
    expect(failing.radio).toHaveBeenCalledTimes(1);
    expect(failing.mp.stopped).toBe(true);
    expect(failing.mp.playing).toBe(false);
    expect(failing.mp.autoplayFrom).toBeNull();

    const empty = setup([batch([])]);
    await empty.mp.playContext(album(["t1"]));
    await empty.end();
    expect(empty.mp.stopped).toBe(true);
    expect(empty.mp.context?.type).toBe("album");
  });

  it("the x stops playback, clears the radio and never restarts autoplay", async () => {
    const s = setup([batch(["n1", "n2", "n3", "n4", "n5"]), batch(["m1"])]);
    await s.mp.playContext(album(["t1"]));
    await s.end();
    expect(s.mp.autoplayFrom).toBe("Album One");
    s.mp.stopAutoplay();
    expect(s.mp.autoplayFrom).toBeNull();
    expect(s.mp.playing).toBe(false);
    const calls = s.radio.mock.calls.length;
    await s.mp.next(); // no radio refill, no autoplay
    await tick();
    expect(s.radio.mock.calls.length).toBe(calls);
  });
});
