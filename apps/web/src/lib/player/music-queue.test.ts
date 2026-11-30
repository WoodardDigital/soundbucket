import { describe, expect, it } from "vitest";
import { MusicQueue, RESTART_AFTER_MS, shuffled } from "./music-queue";

const tracks = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}` }));
const ids = (xs: { track: { id: string } }[]) => xs.map((x) => x.track.id);

/** Deterministic pseudo-random source. */
function seeded(seed = 7): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe("shuffled", () => {
  it("is a permutation and leaves the input alone", () => {
    const input = [1, 2, 3, 4, 5, 6];
    const out = shuffled(input, seeded());
    expect([...out].sort()).toEqual(input);
    expect(input).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("order and movement without shuffle", () => {
  it("starts at the first track, or at the tapped one, in list order", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(4), null);
    expect(q.current?.id).toBe("t1");
    expect(q.order).toEqual([0, 1, 2, 3]);
    q.load(tracks(4), 2);
    expect(q.current?.id).toBe("t3");
    expect(ids(q.remaining())).toEqual(["t4"]);
  });

  it("next advances; the last track with repeat off stops at the start of the round", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(2), null);
    expect(q.next()?.id).toBe("t2");
    expect(q.next()).toBeNull();
    expect(q.stopped).toBe(true);
    expect(q.current?.id).toBe("t1"); // context kept, ready for Play
  });

  it("an empty context has no current track and next is null", () => {
    const q = new MusicQueue(seeded());
    q.load([], null);
    expect(q.current).toBeNull();
    expect(q.next()).toBeNull();
  });

  it("repeat all wraps to the first track", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(2), 1);
    q.repeat = "all";
    expect(q.next()?.id).toBe("t1");
    expect(q.stopped).toBe(false);
  });

  it("repeat cycles off, all, one, off", () => {
    const q = new MusicQueue(seeded());
    expect([q.cycleRepeat(), q.cycleRepeat(), q.cycleRepeat()]).toEqual(["all", "one", "off"]);
  });
});

describe("repeat one", () => {
  it("replays the same track on ended but Next still advances", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(3), 0);
    q.repeat = "one";
    expect(q.next(true)?.id).toBe("t1");
    expect(q.next(true)?.id).toBe("t1");
    expect(q.next(false)?.id).toBe("t2");
  });
});

describe("previous", () => {
  it("restarts when more than 3 s in, otherwise goes back, and restarts at the first track", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(3), 1);
    expect(q.previous(RESTART_AFTER_MS + 1)).toMatchObject({ restart: true });
    expect(q.current?.id).toBe("t2");
    const back = q.previous(RESTART_AFTER_MS);
    expect(back.restart).toBe(false);
    expect(back.track?.id).toBe("t1");
    expect(q.previous(0).restart).toBe(true);
    expect(q.current?.id).toBe("t1");
  });
});

describe("shuffle", () => {
  it("keeps the current track and shuffles only the remaining ones", () => {
    const q = new MusicQueue(seeded(3));
    q.load(tracks(8), 3);
    q.next(); // t5 is current, t1..t4 heard (t1,t2 never played but before; only t4 left)
    const cur = q.current?.id;
    q.setShuffle(true);
    expect(q.current?.id).toBe(cur);
    // everything is still in the round exactly once
    const all = [...q.order].sort((a, b) => a - b);
    expect(all).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // already-played track (t4, index 3) stays behind the current position
    expect(q.order.slice(0, q.position)).toContain(3);
  });

  it("turning shuffle off restores list order and continues after the current list position", () => {
    const q = new MusicQueue(seeded(5));
    q.load(tracks(6), 0, { shuffle: true });
    q.next();
    q.next();
    const cur = q.current;
    const curIdx = q.currentIndex;
    q.setShuffle(false);
    expect(q.order).toEqual([0, 1, 2, 3, 4, 5]);
    expect(q.current?.id).toBe(cur?.id);
    expect(ids(q.remaining())).toEqual(
      tracks(6)
        .slice(curIdx + 1)
        .map((t) => t.id),
    );
  });

  it("starting with shuffle on begins at the tapped track, else at a random one", () => {
    const q = new MusicQueue(seeded(9));
    q.load(tracks(10), 4, { shuffle: true });
    expect(q.current?.id).toBe("t5");
    expect(q.order).toHaveLength(10);
    q.load(tracks(10), null, { shuffle: true });
    expect(q.current).not.toBeNull();
    expect([...q.order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("repeat all reshuffles on wrap and never opens with the track that just ended", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const q = new MusicQueue(seeded(seed));
      q.load(tracks(4), 0, { shuffle: true });
      q.repeat = "all";
      // walk to the end of the round
      for (let i = 0; i < 3; i++) q.next();
      const last = q.currentIndex;
      const first = q.next();
      expect(first).not.toBeNull();
      expect(q.currentIndex).not.toBe(last);
      expect(q.position).toBe(0);
      expect([...q.order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    }
  });
});

describe("extend (radio and autoplay)", () => {
  it("appends in list order and leaves the position alone", () => {
    const q = new MusicQueue(seeded());
    const original = tracks(3);
    q.load(original, 1);
    const first = q.extend([{ id: "n1" }, { id: "n2" }]);
    expect(first).toBe(3);
    expect(q.order).toEqual([0, 1, 2, 3, 4]);
    expect(q.current?.id).toBe("t2");
    expect(ids(q.remaining())).toEqual(["t3", "n1", "n2"]);
    expect(original).toHaveLength(3); // the caller's array is not mutated
    expect(q.size).toBe(5);
  });

  it("with shuffle, appends the new tracks at the end and keeps the existing order", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(4), 2, { shuffle: true });
    const before = [...q.order];
    const pos = q.extend([{ id: "n1" }, { id: "n2" }, { id: "n3" }]);
    expect(pos).toBe(4);
    expect(q.order.slice(0, 4)).toEqual(before);
    expect([...q.order.slice(4)].sort()).toEqual([4, 5, 6]);
    expect(q.current?.id).toBe("t3");
    expect(q.order).toHaveLength(7);
  });

  it("continues into the new tracks after the old ones end, and does nothing when empty", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(2), 1);
    expect(q.extend([])).toBe(-1);
    q.extend([{ id: "n1" }]);
    expect(q.next()?.id).toBe("n1");
    expect(q.next()).toBeNull();
    expect(q.stopped).toBe(true);
  });

  it("a queue that had ended can jump to the first appended track", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(2), 1);
    expect(q.next()).toBeNull();
    const pos = q.extend([{ id: "n1" }, { id: "n2" }]);
    expect(q.jumpToOrder(pos)?.id).toBe("n1");
    expect(q.stopped).toBe(false);
  });
});

describe("up next", () => {
  it("is the next three in order, and all remaining for Show all", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(6), 1);
    expect(ids(q.upNext(3))).toEqual(["t3", "t4", "t5"]);
    expect(ids(q.remaining())).toEqual(["t3", "t4", "t5", "t6"]);
    expect(q.upNext(3).map((u) => u.pos)).toEqual([2, 3, 4]);
  });

  it("follows the shuffled order when shuffle is on", () => {
    const q = new MusicQueue(seeded(11));
    q.load(tracks(6), 0, { shuffle: true });
    const expected = q.order.slice(1, 4).map((i) => `t${i + 1}`);
    expect(ids(q.upNext(3))).toEqual(expected);
  });

  it("a tap jumps to that position and the rest follows from there", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(5), 0);
    expect(q.jumpToOrder(3)?.id).toBe("t4");
    expect(ids(q.remaining())).toEqual(["t5"]);
    expect(q.jumpToTrack("t2")?.id).toBe("t2");
    expect(q.jumpToOrder(99)).toBeNull();
  });
});

describe("offline skipping", () => {
  const have = new Set(["t1", "t3", "t5"]);
  const available = (t: { id: string }) => have.has(t.id);

  it("starts at the first available track and skips unavailable ones going forward and back", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(5), null, { available });
    expect(q.current?.id).toBe("t1");
    expect(ids(q.remaining())).toEqual(["t3", "t5"]);
    expect(q.next()?.id).toBe("t3");
    expect(q.next()?.id).toBe("t5");
    expect(q.next()).toBeNull();
    q.jumpToTrack("t5");
    const back = q.previous(0);
    expect(back.track?.id).toBe("t3");
  });

  it("repeat all wraps to the first available track", () => {
    const q = new MusicQueue(seeded());
    q.load(tracks(5), 4, { available });
    q.repeat = "all";
    expect(q.next()?.id).toBe("t1");
  });
});
