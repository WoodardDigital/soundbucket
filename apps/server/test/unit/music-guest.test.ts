import { describe, expect, it } from "vitest";
import {
  type GuestCandidate,
  planGuestFolds,
  splitGuestCredit,
} from "../../src/scan/music-guest.js";

let n = 0;
const c = (
  title: string,
  albumArtist: string,
  over: Partial<GuestCandidate> = {},
): GuestCandidate => ({
  itemId: `i${++n}`,
  title,
  albumArtist,
  compilation: false,
  ownTracks: 1,
  ...over,
});
const named = (plan: Map<string, string>, all: GuestCandidate[]) =>
  [...plan].map(([g, m]) => [
    all.find((x) => x.itemId === g)?.albumArtist,
    all.find((x) => x.itemId === m)?.albumArtist,
  ]);

describe("splitGuestCredit", () => {
  it("splits on commas, full-width commas, feat. and ;", () => {
    expect(splitGuestCredit("The Piano Guys, Lexi Walker")).toEqual([
      "The Piano Guys",
      "Lexi Walker",
    ]);
    expect(splitGuestCredit("John Brack， Jeff Turner")).toEqual(["John Brack", "Jeff Turner"]);
    expect(splitGuestCredit("A feat. B")).toEqual(["A", "B"]);
    expect(splitGuestCredit("A; B")).toEqual(["A", "B"]);
  });
  it("dedupes repeated guests and keeps & and 'and' whole", () => {
    expect(splitGuestCredit("The Piano Guys, Sarah Schmidt, Sarah Schmidt")).toEqual([
      "The Piano Guys",
      "Sarah Schmidt",
    ]);
    expect(splitGuestCredit("Simon & Garfunkel")).toEqual(["Simon & Garfunkel"]);
    expect(splitGuestCredit("John Brack and Jeff Turner")).toEqual(["John Brack and Jeff Turner"]);
  });
  it("never splits a name known to be whole", () => {
    expect(splitGuestCredit("Crosby, Stills & Nash", new Set(["crosby, stills & nash"]))).toEqual([
      "Crosby, Stills & Nash",
    ]);
  });
});

describe("planGuestFolds", () => {
  it("folds every guest album into the main album of the same title", () => {
    const all = [
      c("Christmas Together", "The Piano Guys", { ownTracks: 7 }),
      c("Christmas Together", "The Piano Guys, Lexi Walker"),
      c("Christmas Together", "The Piano Guys, Plácido Domingo"),
      c("Christmas Together", "The Piano Guys, David Archuleta, Peter Hollens"),
      c("A Family Christmas", "The Piano Guys", { ownTracks: 10 }),
      c("A Family Christmas", "The Piano Guys, Sarah Schmidt, Sarah Schmidt"),
      c("Christmas Extraordinaire", "Mannheim Steamroller", { ownTracks: 11 }),
      c("Christmas Extraordinaire", "Mannheim Steamroller, Johnny Mathis"),
    ];
    const plan = planGuestFolds(all);
    expect(plan.size).toBe(5);
    expect(named(plan, all).every(([g, m]) => g !== m && m !== undefined)).toBe(true);
    for (const [g, m] of plan) {
      expect(all.find((x) => x.itemId === g)?.title).toBe(all.find((x) => x.itemId === m)?.title);
    }
  });

  it("matches titles and names case/diacritic-insensitively", () => {
    const all = [c("Noël", "Beyoncé", { ownTracks: 5 }), c("noel", "beyonce, Jay")];
    expect(planGuestFolds(all).size).toBe(1);
  });

  it("does not merge different titles", () => {
    const all = [
      c("A Skaggs Family Christmas", "Skaggs Family"),
      c("A Skaggs Family Christmas, Vol. 2", "Ricky Skaggs"),
      c("Christmas Masters", "John Brack and Jeff Turner"),
      c("Christmas with Us", "John Brack， Jeff Turner"),
    ];
    expect(planGuestFolds(all).size).toBe(0);
  });

  it("does not merge without a main album of that artist and title", () => {
    expect(
      planGuestFolds([
        c("Christmas", "Mannheim Steamroller, Louis Davis Jr"),
        c("Christmas", "Other"),
      ]).size,
    ).toBe(0);
  });

  it("needs a visible main album, never folds into another guest album", () => {
    const gone = [c("T", "A", { ownTracks: 0 }), c("T", "A, B")];
    expect(planGuestFolds(gone).size).toBe(0);
    const chain = [c("T", "A, B"), c("T", "A, C")];
    expect(planGuestFolds(chain).size).toBe(0);
  });

  it("leaves compilations and Various Artists alone", () => {
    expect(
      planGuestFolds([
        c("Hits", "Various Artists", { ownTracks: 9 }),
        c("Hits", "Various Artists, Someone"),
        c("Hits", "A", { compilation: true }),
        c("Hits", "A, B", { compilation: true }),
      ]).size,
    ).toBe(0);
    const main = c("Hits", "A", { compilation: true });
    expect(planGuestFolds([main, c("Hits", "A, B")]).size).toBe(0);
  });

  it("keeps a combined name that several albums carry whole", () => {
    const all = [
      c("Deja Vu", "Crosby", { ownTracks: 4 }),
      c("Deja Vu", "Crosby, Stills & Nash"),
      c("Daylight Again", "Crosby, Stills & Nash"),
      c("CSN", "Crosby, Stills & Nash"),
    ];
    expect(planGuestFolds(all).size).toBe(0);
  });

  it("picks the largest main album when several match", () => {
    const small = c("T", "A", { ownTracks: 2 });
    const big = c("T", "A", { ownTracks: 8 });
    const guest = c("T", "A, B");
    expect(planGuestFolds([small, big, guest]).get(guest.itemId)).toBe(big.itemId);
  });
});
