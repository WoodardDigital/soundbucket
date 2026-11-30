import type { SmartRule, SmartRules } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { bind, compile, escapeLike } from "../../src/music/smart-rules.js";
import {
  album,
  count,
  DAY,
  like,
  type PersonalWorld,
  personalWorld,
  play,
  scopeOf,
} from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

const NOW0 = 1_800_000_000_000;

async function setup(opts: Parameters<typeof personalWorld>[0] = {}) {
  w = await personalWorld(opts);
  const { env, lib, other } = w;
  const road = album(env, {
    libraryId: lib.id,
    title: "Road Songs",
    albumArtist: "Ann",
    year: 2001,
    type: "album",
    addedAt: NOW0 - 3 * DAY,
    tracks: [
      { title: "Dust & Wind", genres: ["Country"], durationMs: 180_000 },
      {
        title: "100% Pure_Gold",
        genres: ["Country", "Folk"],
        artists: ["Ann", "Bo"],
        durationMs: 240_000,
      },
    ],
  });
  const beats = album(env, {
    libraryId: lib.id,
    title: "Beats",
    albumArtist: "Cy",
    year: 2010,
    type: "ep",
    addedAt: NOW0 - 40 * DAY,
    tracks: [
      { title: "Beat One", genres: ["Electronic"], durationMs: 300_000 },
      { title: "Beat Two", genres: ["Electronic", "Pop"], durationMs: 200_000 },
    ],
  });
  const live = album(env, {
    libraryId: lib.id,
    title: "Live!",
    albumArtist: "Dee",
    year: 1999,
    compilation: true,
    addedAt: NOW0 - 400 * DAY,
    tracks: [
      { title: "O'Reilly; DROP TABLE tracks; --", genres: ["Rock"], durationMs: 120_000 },
      { title: "Café Ünï", genres: ["Rock"], durationMs: 60_000 },
    ],
  });
  const solo = album(env, {
    libraryId: lib.id,
    title: "Solo",
    albumArtist: "Eve",
    year: null,
    type: "single",
    addedAt: NOW0 - 1 * DAY,
    tracks: [{ title: "Solo", durationMs: 90_000 }],
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret Country",
    albumArtist: "Hidden",
    prefix: "tunes/",
    tracks: [{ title: "Classified Country", genres: ["Country", "Rock"] }],
  });
  const hidden = album(env, {
    libraryId: lib.id,
    title: "Gone",
    albumArtist: "Ann",
    tracks: [{ title: "Missing Country", genres: ["Country"], missing: true }],
  });
  const all = [road, beats, live, solo];
  const titleOf = new Map<string, string>();
  for (const r of env.opened.sqlite.prepare("SELECT id, title FROM tracks").all() as {
    id: string;
    title: string;
  }[])
    titleOf.set(r.id, r.title);
  const scope = scopeOf(lib.id);
  const a = w.u("a").id;
  /** Titles matched by `rules` for member a, in result order (straight through the compiler). */
  const run = (
    rules: Partial<SmartRules> & { rules: SmartRule[] },
    userId = a,
    now = env.clock.t,
  ) => {
    const full: SmartRules = {
      match: "all",
      sort: { field: "title", order: "asc" },
      limit: 100,
      ...rules,
    };
    const c = compile(full, scope, userId, now, 7);
    const ids = env.opened.db.all<{ id: string }>(bind(c.sql, c.params)).map((r) => r.id);
    const total = env.opened.db.get<{ n: number }>(bind(c.countSql, c.countParams))?.n ?? 0;
    return { ids, titles: ids.map((i) => titleOf.get(i) as string), total, c };
  };
  return { ...w, road, beats, live, solo, secret, hidden, all, titleOf, scope, run, a };
}

const ALL_TITLES = [
  "100% Pure_Gold",
  "Beat One",
  "Beat Two",
  "Café Ünï",
  "Dust & Wind",
  "O'Reilly; DROP TABLE tracks; --",
  "Solo",
].sort();

describe("smart rule compiler", () => {
  it("matches every field and operator", async () => {
    const s = await setup();
    const t = (rules: SmartRule[], match: "all" | "any" = "all") =>
      s.run({ rules, match }).titles.sort();
    // text
    expect(t([{ field: "title", op: "is", value: "solo" }])).toEqual(["Solo"]); // NOCASE
    expect(t([{ field: "title", op: "isNot", value: "SOLO" }])).toEqual(
      ALL_TITLES.filter((x) => x !== "Solo"),
    );
    expect(t([{ field: "title", op: "contains", value: "BEAT" }])).toEqual([
      "Beat One",
      "Beat Two",
    ]);
    expect(t([{ field: "title", op: "notContains", value: "beat" }])).toEqual(
      ALL_TITLES.filter((x) => !x.startsWith("Beat")),
    );
    expect(t([{ field: "album", op: "is", value: "road songs" }])).toEqual([
      "100% Pure_Gold",
      "Dust & Wind",
    ]);
    expect(t([{ field: "album", op: "contains", value: "ive" }])).toEqual([
      "Café Ünï",
      "O'Reilly; DROP TABLE tracks; --",
    ]);
    expect(t([{ field: "albumArtist", op: "is", value: "CY" }])).toEqual(["Beat One", "Beat Two"]);
    expect(t([{ field: "albumArtist", op: "notContains", value: "e" }])).toEqual(
      ["Beat One", "Beat Two", "100% Pure_Gold", "Dust & Wind"].sort(),
    );
    // artist matches any credited artist (Bo only on one track)
    expect(t([{ field: "artist", op: "is", value: "bo" }])).toEqual(["100% Pure_Gold"]);
    expect(t([{ field: "artist", op: "is", value: "ann" }])).toEqual([
      "100% Pure_Gold",
      "Dust & Wind",
    ]);
    expect(t([{ field: "artist", op: "isNot", value: "Bo" }])).toEqual(
      ALL_TITLES.filter((x) => x !== "100% Pure_Gold"),
    );
    expect(t([{ field: "artist", op: "contains", value: "n" }])).toEqual([
      "100% Pure_Gold",
      "Dust & Wind",
    ]);
    expect(t([{ field: "artist", op: "notContains", value: "n" }])).toEqual(
      ALL_TITLES.filter((x) => !["100% Pure_Gold", "Dust & Wind"].includes(x)),
    );
    // genre: any of the track's genres, folded like the scanner folds them; the hidden/other-library tracks never show
    expect(t([{ field: "genre", op: "is", value: "COUNTRY" }])).toEqual([
      "100% Pure_Gold",
      "Dust & Wind",
    ]);
    expect(t([{ field: "genre", op: "isNot", value: "country" }])).toEqual(
      ALL_TITLES.filter((x) => !["100% Pure_Gold", "Dust & Wind"].includes(x)),
    );
    expect(t([{ field: "genre", op: "contains", value: "ELECT" }])).toEqual([
      "Beat One",
      "Beat Two",
    ]);
    expect(t([{ field: "genre", op: "notContains", value: "o" }])).toEqual(["Solo"]); // no genres at all
    // numbers
    expect(t([{ field: "year", op: "eq", value: 2010 }])).toEqual(["Beat One", "Beat Two"]);
    expect(t([{ field: "year", op: "lt", value: 2001 }])).toEqual([
      "Café Ünï",
      "O'Reilly; DROP TABLE tracks; --",
    ]);
    expect(t([{ field: "year", op: "gt", value: 2001 }])).toEqual(["Beat One", "Beat Two"]);
    expect(t([{ field: "year", op: "between", value: [2010, 2000] }])).toEqual([
      "100% Pure_Gold",
      "Beat One",
      "Beat Two",
      "Dust & Wind",
    ]); // reversed pair is fine; null year never matches
    expect(t([{ field: "durationSec", op: "eq", value: 180 }])).toEqual(["Dust & Wind"]);
    expect(t([{ field: "durationSec", op: "lt", value: 100 }])).toEqual(["Café Ünï", "Solo"]);
    expect(t([{ field: "durationSec", op: "gt", value: 250 }])).toEqual(["Beat One"]);
    expect(t([{ field: "durationSec", op: "between", value: [100, 200] }])).toEqual(
      ["Beat Two", "Dust & Wind", "O'Reilly; DROP TABLE tracks; --"].sort(),
    );
    // library / album type
    expect(t([{ field: "library", op: "is", value: s.lib.id }])).toEqual(ALL_TITLES);
    expect(t([{ field: "library", op: "isNot", value: s.lib.id }])).toEqual([]);
    expect(t([{ field: "library", op: "is", value: s.other.id }])).toEqual([]); // out of scope: nothing, not a leak
    expect(t([{ field: "library", op: "isNot", value: s.other.id }])).toEqual(ALL_TITLES);
    expect(t([{ field: "albumType", op: "is", value: "ep" }])).toEqual(["Beat One", "Beat Two"]);
    expect(t([{ field: "albumType", op: "is", value: "compilation" }])).toEqual([
      "Café Ünï",
      "O'Reilly; DROP TABLE tracks; --",
    ]);
    expect(t([{ field: "albumType", op: "isNot", value: "album" }])).toEqual(
      ALL_TITLES.filter((x) => !["100% Pure_Gold", "Dust & Wind"].includes(x)),
    );
    // added: relative to the injected clock
    expect(t([{ field: "added", op: "inLastDays", value: 7 }])).toEqual([
      "100% Pure_Gold",
      "Dust & Wind",
      "Solo",
    ]);
    expect(t([{ field: "added", op: "notInLastDays", value: 7 }])).toEqual(
      ["Beat One", "Beat Two", "Café Ünï", "O'Reilly; DROP TABLE tracks; --"].sort(),
    );
    expect(t([{ field: "added", op: "inLastDays", value: 1 }])).toEqual([]); // 1 day: the 1-day-old album is exactly at the edge, outside
    expect(t([{ field: "added", op: "inLastDays", value: 366 }])).toEqual(
      ALL_TITLES.filter((x) => !["Café Ünï", "O'Reilly; DROP TABLE tracks; --"].includes(x)),
    );
  });

  it("plays, lastPlayed and liked are the member's own", async () => {
    const s = await setup();
    const id = (title: string) => [...s.titleOf].find(([, v]) => v === title)?.[0] as string;
    const b = s.u("b").id;
    play(s.env, s.a, id("Beat One"), NOW0 - 2 * DAY);
    play(s.env, s.a, id("Beat One"), NOW0 - 20 * DAY);
    play(s.env, s.a, id("Solo"), NOW0 - 40 * DAY);
    play(s.env, b, id("Dust & Wind"), NOW0 - 1 * DAY); // someone else's: invisible to a
    like(s.env, s.a, id("Solo"), 5);
    like(s.env, b, id("Beat Two"), 5);
    const t = (rules: SmartRule[], user = s.a) => s.run({ rules }, user).titles.sort();
    expect(t([{ field: "plays", op: "eq", value: 2 }])).toEqual(["Beat One"]);
    expect(t([{ field: "plays", op: "eq", value: 0 }])).toEqual(
      ALL_TITLES.filter((x) => !["Beat One", "Solo"].includes(x)),
    );
    expect(t([{ field: "plays", op: "gt", value: 0 }])).toEqual(["Beat One", "Solo"]);
    expect(t([{ field: "plays", op: "between", value: [1, 1] }])).toEqual(["Solo"]);
    expect(t([{ field: "plays", op: "gt", value: 0 }], b)).toEqual(["Dust & Wind"]);
    expect(t([{ field: "lastPlayed", op: "never" }])).toEqual(
      ALL_TITLES.filter((x) => !["Beat One", "Solo"].includes(x)),
    );
    expect(t([{ field: "lastPlayed", op: "inLastDays", value: 7 }])).toEqual(["Beat One"]);
    expect(t([{ field: "lastPlayed", op: "inLastDays", value: 30 }])).toEqual(["Beat One"]);
    expect(t([{ field: "lastPlayed", op: "notInLastDays", value: 30 }])).toEqual(
      ALL_TITLES.filter((x) => x !== "Beat One"),
    );
    expect(t([{ field: "liked", op: "is", value: true }])).toEqual(["Solo"]);
    expect(t([{ field: "liked", op: "is", value: false }])).toEqual(
      ALL_TITLES.filter((x) => x !== "Solo"),
    );
    expect(t([{ field: "liked", op: "is", value: true }], b)).toEqual(["Beat Two"]);
  });

  it("combines with all / any and orders by every sort field", async () => {
    const s = await setup();
    const rules: SmartRule[] = [
      { field: "genre", op: "is", value: "country" },
      { field: "albumType", op: "is", value: "ep" },
    ];
    expect(s.run({ rules, match: "all" }).titles).toEqual([]);
    expect(s.run({ rules, match: "any" }).titles.sort()).toEqual([
      "100% Pure_Gold",
      "Beat One",
      "Beat Two",
      "Dust & Wind",
    ]);
    expect(
      s.run({ rules: [{ field: "genre", op: "is", value: "country" }], match: "all" }).total,
    ).toBe(2);
    const id = (title: string) => [...s.titleOf].find(([, v]) => v === title)?.[0] as string;
    play(s.env, s.a, id("Solo"), NOW0 - DAY);
    play(s.env, s.a, id("Solo"), NOW0 - 2 * DAY);
    play(s.env, s.a, id("Beat One"), NOW0 - 3 * DAY);
    like(s.env, s.a, id("Café Ünï"), 10);
    like(s.env, s.a, id("Dust & Wind"), 20);
    const any: SmartRule = { field: "durationSec", op: "gt", value: 0 };
    const order = (field: SmartRules["sort"]["field"], dir: "asc" | "desc" = "asc") =>
      s.run({ rules: [any], sort: { field, order: dir } }).titles;
    expect(order("title")[0]).toBe("100% Pure_Gold");
    expect(order("title", "desc")[0]).toBe("Solo");
    expect(order("album")[0]).toBe("Beat One"); // "beats" sorts first
    expect(order("artist")[0]).toBe("Dust & Wind"); // Ann first (by sort name), then Bo only credited second
    expect(order("year")[0]).toMatch(/Café|O.Reilly/); // 1999
    expect(order("year", "desc")[0]).toMatch(/Beat/); // 2010
    expect(order("year").at(-1)).toBe("Solo"); // null year always last
    expect(order("added", "desc")[0]).toBe("Solo");
    expect(order("added", "asc")[0]).toMatch(/Café|O'Reilly/);
    expect(order("plays", "desc").slice(0, 2)).toEqual(["Solo", "Beat One"]);
    expect(order("lastPlayed", "desc").slice(0, 2)).toEqual(["Solo", "Beat One"]);
    expect(order("lastPlayed", "desc").at(-1)).not.toBe("Solo");
    expect(order("liked", "desc").slice(0, 2)).toEqual(["Dust & Wind", "Café Ünï"]);
    // random is a deterministic permutation for a given seed; another seed gives another one
    const r1 = order("random");
    expect(order("random")).toEqual(r1);
    expect([...r1].sort()).toEqual(ALL_TITLES);
    const other = (seed: number) => {
      const c = compile(
        { match: "all", rules: [any], sort: { field: "random", order: "asc" }, limit: 100 },
        s.scope,
        s.a,
        NOW0,
        seed,
      );
      return s.env.opened.db.all<{ id: string }>(bind(c.sql, c.params)).map((r) => r.id);
    };
    expect(other(1)).not.toEqual(other(2));
    // the limit is a bound parameter and caps the rows, the count ignores it
    const lim = s.run({ rules: [any], limit: 3 });
    expect(lim.ids).toHaveLength(3);
    expect(lim.total).toBe(7);
  });

  it("never concatenates a value into SQL, and hostile values stay inert (HARD RULE 2)", async () => {
    const s = await setup();
    const tracksBefore = count(s.env, "tracks");
    const hostile = [
      "'",
      '"',
      "'; DROP TABLE tracks; --",
      "' OR '1'='1",
      "%",
      "_",
      "\\",
      "\\%",
      "100%",
      "Pure_Gold",
      "-- ",
      ";",
      "é",
      "日本語🎵",
      "\u0000",
      "a".repeat(10_000),
      "%".repeat(1000),
      "?",
      "{{x}}",
    ];
    const textFields = ["genre", "artist", "albumArtist", "album", "title"] as const;
    const ops = ["is", "isNot", "contains", "notContains"] as const;
    const everything = s.run({ rules: [{ field: "durationSec", op: "gt", value: 0 }] }).ids;
    for (const field of textFields) {
      for (const value of hostile) {
        const results = new Map<string, string[]>();
        for (const op of ops) {
          const r = s.run({ rules: [{ field, op, value } as SmartRule] });
          // the text carries no value, only placeholders; counts agree
          if (value.length > 3) expect(r.c.sql).not.toContain(value.slice(0, 20));
          expect(r.c.sql).not.toMatch(/DROP|OR '1'/);
          expect(r.c.sql.split("?").length - 1).toBe(r.c.params.length);
          expect(r.c.countSql.split("?").length - 1).toBe(r.c.countParams.length);
          for (const id of r.ids) expect(everything).toContain(id); // only reachable, visible tracks
          results.set(op, r.ids);
        }
        const partition = (yes: string, no: string) => {
          const a = results.get(yes) ?? [];
          const b = results.get(no) ?? [];
          expect(
            a.filter((x) => b.includes(x)),
            `${field} ${yes}/${no} overlap for ${value.slice(0, 12)}`,
          ).toEqual([]);
          expect(
            [...a, ...b].sort(),
            `${field} ${yes}/${no} partition for ${value.slice(0, 12)}`,
          ).toEqual([...everything].sort());
        };
        partition("is", "isNot");
        partition("contains", "notContains");
      }
    }
    // LIKE metacharacters are literal: "%" matches only the title that has one, "_" only the one with "_".
    const titles = (op: "contains", value: string) =>
      s.run({ rules: [{ field: "title", op, value }] }).titles;
    expect(titles("contains", "%")).toEqual(["100% Pure_Gold"]);
    expect(titles("contains", "_")).toEqual(["100% Pure_Gold"]);
    expect(titles("contains", "\\")).toEqual([]);
    expect(titles("contains", "O'Reilly; DROP")).toEqual(["O'Reilly; DROP TABLE tracks; --"]);
    expect(titles("contains", "x_")).toEqual([]);
    expect(titles("contains", "e_")).toEqual(["100% Pure_Gold"]); // a literal underscore, not a wildcard
    expect(escapeLike("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
    // numbers and days at their extremes
    for (const value of [Number.MAX_SAFE_INTEGER, -1, 0, 0.5, 1e308, -1e308])
      for (const op of ["eq", "lt", "gt"] as const)
        for (const field of ["year", "plays", "durationSec"] as const)
          expect(() => s.run({ rules: [{ field, op, value }] })).not.toThrow();
    // an unknown field, operator or sort throws a validation error, never reaches SQL
    const evil = (rule: unknown) => () => s.run({ rules: [rule as SmartRule] });
    expect(evil({ field: "title; DROP TABLE tracks", op: "is", value: "x" })).toThrow(
      /invalid rule/,
    );
    expect(evil({ field: "title", op: "is; --", value: "x" })).toThrow(/invalid rule/);
    expect(evil({ field: "year", op: "between", value: 3 })).toThrow(/invalid rule/);
    expect(evil({ field: "added", op: "inLastDays", value: 0 })).toThrow(/invalid rule/);
    expect(evil({ field: "added", op: "inLastDays", value: 1e9 })).toThrow(/invalid rule/);
    expect(() =>
      compile(
        {
          match: "all",
          rules: [{ field: "title", op: "is", value: "x" }],
          sort: { field: "x; DROP" as never, order: "asc" },
          limit: 5,
        },
        s.scope,
        s.a,
        NOW0,
      ),
    ).toThrow(/invalid rule/);
    expect(() =>
      compile(
        {
          match: "all",
          rules: [{ field: "title", op: "is", value: "x" }],
          sort: { field: "title", order: "asc; --" as never },
          limit: 5,
        },
        s.scope,
        s.a,
        NOW0,
      ),
    ).toThrow(/invalid rule/);
    expect(() =>
      compile(
        {
          match: "x OR 1=1" as never,
          rules: [{ field: "title", op: "is", value: "x" }],
          sort: { field: "title", order: "asc" },
          limit: 5,
        },
        s.scope,
        s.a,
        NOW0,
      ),
    ).toThrow(/invalid rule/);
    expect(count(s.env, "tracks")).toBe(tracksBefore);
  });

  it("an empty scope matches nothing", async () => {
    const s = await setup();
    const c = compile(
      {
        match: "all",
        rules: [{ field: "title", op: "contains", value: "" }],
        sort: { field: "title", order: "asc" },
        limit: 10,
      },
      scopeOf(),
      s.a,
      NOW0,
    );
    expect(s.env.opened.db.all(bind(c.sql, c.params))).toEqual([]);
    void sql;
  });
});
