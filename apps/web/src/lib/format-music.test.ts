import { describe, expect, it } from "vitest";
import {
  albumCount,
  albumTypeWord,
  artistsLine,
  formatAlbumLength,
  formatTrackTime,
  songCount,
  trackCount,
} from "./format";

describe("music formatters", () => {
  it("track time for lists", () => {
    expect(formatTrackTime(187_000)).toBe("3:07");
    expect(formatTrackTime(3_723_000)).toBe("1:02:03");
    expect(formatTrackTime(0)).toBe("0:00");
  });

  it("album and playlist length", () => {
    expect(formatAlbumLength(45_000)).toBe("45 sec");
    expect(formatAlbumLength(47 * 60_000)).toBe("47 min");
    expect(formatAlbumLength(72 * 60_000)).toBe("1 hr 12 min");
    expect(formatAlbumLength(2 * 3_600_000)).toBe("2 hr");
    expect(formatAlbumLength(-5)).toBe("0 sec");
  });

  it("counts are singular for one", () => {
    expect(songCount(1)).toBe("1 song");
    expect(songCount(12)).toBe("12 songs");
    expect(trackCount(1)).toBe("1 track");
    expect(trackCount(9)).toBe("9 tracks");
    expect(albumCount(1)).toBe("1 album");
    expect(albumCount(0)).toBe("0 albums");
  });

  it("type word and artist line", () => {
    expect(albumTypeWord("album")).toBe("Album");
    expect(albumTypeWord("ep")).toBe("EP");
    expect(albumTypeWord("compilation")).toBe("Compilation");
    expect(albumTypeWord("single")).toBe("Single");
    expect(albumTypeWord(null)).toBe("Album");
    expect(artistsLine([{ name: "A" }, { name: "B" }])).toBe("A, B");
  });
});
