import { describe, expect, it } from "vitest";
import {
  ConsecutiveFailures,
  MinIntervalLimiter,
  retryAfterMs,
} from "../../src/lib/ratelimit-min-interval.js";
import {
  acceptCandidates,
  creditName,
  luceneEscape,
  type MbRelease,
  mapPrimaryType,
  planFill,
  releaseQuery,
  releaseTrackCount,
} from "../../src/scan/musicbrainz.js";

const REL = "11111111-1111-4111-8111-111111111111";
const RG = "22222222-2222-4222-8222-222222222222";
const ARTIST = "33333333-3333-4333-8333-333333333333";

describe("Lucene escaping", () => {
  it("escapes every special character with a backslash", () => {
    for (const c of [
      "+",
      "-",
      "!",
      "(",
      ")",
      "{",
      "}",
      "[",
      "]",
      "^",
      '"',
      "~",
      "*",
      "?",
      ":",
      "\\",
      "/",
    ])
      expect(luceneEscape(`a${c}b`)).toBe(`a\\${c}b`);
    expect(luceneEscape("a&&b")).toBe("a\\&\\&b");
    expect(luceneEscape("a||b")).toBe("a\\|\\|b");
  });
  it("leaves plain text alone and handles an injection attempt as data", () => {
    expect(luceneEscape("Plain Title 2")).toBe("Plain Title 2");
    expect(luceneEscape('x" OR artist:*')).toBe('x\\" OR artist\\:\\*');
  });
  it("releaseQuery quotes and escapes title and artist", () => {
    expect(releaseQuery('The "Wall"', "AC/DC")).toBe(
      'release:"The \\"Wall\\"" AND artist:"AC\\/DC"',
    );
    expect(releaseQuery("Title", null)).toBe('release:"Title"');
  });
});

const album = { title: "The Wall", artist: "Pink Floyd", compilation: false, trackCount: 26 };
const cand = (over: Partial<MbRelease> = {}): MbRelease => ({
  id: "rel-1",
  score: 100,
  title: "The Wall",
  "artist-credit": [{ name: "Pink Floyd", artist: { id: "a1", name: "Pink Floyd" } }],
  "track-count": 26,
  "release-group": { id: "rg-1", "primary-type": "Album" },
  ...over,
});

describe("acceptCandidates", () => {
  it("accepts a clean match", () => {
    const r = acceptCandidates(album, [cand()]);
    expect(r.status).toBe("match");
    expect(r.status === "match" && r.release.id).toBe("rel-1");
  });
  it("returns none for no results", () => {
    expect(acceptCandidates(album, []).status).toBe("none");
  });
  it("score must be at least 95", () => {
    expect(acceptCandidates(album, [cand({ score: 95 })]).status).toBe("match");
    expect(acceptCandidates(album, [cand({ score: 94 })]).status).toBe("none");
    expect(acceptCandidates(album, [cand({ score: undefined })]).status).toBe("none");
  });
  it("title must equal the album title after normalisation", () => {
    expect(acceptCandidates(album, [cand({ title: "THE  WALL" })]).status).toBe("match");
    expect(acceptCandidates(album, [cand({ title: "The Wall (Deluxe)" })]).status).toBe("none");
    expect(acceptCandidates(album, [cand({ title: "Wall" })]).status).toBe("none");
  });
  it("artist credit must equal the album artist unless the album is a compilation", () => {
    const other = cand({ "artist-credit": [{ name: "Someone Else" }] });
    expect(acceptCandidates(album, [other]).status).toBe("none");
    expect(acceptCandidates({ ...album, compilation: true }, [other]).status).toBe("match");
  });
  it("artist match is normalised and accepts a joined credit or one of its names", () => {
    const joined = cand({
      "artist-credit": [{ name: "Pink", joinphrase: " " }, { name: "Floyd" }],
    });
    expect(acceptCandidates(album, [joined]).status).toBe("match");
    const feat = cand({
      "artist-credit": [{ name: "Pink Floyd", joinphrase: " feat. " }, { name: "Guest" }],
    });
    expect(acceptCandidates(album, [feat]).status).toBe("match");
    const accent = cand({ "artist-credit": [{ name: "PINK FLOYD" }] });
    expect(acceptCandidates(album, [accent]).status).toBe("match");
    expect(acceptCandidates(album, [cand({ "artist-credit": [] })]).status).toBe("none");
  });
  it("a release shorter than the album (by more than 2) is never it; longer ones are", () => {
    for (const n of [24, 25, 26, 27, 28, 29, 40])
      expect(acceptCandidates(album, [cand({ "track-count": n })]).status).toBe("match");
    for (const n of [23, 1])
      expect(acceptCandidates(album, [cand({ "track-count": n })]).status).toBe("none");
  });
  it("a partial album (one track of a bigger record) matches the record", () => {
    const one = { ...album, title: "21", artist: "Adele", trackCount: 1 };
    const ed = (id: string, n: number) =>
      cand({ id, title: "21", "artist-credit": [{ name: "Adele" }], "track-count": n });
    const r = acceptCandidates(one, [ed("r1", 14), ed("r2", 11), ed("r3", 15)]);
    expect(r.status === "match" && r.release.id).toBe("r1");
  });
  it("a close track count wins over longer releases of another group", () => {
    const one = { ...album, title: "Sun", artist: "X", trackCount: 1 };
    const single = cand({
      id: "s",
      title: "Sun",
      "artist-credit": [{ name: "X" }],
      "track-count": 1,
      "release-group": { id: "rg-s", "primary-type": "Single" },
    });
    const lp = cand({
      id: "a",
      title: "Sun",
      "artist-credit": [{ name: "X" }],
      "track-count": 12,
      "release-group": { id: "rg-a", "primary-type": "Album" },
    });
    const r = acceptCandidates(one, [lp, single]);
    expect(r.status === "match" && r.release.id).toBe("s");
  });
  it("with only longer releases of several groups, a single Album group wins, else ambiguous", () => {
    const part = { ...album, title: "Sun", artist: "X", trackCount: 2 };
    const mk = (id: string, rg: string, type: string, n: number) =>
      cand({
        id,
        title: "Sun",
        "artist-credit": [{ name: "X" }],
        "track-count": n,
        "release-group": { id: rg, "primary-type": type },
      });
    const r = acceptCandidates(part, [mk("e", "rg-e", "EP", 6), mk("a", "rg-a", "Album", 12)]);
    expect(r.status === "match" && r.release.id).toBe("a");
    expect(
      acceptCandidates(part, [mk("a1", "rg-1", "Album", 10), mk("a2", "rg-2", "Album", 12)]).status,
    ).toBe("ambiguous");
  });
  it("track count falls back to the sum of media, and unknown counts do not reject", () => {
    const media = cand({
      "track-count": undefined,
      media: [{ "track-count": 13 }, { "track-count": 13 }],
    });
    expect(releaseTrackCount(media)).toBe(26);
    expect(acceptCandidates(album, [media]).status).toBe("match");
    const unknown = cand({ "track-count": undefined });
    expect(releaseTrackCount(unknown)).toBeNull();
    expect(acceptCandidates(album, [unknown]).status).toBe("match");
    expect(
      acceptCandidates(album, [cand({ "track-count": undefined, media: [{ "track-count": 5 }] })])
        .status,
    ).toBe("none");
  });
  it("two acceptable candidates of the same release group are fine (first wins)", () => {
    const r = acceptCandidates(album, [cand({ id: "r1" }), cand({ id: "r2" })]);
    expect(r.status === "match" && r.release.id).toBe("r1");
  });
  it("two acceptable candidates of different release groups are ambiguous", () => {
    const r = acceptCandidates(album, [
      cand({ id: "r1", "release-group": { id: "rg-1" } }),
      cand({ id: "r2", "release-group": { id: "rg-2" } }),
    ]);
    expect(r.status).toBe("ambiguous");
  });
  it("candidates without release groups are distinct by release id", () => {
    const a = cand({ id: "r1" });
    const b = cand({ id: "r2" });
    delete a["release-group"];
    delete b["release-group"];
    expect(acceptCandidates(album, [a, b]).status).toBe("ambiguous");
  });
  it("an unacceptable second candidate does not cause ambiguity", () => {
    const r = acceptCandidates(album, [
      cand({ id: "r1" }),
      cand({ id: "r2", score: 80, "release-group": { id: "rg-2" } }),
    ]);
    expect(r.status).toBe("match");
  });
  it("creditName joins names with their join phrases", () => {
    expect(creditName([{ name: "A", joinphrase: " & " }, { artist: { name: "B" } }])).toBe("A & B");
    expect(creditName(undefined)).toBe("");
  });
});

describe("mapPrimaryType", () => {
  it("maps Album, Single and EP", () => {
    expect(mapPrimaryType("Album")).toBe("album");
    expect(mapPrimaryType("Single")).toBe("single");
    expect(mapPrimaryType("EP")).toBe("ep");
  });
  it("maps everything else to other and nothing to null", () => {
    expect(mapPrimaryType("Broadcast")).toBe("other");
    expect(mapPrimaryType("Other")).toBe("other");
    expect(mapPrimaryType(null)).toBeNull();
    expect(mapPrimaryType(undefined)).toBeNull();
    expect(mapPrimaryType("")).toBeNull();
  });
});

describe("planFill (fills gaps only)", () => {
  const empty = {
    year: null,
    type: null,
    mbidRelease: null,
    mbidReleaseGroup: null,
    artistName: "Pink Floyd",
    artistMbid: null,
  };
  const matched = {
    releaseId: REL,
    releaseGroupId: RG,
    primaryType: "Album",
    year: 1979,
    credit: [{ name: "Pink Floyd", artist: { id: ARTIST, name: "Pink Floyd" } }],
  };

  it("fills every empty field", () => {
    expect(planFill(empty, matched)).toEqual({
      year: 1979,
      type: "album",
      mbidRelease: REL,
      mbidReleaseGroup: RG,
      artistMbid: ARTIST,
    });
  });
  it("fills nothing when everything is already set", () => {
    expect(
      planFill(
        {
          year: 1980,
          type: "ep",
          mbidRelease: "mine",
          mbidReleaseGroup: "mine-rg",
          artistName: "Pink Floyd",
          artistMbid: "mine-artist",
        },
        matched,
      ),
    ).toEqual({});
  });
  it("each field is independent", () => {
    expect(planFill({ ...empty, year: 2001, type: "single" }, matched)).toEqual({
      mbidRelease: REL,
      mbidReleaseGroup: RG,
      artistMbid: ARTIST,
    });
    expect(planFill({ ...empty, mbidRelease: "x" }, matched).mbidRelease).toBeUndefined();
    expect(planFill({ ...empty, mbidRelease: "x" }, matched).mbidReleaseGroup).toBe(RG);
  });
  it("skips fields the match does not know", () => {
    expect(
      planFill(empty, {
        releaseId: null,
        releaseGroupId: null,
        primaryType: null,
        year: null,
        credit: null,
      }),
    ).toEqual({});
  });
  it("maps a non-core primary type to other", () => {
    expect(planFill(empty, { ...matched, primaryType: "Broadcast" }).type).toBe("other");
  });
  it("artist mbid only when the credit has exactly one artist with the same normalised name", () => {
    expect(
      planFill(empty, {
        ...matched,
        credit: [
          { name: "Pink Floyd", artist: { id: "a", name: "Pink Floyd" }, joinphrase: " & " },
          { name: "Guest", artist: { id: "b", name: "Guest" } },
        ],
      }).artistMbid,
    ).toBeUndefined();
    expect(
      planFill(empty, { ...matched, credit: [{ artist: { id: "a", name: "Someone Else" } }] })
        .artistMbid,
    ).toBeUndefined();
    expect(planFill({ ...empty, artistName: "PINK  floyd" }, matched).artistMbid).toBe(ARTIST);
    expect(
      planFill(empty, { ...matched, credit: [{ name: "Pink Floyd" }] }).artistMbid,
    ).toBeUndefined();
  });
});

describe("MinIntervalLimiter", () => {
  /** Fake time: sleeping advances the clock. */
  function fake() {
    const clock = { t: 1_000_000 };
    const sleeps: number[] = [];
    return {
      clock,
      sleeps,
      opts: {
        now: () => clock.t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock.t += ms;
        },
      },
    };
  }

  it("the first call starts at once, later calls are at least minMs apart", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    const starts: number[] = [];
    for (let i = 0; i < 4; i++) {
      await lim.acquire();
      starts.push(f.clock.t);
    }
    expect(f.sleeps[0]).toBe(1100);
    expect(f.sleeps).toHaveLength(3);
    for (let i = 1; i < starts.length; i++)
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(1100);
  });

  it("does not sleep when enough time has already passed", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    await lim.acquire();
    f.clock.t += 5000;
    await lim.acquire();
    expect(f.sleeps).toEqual([]);
  });

  it("only sleeps for the remaining time", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    await lim.acquire();
    f.clock.t += 400;
    await lim.acquire();
    expect(f.sleeps).toEqual([700]);
  });

  it("serialises concurrent callers in order, each 1100 ms after the previous", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    const order: number[] = [];
    const starts: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map(async (i) => {
        await lim.acquire();
        order.push(i);
        starts.push(f.clock.t);
      }),
    );
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (let i = 1; i < starts.length; i++)
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(1100);
  });

  it("never lets two callers run their sleep at the same time", async () => {
    let inSleep = 0;
    let maxInSleep = 0;
    const clock = { t: 0 };
    const lim = new MinIntervalLimiter({
      minMs: 1100,
      now: () => clock.t,
      sleep: async (ms) => {
        inSleep++;
        maxInSleep = Math.max(maxInSleep, inSleep);
        await Promise.resolve();
        clock.t += ms;
        inSleep--;
      },
    });
    await Promise.all([lim.acquire(), lim.acquire(), lim.acquire()]);
    expect(maxInSleep).toBe(1);
  });

  it("penalize delays the next start by the given time", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    await lim.acquire();
    lim.penalize(30_000);
    const before = f.clock.t;
    await lim.acquire();
    expect(f.clock.t - before).toBe(30_000);
  });

  it("penalize never shortens an existing wait", async () => {
    const f = fake();
    const lim = new MinIntervalLimiter({ minMs: 1100, ...f.opts });
    await lim.acquire();
    lim.penalize(10);
    const before = f.clock.t;
    await lim.acquire();
    expect(f.clock.t - before).toBe(1100);
  });

  it("a rejecting sleep does not wedge the queue", async () => {
    const clock = { t: 0 };
    let fail = true;
    const lim = new MinIntervalLimiter({
      minMs: 100,
      now: () => clock.t,
      sleep: async (ms) => {
        if (fail) {
          fail = false;
          throw new Error("boom");
        }
        clock.t += ms;
      },
    });
    await lim.acquire();
    await expect(lim.acquire()).rejects.toThrow("boom");
    await expect(lim.acquire()).resolves.toBeUndefined();
  });
});

describe("retryAfterMs", () => {
  it("seconds become milliseconds", () => {
    expect(retryAfterMs("5", 0)).toBe(5000);
    expect(retryAfterMs("0", 0)).toBe(0);
  });
  it("defaults to 30 s when absent or unusable", () => {
    expect(retryAfterMs(null, 0)).toBe(30_000);
    expect(retryAfterMs(undefined, 0)).toBe(30_000);
    expect(retryAfterMs("", 0)).toBe(30_000);
    expect(retryAfterMs("soon", 0)).toBe(30_000);
    expect(retryAfterMs(null, 0, 5000)).toBe(5000);
  });
  it("accepts an HTTP date, never negative", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryAfterMs("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60_000);
    expect(retryAfterMs("Wed, 31 Dec 2025 23:00:00 GMT", now)).toBe(0);
  });
  it("is capped at one hour", () => {
    expect(retryAfterMs("999999", 0)).toBe(3_600_000);
    expect(retryAfterMs("Fri, 01 Jan 2100 00:00:00 GMT", 0)).toBe(3_600_000);
  });
  it("a negative number is not a delay", () => {
    expect(retryAfterMs("-5", 0)).toBe(30_000);
  });
});

describe("ConsecutiveFailures (circuit breaker)", () => {
  it("trips after three failures in a row", () => {
    const c = new ConsecutiveFailures();
    c.failure();
    c.failure();
    expect(c.tripped).toBe(false);
    c.failure();
    expect(c.tripped).toBe(true);
  });
  it("a success resets the count", () => {
    const c = new ConsecutiveFailures();
    c.failure();
    c.failure();
    c.success();
    c.failure();
    c.failure();
    expect(c.tripped).toBe(false);
  });
  it("honours a custom maximum", () => {
    const c = new ConsecutiveFailures(1);
    c.failure();
    expect(c.tripped).toBe(true);
  });
});
