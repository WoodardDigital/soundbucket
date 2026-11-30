import { describe, expect, it } from "vitest";
import {
  discFolderNumber,
  normName,
  parseAlbumFolder,
  parseTrackName,
} from "../../src/scan/music-names.js";

describe("normName", () => {
  it("lower-cases, folds diacritics and collapses whitespace", () => {
    expect(normName("  Beyoncé   KNOWLES ")).toBe("beyonce knowles");
    expect(normName("Sigur Rós")).toBe("sigur ros");
  });
});

describe("discFolderNumber", () => {
  it("accepts cd, disc and disk spellings", () => {
    expect(discFolderNumber("CD1")).toBe(1);
    expect(discFolderNumber("cd 2")).toBe(2);
    expect(discFolderNumber("Disc 2")).toBe(2);
    expect(discFolderNumber("DISK_03")).toBe(3);
    expect(discFolderNumber("disc-10")).toBe(10);
    expect(discFolderNumber("Disc.4")).toBe(4);
  });
  it("rejects extra words, part, zero and unrelated names", () => {
    expect(discFolderNumber("CD1 - Live")).toBeNull();
    expect(discFolderNumber("Part 1")).toBeNull();
    expect(discFolderNumber("Disc 0")).toBeNull();
    expect(discFolderNumber("Disc")).toBeNull();
    expect(discFolderNumber("Discography 1")).toBeNull();
    expect(discFolderNumber("Album")).toBeNull();
  });
});

describe("parseAlbumFolder", () => {
  it("leading year forms", () => {
    expect(parseAlbumFolder("(2019) Album", null)).toEqual({ title: "Album", year: 2019 });
    expect(parseAlbumFolder("[2019] Album", null)).toEqual({ title: "Album", year: 2019 });
    expect(parseAlbumFolder("2019 - Album", null)).toEqual({ title: "Album", year: 2019 });
    expect(parseAlbumFolder("1999 – Album", null)).toEqual({ title: "Album", year: 1999 });
  });
  it("trailing year forms", () => {
    expect(parseAlbumFolder("Album (2019)", null)).toEqual({ title: "Album", year: 2019 });
    expect(parseAlbumFolder("Album [2019]", null)).toEqual({ title: "Album", year: 2019 });
  });
  it("keeps edition decorations in the title", () => {
    expect(parseAlbumFolder("Album (Deluxe Edition)", null)).toEqual({
      title: "Album (Deluxe Edition)",
      year: null,
    });
    expect(parseAlbumFolder("(2019) Album (Deluxe Edition)", null)).toEqual({
      title: "Album (Deluxe Edition)",
      year: 2019,
    });
    expect(parseAlbumFolder("Album (Deluxe Edition) [2019]", null)).toEqual({
      title: "Album (Deluxe Edition)",
      year: 2019,
    });
  });
  it("does not treat a bare number or a non-year as a year", () => {
    expect(parseAlbumFolder("1984", null)).toEqual({ title: "1984", year: null });
    expect(parseAlbumFolder("Album (1234)", null)).toEqual({ title: "Album (1234)", year: null });
    expect(parseAlbumFolder("2019 Album", null).year).toBeNull();
  });
  it("strips 'Artist - ' only when it equals the artist hint", () => {
    expect(parseAlbumFolder("Pink Floyd - The Wall", "Pink Floyd")).toEqual({
      title: "The Wall",
      year: null,
    });
    expect(parseAlbumFolder("pink  floyd - The Wall", "Pink Floyd").title).toBe("The Wall");
    expect(parseAlbumFolder("Other - The Wall", "Pink Floyd").title).toBe("Other - The Wall");
    expect(parseAlbumFolder("Pink Floyd - The Wall", null).title).toBe("Pink Floyd - The Wall");
  });
  it("combines year and artist stripping in either order", () => {
    expect(parseAlbumFolder("(1979) Pink Floyd - The Wall", "Pink Floyd")).toEqual({
      title: "The Wall",
      year: 1979,
    });
    expect(parseAlbumFolder("Pink Floyd - (1979) The Wall", "Pink Floyd")).toEqual({
      title: "The Wall",
      year: 1979,
    });
    expect(parseAlbumFolder("Pink Floyd - The Wall (1979)", "Pink Floyd")).toEqual({
      title: "The Wall",
      year: 1979,
    });
  });
  it("never returns an empty title", () => {
    expect(parseAlbumFolder("(2019)", null).title).toBe("(2019)");
  });
});

describe("parseTrackName", () => {
  it.each([
    ["01 - Title", { number: 1, disc: null, title: "Title" }],
    ["01. Title", { number: 1, disc: null, title: "Title" }],
    ["01 Title", { number: 1, disc: null, title: "Title" }],
    ["01_Title", { number: 1, disc: null, title: "Title" }],
    ["7-Title", { number: 7, disc: null, title: "Title" }],
    ["1-03 Title", { number: 3, disc: 1, title: "Title" }],
    ["2.04 - Title", { number: 4, disc: 2, title: "Title" }],
    ["A1 Title", { number: null, disc: null, title: "Title" }],
    ["B2 - Title", { number: null, disc: null, title: "Title" }],
    ["Just a Title", { number: null, disc: null, title: "Just a Title" }],
    ["07", { number: 7, disc: null, title: "07" }],
  ])("%s", (input, expected) => {
    expect(parseTrackName(input)).toEqual(expected);
  });

  it("does not eat a number that is the whole title's start without a separator", () => {
    expect(parseTrackName("1979")).toEqual({ number: null, disc: null, title: "1979" });
    expect(parseTrackName("99 Luftballons")).toMatchObject({ number: 99, title: "Luftballons" });
  });
});
