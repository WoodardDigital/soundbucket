import { describe, expect, it } from "vitest";
import { emptyTags, mergeTagSources, normalizeTags, tagKey } from "../../src/scan/music-tags.js";

const MBID = "5b11f4ce-a62d-471e-81fc-a69a8278c7da";
const MBID2 = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

describe("MusicBrainz id tags", () => {
  it("keeps valid ids and drops anything that is not an MBID, so garbage is never stored", () => {
    const t = normalizeTags({
      musicbrainz_albumid: MBID.toUpperCase(),
      musicbrainz_releasegroupid: "..",
      musicbrainz_artistid: "?x=1",
      musicbrainz_albumartistid: `${MBID2}; not-an-id`,
      musicbrainz_trackid: "../../etc",
    });
    expect(t.mbidRelease).toBe(MBID);
    expect(t.mbidReleaseGroup).toBeNull();
    expect(t.mbidArtist).toBeNull();
    expect(t.mbidAlbumArtist).toBe(MBID2);
    expect(t.mbidRecording).toBeNull();
  });
});

describe("tagKey", () => {
  it("lower-cases and strips non letters and digits", () => {
    expect(tagKey("MusicBrainz Album Id")).toBe("musicbrainzalbumid");
    expect(tagKey("MUSICBRAINZ_ALBUMID")).toBe("musicbrainzalbumid");
    expect(tagKey("TXXX:MusicBrainz Album Artist Id")).toBe("txxxmusicbrainzalbumartistid");
    expect(tagKey("----:com.apple.iTunes:MusicBrainz Album Id")).toBe(
      "comappleitunesmusicbrainzalbumid",
    );
  });
});

describe("normalizeTags", () => {
  it("empty input gives all-null tags and compilation false", () => {
    expect(normalizeTags({})).toEqual(emptyTags());
  });

  it("reads basic tags with aliases", () => {
    const t = normalizeTags({
      title: "Song",
      artist: "Band",
      album_artist: "Band",
      album: "Record",
      tracknumber: "3",
      discnumber: "1",
      year: "1999",
    });
    expect(t).toMatchObject({
      title: "Song",
      artist: "Band",
      albumArtist: "Band",
      album: "Record",
      track: 3,
      disc: 1,
      year: 1999,
    });
    expect(normalizeTags({ "album artist": "X" }).albumArtist).toBe("X");
    expect(normalizeTags({ albumartist: "Y" }).albumArtist).toBe("Y");
    expect(normalizeTags({ "part of a set": "2/3" }).disc).toBe(2);
    expect(normalizeTags({ originaldate: "1971-05-01" }).year).toBe(1971);
  });

  it("date takes the leading four digits only", () => {
    expect(normalizeTags({ date: "2004-11-02" }).year).toBe(2004);
    expect(normalizeTags({ date: "2004" }).year).toBe(2004);
    expect(normalizeTags({ date: "04" }).year).toBeNull();
    expect(normalizeTags({ date: "sometime in 2004" }).year).toBeNull();
  });

  it("track and disc parse N and N/M; non-numeric and zero are absent", () => {
    expect(normalizeTags({ track: "5/12" }).track).toBe(5);
    expect(normalizeTags({ track: " 07 " }).track).toBe(7);
    expect(normalizeTags({ disc: "2/2" }).disc).toBe(2);
    expect(normalizeTags({ track: "0" }).track).toBeNull();
    expect(normalizeTags({ track: "0/12" }).track).toBeNull();
    expect(normalizeTags({ track: "A1" }).track).toBeNull();
    expect(normalizeTags({ track: "" }).track).toBeNull();
    expect(normalizeTags({ disc: "x" }).disc).toBeNull();
  });

  it("track prefers 'track' over 'tracknumber'", () => {
    expect(normalizeTags({ tracknumber: "9", track: "2" }).track).toBe(2);
  });

  it("recognises Vorbis, ID3 TXXX and MP4 freeform spellings of MusicBrainz keys", () => {
    const vorbis = normalizeTags({
      musicbrainz_albumid: MBID,
      musicbrainz_releasegroupid: MBID2,
      musicbrainz_artistid: MBID,
      musicbrainz_albumartistid: MBID2,
      musicbrainz_releasetrackid: "ignored",
    });
    expect(vorbis).toMatchObject({
      mbidRelease: MBID,
      mbidReleaseGroup: MBID2,
      mbidArtist: MBID,
      mbidAlbumArtist: MBID2,
      mbidRecording: null,
    });
    const id3 = normalizeTags({
      "MusicBrainz Album Id": MBID,
      "MusicBrainz Release Group Id": MBID2,
      "MusicBrainz Artist Id": MBID,
      "MusicBrainz Album Artist Id": MBID2,
    });
    expect(id3).toMatchObject({
      mbidRelease: MBID,
      mbidReleaseGroup: MBID2,
      mbidArtist: MBID,
      mbidAlbumArtist: MBID2,
    });
    const mp4 = normalizeTags({
      "MusicBrainz Album Id": MBID,
      "MusicBrainz Album Artist Id": MBID2,
      "MusicBrainz Release Group Id": MBID,
    });
    expect(mp4.mbidRelease).toBe(MBID);
    expect(mp4.mbidAlbumArtist).toBe(MBID2);
  });

  it("the track id tag is ignored; only the recording id is read", () => {
    const t = normalizeTags({ musicbrainz_trackid: MBID, musicbrainz_releasetrackid: MBID2 });
    expect(t.mbidRecording).toBeNull();
    expect(t.mbidRelease).toBeNull();
    expect(normalizeTags({ musicbrainz_recordingid: MBID }).mbidRecording).toBe(MBID);
  });

  it("ids are lower-cased and a list keeps its first id", () => {
    expect(normalizeTags({ musicbrainz_artistid: MBID.toUpperCase() }).mbidArtist).toBe(MBID);
    expect(normalizeTags({ musicbrainz_artistid: `${MBID}/${MBID2}` }).mbidArtist).toBe(MBID);
    expect(normalizeTags({ musicbrainz_artistid: `${MBID};${MBID2}` }).mbidArtist).toBe(MBID);
  });

  it("sort tags", () => {
    const t = normalizeTags({ artistsort: "Beatles, The", albumartistsort: "Beatles, The" });
    expect(t.artistSort).toBe("Beatles, The");
    expect(t.albumArtistSort).toBe("Beatles, The");
    expect(normalizeTags({ "ARTIST SORT": "x" }).artistSort).toBe("x");
  });

  it("explicit ARTISTS tag (ID3 TXXX, Vorbis, MP4 iTunes freeform) becomes a list", () => {
    expect(normalizeTags({ artists: "A\u0000B" }).artists).toEqual(["A", "B"]);
    expect(normalizeTags({ "TXXX:ARTISTS": "A" }).artists).toEqual(["A"]);
    expect(normalizeTags({ "----:com.apple.iTunes:ARTISTS": "A\u0000B" }).artists).toEqual([
      "A",
      "B",
    ]);
    expect(normalizeTags({ artist: "A" }).artists).toBeNull();
    // `artist` and `artists` stay distinct tags.
    expect(normalizeTags({ artists: "A\u0000B" }).artist).toBeNull();
  });

  it("repeated tags: NUL-separated artist values are all kept, joined with ';'", () => {
    expect(normalizeTags({ artist: "First\u0000Second" }).artist).toBe("First;Second");
    expect(normalizeTags({ artist: "\u0000 \u0000Second" }).artist).toBe("Second");
    expect(normalizeTags({ title: "Strip\u0000" }).title).toBe("Strip");
  });

  it("repeated spellings of one key: the first wins", () => {
    expect(normalizeTags({ ARTIST: "One", Artist: "Two" }).artist).toBe("One");
  });

  it("empty and whitespace-only values mean absent", () => {
    expect(normalizeTags({ title: "   ", album: "\u0000" }).title).toBeNull();
    expect(normalizeTags({ album: "\u0000" }).album).toBeNull();
    // an empty preferred alias falls through to the next one
    expect(normalizeTags({ track: "", tracknumber: "4" }).track).toBe(4);
  });

  it("trims values", () => {
    expect(normalizeTags({ title: "  Padded  " }).title).toBe("Padded");
  });

  it("caps values at 500 characters", () => {
    expect(normalizeTags({ title: "x".repeat(900) }).title).toHaveLength(500);
    expect(normalizeTags({ title: "y".repeat(500) }).title).toHaveLength(500);
    expect(normalizeTags({ album: "z".repeat(501) }).album).toHaveLength(500);
  });

  describe("compilation truthiness", () => {
    it.each(["1", "true", "TRUE", "Yes", " yes "])("%s is true", (v) => {
      expect(normalizeTags({ compilation: v }).compilation).toBe(true);
    });
    it.each(["0", "false", "no", "", "2", "maybe"])("%j is false", (v) => {
      expect(normalizeTags({ compilation: v }).compilation).toBe(false);
    });
    it("also reads iTunes and MP4 spellings", () => {
      expect(normalizeTags({ itunescompilation: "1" }).compilation).toBe(true);
      expect(normalizeTags({ cpil: "1" }).compilation).toBe(true);
    });
  });
});

describe("mergeTagSources", () => {
  it("format tags win over stream tags on conflict", () => {
    const out = mergeTagSources({ TITLE: "Format", Artist: "F" }, { title: "Stream", album: "S" });
    expect(out).toEqual({ title: "Format", artist: "F", album: "S" });
  });
  it("stream-only tags (Ogg, Opus) are kept", () => {
    expect(mergeTagSources({}, { ARTIST: "Band", TITLE: "Song" })).toEqual({
      artist: "Band",
      title: "Song",
    });
  });
  it("feeds normalizeTags with the precedence applied", () => {
    const t = normalizeTags(mergeTagSources({ title: "Format" }, { TITLE: "Stream", ALBUM: "A" }));
    expect(t.title).toBe("Format");
    expect(t.album).toBe("A");
  });
  it("does not mutate its inputs", () => {
    const f = { A: "1" };
    const s = { B: "2" };
    mergeTagSources(f, s);
    expect(f).toEqual({ A: "1" });
    expect(s).toEqual({ B: "2" });
  });
});
