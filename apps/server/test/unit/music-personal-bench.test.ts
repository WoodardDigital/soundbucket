import type { SmartRules } from "@soundbucket/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mulberry32 } from "../../src/music/rng.js";
import {
  bulkPlays,
  bulkSeed,
  like,
  type PersonalWorld,
  personalWorld,
} from "../helpers/personal-world.js";

/**
 * HARD RULE 4 budgets against 20 000 tracks and 50 000 plays: home rows <= 150 ms, a smart playlist
 * <= 200 ms, a radio batch <= 300 ms. Slow: run with `npm run test:slow` (sets SB_SLOW_TESTS=1).
 */
const slow = describe.skipIf(!process.env.SB_SLOW_TESTS);

slow("music personal budgets (20 000 tracks, 50 000 plays)", () => {
  let w: PersonalWorld;
  let seeded: ReturnType<typeof bulkSeed>;
  const RUNS = 5;
  const report: string[] = [];

  beforeAll(async () => {
    w = await personalWorld();
    const rng = mulberry32(2026);
    seeded = bulkSeed(w.env, {
      libraryId: w.lib.id,
      tracks: 20_000,
      perAlbum: 12,
      artists: 1500,
      genres: Array.from({ length: 40 }, (_, i) => `Genre ${i}`),
      rng,
    });
    const world = w;
    bulkPlays(w.env, {
      userIds: ["a", "b", "c", "d", "e"].map((n) => world.u(n).id),
      trackIds: seeded.trackIds,
      n: 50_000,
      rng,
    });
    for (let i = 0; i < 500; i++) like(w.env, w.u("a").id, seeded.trackIds[i * 7] as string, 1 + i);
  }, 300_000);

  afterAll(async () => {
    console.log(`\nbudget timings (max of ${RUNS} runs, after one warm-up)\n${report.join("\n")}`);
    await w?.env.cleanup();
  });

  /** Time `fn` RUNS times (one warm-up first); return the slowest in ms. */
  async function time(name: string, budgetMs: number, fn: () => Promise<void>): Promise<void> {
    await fn();
    const samples: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t = performance.now();
      await fn();
      samples.push(performance.now() - t);
    }
    const max = Math.max(...samples);
    report.push(`  ${name.padEnd(34)} max ${max.toFixed(1)} ms  (budget ${budgetMs} ms)`);
    expect(max, `${name}: ${samples.map((s) => s.toFixed(0)).join(", ")} ms`).toBeLessThanOrEqual(
      budgetMs,
    );
  }

  it("home rows <= 150 ms (cold cache every run)", async () => {
    await time("GET /api/music/home", 150, async () => {
      w.env.clock.t += 61_000;
      const res = await w.env.api.get("/api/music/home", { cookie: w.u("a").cookie });
      expect(res.statusCode).toBe(200);
      expect(res.json().rows.length).toBeGreaterThanOrEqual(3);
    });
  });

  it("smart playlists <= 200 ms", async () => {
    const sets: [string, SmartRules][] = [
      [
        "genre + plays, sort plays",
        {
          match: "all",
          rules: [
            { field: "genre", op: "is", value: "genre 3" },
            { field: "plays", op: "gt", value: 1 },
          ],
          sort: { field: "plays", order: "desc" },
          limit: 500,
        },
      ],
      [
        "never played, random",
        {
          match: "all",
          rules: [{ field: "lastPlayed", op: "never" }],
          sort: { field: "random", order: "asc" },
          limit: 500,
        },
      ],
      [
        "liked in genre, sort liked",
        {
          match: "any",
          rules: [
            { field: "liked", op: "is", value: true },
            { field: "genre", op: "contains", value: "genre 1" },
          ],
          sort: { field: "liked", order: "desc" },
          limit: 500,
        },
      ],
      [
        "artist contains, sort artist",
        {
          match: "all",
          rules: [
            { field: "artist", op: "contains", value: "artist 1" },
            { field: "added", op: "inLastDays", value: 365 },
          ],
          sort: { field: "artist", order: "asc" },
          limit: 500,
        },
      ],
      [
        "not played in 90d, year",
        {
          match: "all",
          rules: [
            { field: "lastPlayed", op: "notInLastDays", value: 90 },
            { field: "year", op: "between", value: [1980, 2000] },
          ],
          sort: { field: "year", order: "asc" },
          limit: 500,
        },
      ],
    ];
    for (const [name, rules] of sets)
      await time(`smart preview: ${name}`, 200, async () => {
        const res = await w.env.api.post(
          "/api/playlists/preview",
          { rules },
          { cookie: w.u("a").cookie },
        );
        expect(res.statusCode).toBe(200);
      });
    const created = await w.env.api.post(
      "/api/playlists",
      { name: "Bench", rules: (sets[0] as [string, SmartRules])[1] },
      { cookie: w.u("a").cookie },
    );
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    await time("smart playlist GET", 200, async () => {
      const res = await w.env.api.get(`/api/playlists/${id}`, { cookie: w.u("a").cookie });
      expect(res.statusCode).toBe(200);
    });
  });

  it("radio batches <= 300 ms for every seed type", async () => {
    const t = seeded.trackIds;
    const seeds: [string, unknown][] = [
      ["track", { type: "track", id: t[10] }],
      ["album", { type: "album", id: seeded.albumIds[5] }],
      [
        "artist",
        {
          type: "artist",
          id: (
            w.env.opened.sqlite
              .prepare("SELECT artist_id AS id FROM track_artists WHERE track_id = ?")
              .get(t[40]) as { id: string }
          ).id,
        },
      ],
      ["genre", { type: "genre", id: seeded.genreIds[3] }],
      ["liked", { type: "liked" }],
      ["tracks", { type: "tracks", ids: [t[1], t[200], t[3000], t[12_000], t[19_999]] }],
    ];
    for (const [name, seed] of seeds)
      await time(`radio: ${name}`, 300, async () => {
        w.env.clock.t += 3_000; // keeps the 30-per-minute limiter out of the measurement
        const res = await w.env.api.post(
          "/api/music/radio",
          { seed, limit: 50 },
          { cookie: w.u("a").cookie },
        );
        expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
        expect(res.json().tracks.length).toBe(50);
      });
  });
});
