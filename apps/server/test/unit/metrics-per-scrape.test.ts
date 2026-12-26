import { describe, expect, it } from "vitest";
import { createMetrics, perScrape } from "../../src/metrics.js";

/** C8: one scrape runs each stats provider once; the next scrape sees fresh numbers. */
describe("perScrape", () => {
  it("reuses one result until the next event-loop turn and does not cache a throw", async () => {
    let n = 0;
    let fail = false;
    const f = perScrape(() => {
      if (fail) throw new Error("busy");
      return ++n;
    });
    expect(f()).toBe(1);
    expect(f()).toBe(1);
    await new Promise((r) => setImmediate(r));
    expect(f()).toBe(2);
    await new Promise((r) => setImmediate(r));
    fail = true;
    expect(() => f()).toThrow("busy");
    fail = false;
    expect(f()).toBe(3);
  });

  it("calls the music stats provider once per scrape however many gauges read it", async () => {
    const m = createMetrics({ version: "test", dbPath: "/nonexistent.db" });
    let calls = 0;
    let tracks = 5;
    m.setMusicStats(() => {
      calls++;
      return {
        tracks: [{ library: "Music", tracks }],
        pending: 1,
        playlists: 2,
        smartPlaylists: 1,
        likes: 3,
      };
    });
    const first = await m.registry.metrics();
    expect(calls).toBe(1);
    expect(first).toMatch(/library="Music"} 5/);
    await new Promise((r) => setImmediate(r));
    tracks = 7;
    const second = await m.registry.metrics();
    expect(calls).toBe(2);
    expect(second).toMatch(/library="Music"} 7/);
  });
});
