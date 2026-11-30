import { afterEach, describe, expect, it, vi } from "vitest";
import { theme } from "$lib/theme.svelte";
import { DESKTOP_QUERY, playerBar, TABLET_QUERY, viewport } from "./viewport.svelte";

type Listener = () => void;

/** A window of `width` px: matchMedia answers min-width queries and lets the test resize it. */
function fakeWindow(width: number) {
  const state = { width };
  const listeners = new Set<Listener>();
  const matches = (q: string) => state.width >= Number(/min-width: (\d+)px/.exec(q)?.[1]);
  vi.stubGlobal("matchMedia", (q: string) => ({
    get matches() {
      return matches(q);
    },
    addEventListener: (_: string, l: Listener) => listeners.add(l),
    removeEventListener: (_: string, l: Listener) => listeners.delete(l),
  }));
  return {
    resize(w: number) {
      state.width = w;
      for (const l of [...listeners]) l();
    },
    listeners,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  theme.adopt({ theme: "modern", scheme: "system" });
});

describe("viewport", () => {
  it("uses the spec's breakpoints", () => {
    expect(TABLET_QUERY).toBe("(min-width: 700px)");
    expect(DESKTOP_QUERY).toBe("(min-width: 1100px)");
  });

  it("classifies phone, tablet and desktop widths and follows a resize", () => {
    const win = fakeWindow(390);
    const stop = viewport.start();
    expect([viewport.tablet, viewport.desktop]).toEqual([false, false]);
    win.resize(800);
    expect([viewport.tablet, viewport.desktop]).toEqual([true, false]);
    win.resize(1440);
    expect([viewport.tablet, viewport.desktop]).toEqual([true, true]);
    stop();
    expect(win.listeners.size).toBe(0);
  });

  it("stays a phone where matchMedia is missing", () => {
    vi.stubGlobal("matchMedia", undefined);
    viewport.desktop = false;
    viewport.start()();
    expect(viewport.desktop).toBe(false);
  });
});

describe("player bar mode", () => {
  it("is the phone mini player for Modern on phone and tablet, the bar on its desktop", () => {
    const win = fakeWindow(390);
    const stop = viewport.start();
    theme.adopt({ theme: "modern", scheme: "system" });
    expect(playerBar.on).toBe(false);
    win.resize(900);
    expect(playerBar.on).toBe(false);
    win.resize(1280);
    expect(playerBar.on).toBe(true);
    stop();
  });

  it("is the bar at every width in Classic", () => {
    const win = fakeWindow(390);
    const stop = viewport.start();
    theme.adopt({ theme: "classic", scheme: "light" });
    expect(playerBar.on).toBe(true);
    win.resize(1280);
    expect(playerBar.on).toBe(true);
    stop();
  });
});
