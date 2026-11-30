import type { SmartRules } from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { homeSql } from "../../src/music/home.js";
import { ownCoPlaySql, recentPlaysSql, serverCoPlaySql } from "../../src/music/radio.js";
import { mulberry32 } from "../../src/music/rng.js";
import { bind, compile } from "../../src/music/smart-rules.js";
import {
  bulkPlays,
  bulkSeed,
  type PersonalWorld,
  personalWorld,
  scopeOf,
} from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

const dialect = new SQLiteSyncDialect();
/** `EXPLAIN QUERY PLAN` detail lines of a drizzle statement. */
function plan(env: PersonalWorld["env"], q: SQL): string[] {
  const { sql: text, params } = dialect.sqlToQuery(q);
  return (
    env.opened.sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params) as { detail: string }[]
  ).map((r) => r.detail);
}

/** A full scan of `play_history` or `tracks` (under any alias used by these queries). */
const FULL_SCAN = /^SCAN (play_history|tracks|ph|rp|p1|p2|t)\b/;

const rules = (over: Partial<SmartRules>): SmartRules => ({
  match: "all",
  rules: [{ field: "genre", op: "is", value: "genre 1" }],
  sort: { field: "title", order: "asc" },
  limit: 100,
  ...over,
});

describe("hot queries use an index (HARD RULE 4)", () => {
  it("never scan play_history or tracks in full", async () => {
    w = await personalWorld();
    const { env, lib } = w;
    const rng = mulberry32(3);
    const seeded = bulkSeed(env, {
      libraryId: lib.id,
      tracks: 3000,
      perAlbum: 10,
      artists: 150,
      genres: Array.from({ length: 12 }, (_, i) => `Genre ${i}`),
      rng,
    });
    bulkPlays(env, {
      userIds: ["a", "b", "c", "d", "e"].map((n) => (w as PersonalWorld).u(n).id),
      trackIds: seeded.trackIds,
      n: 8000,
      rng,
    });
    const a = w.u("a").id;
    const scope = scopeOf(lib.id);
    const t0 = env.clock.t;
    const seeds = seeded.trackIds.slice(0, 5);
    const smart = (r: SmartRules) => {
      const c = compile(r, scope, a, t0, 9);
      return bind(c.sql, c.params);
    };
    const queries: [string, SQL][] = [
      ["home recent", homeSql.recent(a, scope, t0)],
      ["home jumpBack", homeSql.jumpBack(a, scope, t0)],
      ["home topMonth", homeSql.topMonth(a, scope, t0)],
      ["home rediscover", homeSql.rediscover(a, scope, t0)],
      ["radio own co-play", ownCoPlaySql(a, seeds, t0 - 365 * 86_400_000)],
      ["radio server co-play", serverCoPlaySql(seeds, t0 - 365 * 86_400_000)],
      ["radio recent plays", recentPlaysSql(a, t0 - 86_400_000)],
      [
        "smart genre + plays",
        smart(
          rules({
            rules: [
              { field: "genre", op: "is", value: "genre 1" },
              { field: "plays", op: "gt", value: 2 },
            ],
            sort: { field: "plays", order: "desc" },
          }),
        ),
      ],
      [
        "smart lastPlayed never, random",
        smart(
          rules({
            rules: [{ field: "lastPlayed", op: "never" }],
            sort: { field: "random", order: "asc" },
          }),
        ),
      ],
      [
        "smart liked + added",
        smart(
          rules({
            rules: [
              { field: "liked", op: "is", value: true },
              { field: "added", op: "inLastDays", value: 30 },
            ],
            sort: { field: "liked", order: "desc" },
          }),
        ),
      ],
      [
        "smart text any",
        smart(
          rules({
            match: "any",
            rules: [
              { field: "artist", op: "contains", value: "7" },
              { field: "title", op: "is", value: "x" },
            ],
            sort: { field: "artist", order: "asc" },
          }),
        ),
      ],
      [
        "radio sample",
        sql`SELECT t.id FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.library_id IN (${lib.id}) ORDER BY (t.rowid * 7) % 2147483647 LIMIT 300`,
      ],
    ];
    // Negative controls: the detector does flag a real full scan.
    for (const control of [
      sql`SELECT * FROM play_history WHERE listened_ms = 5`,
      sql`SELECT * FROM tracks t WHERE t.title = 'x'`,
      sql`SELECT * FROM play_history ph WHERE ph.device_id = 'x'`,
    ])
      expect(
        plan(env, control).some((l) => FULL_SCAN.test(l)),
        String(plan(env, control)),
      ).toBe(true);
    for (const [name, q] of queries) {
      const lines = plan(env, q);
      const scans = lines.filter((l) => FULL_SCAN.test(l) && !/COVERING INDEX|USING INDEX/.test(l));
      expect(scans, `${name}\n${lines.join("\n")}`).toEqual([]);
      // and every touch of the two big tables is an index search
      for (const l of lines)
        if (/\b(play_history|tracks)\b/.test(l) && /^(SCAN|SEARCH)/.test(l))
          expect(
            /USING (COVERING )?(INTEGER PRIMARY KEY|INDEX|AUTOMATIC)|rowid/i.test(l) ||
              l.startsWith("SEARCH"),
            `${name}: ${l}`,
          ).toBe(true);
    }
  });
});
