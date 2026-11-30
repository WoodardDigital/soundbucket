import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entryKey, type ScrollBox, ScrollMemory } from "./scroll-memory";

/** A stand-in for <main>: a height the test can grow, and listeners it can fire. */
class FakeBox implements ScrollBox {
  scrollTop = 0;
  scrollHeight = 600;
  clientHeight = 600;
  private fns = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void) {
    this.fns.set(type, (this.fns.get(type) ?? new Set()).add(fn));
  }
  removeEventListener(type: string, fn: () => void) {
    this.fns.get(type)?.delete(fn);
  }
  fire(type: string) {
    for (const f of [...(this.fns.get(type) ?? [])]) f();
  }
  listeners() {
    return [...this.fns.values()].reduce((n, s) => n + s.size, 0);
  }
  /** Content that is `px` tall in total. */
  grow(px: number) {
    this.scrollHeight = px;
  }
}

class MemStore {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(storage = new MemStore(), giveUpMs = 3000) {
  const box = new FakeBox();
  const mem = new ScrollMemory(() => box, { storage, giveUpMs });
  return { box, mem, storage };
}

describe("entryKey", () => {
  it("uses SvelteKit's history index, whatever the URL", () => {
    expect(entryKey({ "sveltekit:history": 3 }, new URL("http://x/search?q=a"))).toBe("3");
    expect(
      entryKey({ "sveltekit:metadata": { historyIndex: 17 } }, new URL("http://x/search?q=a")),
    ).toBe("17");
  });
  it("falls back to the URL without one", () => {
    expect(entryKey(null, new URL("http://x/music?tab=songs"))).toBe("u:/music?tab=songs");
    expect(entryKey({}, new URL("http://x/music"))).toBe("u:/music");
  });
});

describe("ScrollMemory", () => {
  it("restores the saved spot on back, when the page is already tall enough", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 1200;
    mem.leave();
    mem.arrive("2", false); // the album page
    expect(box.scrollTop).toBe(0);
    mem.leave();
    mem.arrive("1", true); // back
    expect(box.scrollTop).toBe(1200);
    expect(box.listeners()).toBe(0);
  });

  it("starts a fresh link at the top", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 900;
    mem.leave();
    mem.arrive("2", false);
    expect(box.scrollTop).toBe(0);
  });

  it("forgets forward entries when a new one is pushed over them", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 100;
    mem.leave();
    mem.arrive("2", false);
    box.scrollTop = 700;
    mem.leave();
    mem.arrive("1", true); // back to 1
    mem.leave();
    mem.arrive("2", false); // a different page now sits at index 2
    expect(box.scrollTop).toBe(0);
    mem.leave();
    mem.arrive("1", true);
    mem.arrive("2", true); // forward: the old 700 must not come back
    expect(box.scrollTop).toBe(0);
  });

  it("waits for async content to grow, then restores", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 2000;
    mem.leave();
    mem.arrive("2", false);
    mem.leave();
    box.grow(700); // list not loaded yet
    mem.arrive("1", true);
    expect(box.scrollTop).not.toBe(2000);
    vi.advanceTimersByTime(500);
    expect(box.scrollTop).not.toBe(2000);
    box.grow(4000);
    vi.advanceTimersByTime(40);
    expect(box.scrollTop).toBe(2000);
    expect(box.listeners()).toBe(0);
  });

  it("gives up after the timeout and keeps the saved spot for next time", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 2000;
    mem.leave();
    mem.arrive("2", false);
    mem.leave();
    box.grow(700);
    mem.arrive("1", true);
    vi.advanceTimersByTime(3100);
    expect(box.listeners()).toBe(0);
    // It never got there; leaving now must not record the stand-in position.
    mem.leave();
    mem.arrive("2", false);
    mem.leave();
    box.grow(5000);
    mem.arrive("1", true);
    expect(box.scrollTop).toBe(2000);
  });

  for (const type of ["wheel", "touchmove", "keydown"]) {
    it(`stops the moment the user scrolls (${type})`, () => {
      const { box, mem } = setup();
      box.grow(5000);
      mem.arrive("1", false);
      box.scrollTop = 2000;
      mem.leave();
      mem.arrive("2", false);
      mem.leave();
      box.grow(700);
      mem.arrive("1", true);
      box.scrollTop = 150; // the user's own movement
      box.fire(type);
      box.grow(5000);
      vi.advanceTimersByTime(100);
      expect(box.scrollTop).toBe(150);
      expect(box.listeners()).toBe(0);
      mem.leave(); // and their spot is what gets remembered
      mem.arrive("2", false);
      box.grow(5000);
      mem.arrive("1", true);
      expect(box.scrollTop).toBe(150);
    });
  }

  it("a new arrival cancels a restore still waiting", () => {
    const { box, mem } = setup();
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 2000;
    mem.leave();
    mem.arrive("2", false);
    mem.leave();
    box.grow(700);
    mem.arrive("1", true);
    mem.arrive("3", false);
    box.grow(5000);
    vi.advanceTimersByTime(100);
    expect(box.scrollTop).toBe(0);
  });

  it("mirrors to sessionStorage so a reload restores", () => {
    const { box, mem, storage } = setup();
    box.grow(5000);
    mem.arrive("4", false);
    box.scrollTop = 800;
    mem.leave();
    expect(JSON.parse(storage.getItem("sb.scroll") ?? "{}")).toEqual({ "4": 800 });

    const after = setup(storage); // a fresh page load reads it back
    after.box.grow(5000);
    after.mem.arrive("4", true);
    expect(after.box.scrollTop).toBe(800);
  });

  it("survives unreadable storage", () => {
    const bad = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const box = new FakeBox();
    const mem = new ScrollMemory(() => box, { storage: bad });
    box.grow(5000);
    mem.arrive("1", false);
    box.scrollTop = 300;
    expect(() => mem.leave()).not.toThrow();
    mem.arrive("1", true);
    expect(box.scrollTop).toBe(300);
  });

  it("does nothing before the container exists", () => {
    const mem = new ScrollMemory(() => null, { storage: new MemStore() });
    expect(() => {
      mem.arrive("1", true);
      mem.leave();
    }).not.toThrow();
  });
});
