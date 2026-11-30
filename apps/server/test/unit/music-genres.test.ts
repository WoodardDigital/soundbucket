import { describe, expect, it } from "vitest";
import {
  ID3V1_GENRES,
  MAX_GENRE_LENGTH,
  MAX_GENRES_PER_TRACK,
  mbGenreDisplay,
  parseGenres,
  pickMbGenres,
} from "../../src/scan/music-genres.js";
import { normalizeTags } from "../../src/scan/music-tags.js";

describe("mbGenreDisplay", () => {
  it.each([
    ["rock", "Rock"],
    ["progressive rock", "Progressive Rock"],
    ["post-punk", "Post-Punk"],
    ["rhythm and blues", "Rhythm and Blues"],
    ["rock n roll", "Rock n Roll"],
    ["music of india", "Music of India"],
    ["and the band", "And The Band"],
    ["r&b", "R&B"],
    ["edm", "EDM"],
    ["idm", "IDM"],
    ["uk garage", "UK Garage"],
    ["us folk", "US Folk"],
    ["ebm", "EBM"],
    ["dnb", "DnB"],
    ["j-pop", "J-Pop"],
    ["k-pop", "K-Pop"],
    ["lo-fi", "Lo-Fi"],
    ["lo-fi hip hop", "Lo-Fi Hip Hop"],
    ["hip hop", "Hip Hop"],
    ["ccm", "CCM"],
    ["  dark   ambient ", "Dark Ambient"],
  ])("%s -> %s", (input, out) => {
    expect(mbGenreDisplay(input)).toBe(out);
  });
});

describe("pickMbGenres", () => {
  it("sorts by count then name, drops count < 1, keeps five, and display-cases", () => {
    expect(
      pickMbGenres([
        { name: "zeta", count: 3 },
        { name: "alpha", count: 3 },
        { name: "r&b", count: 9 },
        { name: "none", count: 0 },
        { name: "b", count: 1 },
        { name: "c", count: 2 },
        { name: "d", count: 2 },
      ]),
    ).toEqual(["R&B", "Alpha", "Zeta", "C", "D"]);
  });

  it("ignores junk and applies the genre length limit", () => {
    expect(pickMbGenres(null)).toEqual([]);
    expect(pickMbGenres([{ name: 5, count: 1 }, { name: "x" }, null])).toEqual([]);
    const long = pickMbGenres([{ name: "a".repeat(200), count: 1 }]);
    expect(long[0]).toHaveLength(MAX_GENRE_LENGTH);
  });
});

describe("parseGenres", () => {
  it("keeps one plain genre and tidies whitespace", () => {
    expect(parseGenres("Rock")).toEqual(["Rock"]);
    expect(parseGenres("  Hip   Hop \t")).toEqual(["Hip Hop"]);
    expect(parseGenres("")).toEqual([]);
    expect(parseGenres(null)).toEqual([]);
    expect(parseGenres(undefined)).toEqual([]);
  });

  it("splits on ; and NUL always", () => {
    expect(parseGenres("Rock; Pop")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("Rock\u0000Pop\u0000")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("Ab;Cd")).toEqual(["Ab", "Cd"]);
  });

  it("splits / and , only when clearly a list", () => {
    expect(parseGenres("Rock/Pop")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("Rock / Pop")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("Rock, Pop")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("Rock,Pop,Jazz")).toEqual(["Rock", "Pop", "Jazz"]);
    expect(parseGenres("R&B/Soul")).toEqual(["R&B", "Soul"]);
    // Short parts, ampersand lists and placeholders stay whole or go.
    expect(parseGenres("AC/DC")).toEqual(["AC/DC"]);
    expect(parseGenres("N/A")).toEqual([]);
    expect(parseGenres("Folk, World, & Country")).toEqual(["Folk, World, & Country"]);
    expect(parseGenres("Rock, and Roll")).toEqual(["Rock, and Roll"]);
    // `&` and `+` never split.
    expect(parseGenres("Drum & Bass")).toEqual(["Drum & Bass"]);
    expect(parseGenres("R&B")).toEqual(["R&B"]);
    expect(parseGenres("Jazz+Funk")).toEqual(["Jazz+Funk"]);
    expect(parseGenres("Drum & Bass; Rock/Pop")).toEqual(["Drum & Bass", "Rock", "Pop"]);
  });

  it("reads ID3v1 numbers in every spelling and drops unknown ones", () => {
    expect(parseGenres("17")).toEqual(["Rock"]);
    expect(parseGenres("(17)")).toEqual(["Rock"]);
    expect(parseGenres("(17)(13)")).toEqual(["Rock", "Pop"]);
    expect(parseGenres("(0)")).toEqual(["Blues"]);
    expect(parseGenres("(4)Eurodisco")).toEqual(["Eurodisco"]);
    expect(parseGenres("17; 14")).toEqual(["Rock", "R&B"]);
    expect(parseGenres("17/Pop")).toEqual(["Rock", "Pop"]);
    // ID3 names that contain a separator stay whole.
    expect(parseGenres("(62)")).toEqual(["Pop/Funk"]);
    expect(parseGenres("(255)")).toEqual([]);
    expect(parseGenres("200")).toEqual([]);
    expect(parseGenres("(RX)")).toEqual([]);
    expect(parseGenres("(CR)")).toEqual([]);
    expect(ID3V1_GENRES[17]).toBe("Rock");
    expect(ID3V1_GENRES[125]).toBe("Dance Hall");
    expect(ID3V1_GENRES).toHaveLength(126);
  });

  it("drops placeholders and junk", () => {
    for (const junk of [
      "Unknown",
      "unknown",
      "None",
      "n/a",
      "Other",
      "undefined",
      "  ",
      ";;",
      "()",
    ])
      expect(parseGenres(junk), junk).toEqual([]);
    expect(parseGenres("Unknown; Rock")).toEqual(["Rock"]);
  });

  it("drops duplicates ignoring case and accents, keeping the first spelling", () => {
    expect(parseGenres("Rock; rock; ROCK")).toEqual(["Rock"]);
    expect(parseGenres("Café Jazz; cafe jazz")).toEqual(["Café Jazz"]);
    expect(parseGenres("17; Rock")).toEqual(["Rock"]);
  });

  it("caps the length of a name and the number of genres", () => {
    const long = "x".repeat(500);
    expect(parseGenres(long)[0]).toHaveLength(MAX_GENRE_LENGTH);
    const many = Array.from({ length: 30 }, (_, i) => `Genre ${i}`).join(";");
    expect(parseGenres(many)).toHaveLength(MAX_GENRES_PER_TRACK);
    // A hostile megabyte tag is cut before any splitting.
    expect(parseGenres(`${"a;".repeat(500_000)}`).length).toBeLessThanOrEqual(MAX_GENRES_PER_TRACK);
  });
});

describe("normalizeTags genres", () => {
  it("reads the genre tag under its usual spellings", () => {
    expect(normalizeTags({ genre: "Rock;Pop" }).genres).toEqual(["Rock", "Pop"]);
    expect(normalizeTags({ GENRE: "(17)" }).genres).toEqual(["Rock"]);
    expect(normalizeTags({ "txxx:genre": "Jazz" }).genres).toEqual(["Jazz"]);
    expect(normalizeTags({ genres: "Folk" }).genres).toEqual(["Folk"]);
    expect(normalizeTags({ genre: "Rock\u0000Pop" }).genres).toEqual(["Rock", "Pop"]);
  });

  it("has none when the tag is absent, blank or junk", () => {
    expect(normalizeTags({}).genres).toEqual([]);
    expect(normalizeTags({ genre: "   " }).genres).toEqual([]);
    expect(normalizeTags({ genre: "(255)" }).genres).toEqual([]);
    // A blank preferred alias falls through to the next.
    expect(normalizeTags({ genre: " ", genres: "Soul" }).genres).toEqual(["Soul"]);
  });
});
