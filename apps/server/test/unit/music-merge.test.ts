import { describe, expect, it } from "vitest";
import type { AlbumHints } from "../../src/scan/music-group.js";
import {
  artistSortName,
  type MergeTrackInput,
  mergeAlbum,
  playOrder,
  splitArtists,
  UNKNOWN_ALBUM,
  UNKNOWN_ARTIST,
  VARIOUS_ARTISTS,
  wholeArtistKeys,
} from "../../src/scan/music-merge.js";
import { emptyTags, type TrackTags } from "../../src/scan/music-tags.js";

const noHints: AlbumHints = { artist: null, title: null, year: null };

function tr(rel: string, tags: Partial<TrackTags> = {}, discFolder: number | null = null) {
  return { rel, tags: { ...emptyTags(), ...tags }, discFolder } satisfies MergeTrackInput;
}
/** n tracks `01.mp3`.. with the same tag overrides (per-index overrides via `each`). */
function tracks(
  n: number,
  base: Partial<TrackTags> = {},
  each: (i: number) => Partial<TrackTags> = () => ({}),
) {
  return Array.from({ length: n }, (_, i) =>
    tr(`A/B/${String(i + 1).padStart(2, "0")}.mp3`, { ...base, ...each(i) }),
  );
}

describe("splitArtists", () => {
  const known = new Set(["thomas bergersen", "two steps from hell"]);
  it("always splits on ';' and NUL", () => {
    expect(splitArtists("A; B ;C")).toEqual(["A", "B", "C"]);
    expect(splitArtists("A\u0000B")).toEqual(["A", "B"]);
  });
  it("keeps AC/DC, Simon & Garfunkel, Earth, Wind & Fire and 'feat.' whole", () => {
    expect(splitArtists("AC/DC")).toEqual(["AC/DC"]);
    expect(splitArtists("AC/DC", known)).toEqual(["AC/DC"]);
    expect(splitArtists("Simon & Garfunkel", known)).toEqual(["Simon & Garfunkel"]);
    expect(splitArtists("Artist feat. Guest", known)).toEqual(["Artist feat. Guest"]);
    expect(splitArtists("Earth, Wind & Fire", known)).toEqual(["Earth, Wind & Fire"]);
    expect(splitArtists("Artist, The")).toEqual(["Artist, The"]);
  });
  it("splits on '/' (spaced or not) only when a part is a known artist, case-insensitively", () => {
    expect(splitArtists("Thomas Bergersen/Merethe Soltvedt", known)).toEqual([
      "Thomas Bergersen",
      "Merethe Soltvedt",
    ]);
    expect(splitArtists("Merethe Soltvedt / THOMAS BERGERSEN", known)).toEqual([
      "Merethe Soltvedt",
      "THOMAS BERGERSEN",
    ]);
    expect(splitArtists("Thomas Bergersen/Two Steps from Hell/Merethe Soltvedt", known)).toEqual([
      "Thomas Bergersen",
      "Two Steps from Hell",
      "Merethe Soltvedt",
    ]);
    // Nothing known: stays whole, also without any known set.
    expect(splitArtists("Thomas Bergersen/Merethe Soltvedt")).toEqual([
      "Thomas Bergersen/Merethe Soltvedt",
    ]);
    expect(splitArtists("Foo/Bar", known)).toEqual(["Foo/Bar"]);
    // Mixed with ';': each part decides on its own.
    expect(splitArtists("Thomas Bergersen/X; AC/DC", known)).toEqual([
      "Thomas Bergersen",
      "X",
      "AC/DC",
    ]);
    // A known artist that is itself slashed is not split (parts "ac" and "dc" are unknown).
    expect(splitArtists("AC/DC", new Set(["ac/dc"]))).toEqual(["AC/DC"]);
    // But AC/DC splits if AC is a known artist.
    expect(splitArtists("AC/DC", new Set(["ac"]))).toEqual(["AC", "DC"]);
  });
  it("drops empties and duplicates (normalised), null gives nothing", () => {
    expect(splitArtists("A;;  ;a ; Á")).toEqual(["A"]);
    expect(splitArtists(null)).toEqual([]);
    expect(splitArtists("")).toEqual([]);
  });
});

describe("artistSortName", () => {
  it("drops a leading article and folds diacritics, with no Last, First inversion", () => {
    expect(artistSortName("The Beatles")).toBe("beatles");
    expect(artistSortName("A Tribe Called Quest")).toBe("tribe called quest");
    expect(artistSortName("Björk")).toBe("bjork");
    expect(artistSortName("Johnny Cash")).toBe("johnny cash");
  });
});

describe("mergeAlbum album artist rules", () => {
  it("rule 1: albumartist tag on a majority wins, by vote", () => {
    const a = mergeAlbum(
      tracks(3, { artist: "Guest" }, (i) => ({ albumArtist: i === 2 ? "Other" : "Host" })),
      noHints,
    );
    expect(a.albumArtist.name).toBe("Host");
    expect(a.compilation).toBe(false);
    expect(a.type).toBeNull();
  });

  it("rule 1 beats the compilation flag and folder hint", () => {
    const a = mergeAlbum(tracks(3, { albumArtist: "Host", compilation: true }), {
      ...noHints,
      artist: "Folder Artist",
    });
    expect(a.albumArtist.name).toBe("Host");
    expect(a.compilation).toBe(true);
    expect(a.type).toBe("compilation");
  });

  it("rule 1 with albumartist 'Various Artists' is a compilation", () => {
    const a = mergeAlbum(tracks(2, { albumArtist: "various artists" }), noHints);
    expect(a.compilation).toBe(true);
    expect(a.type).toBe("compilation");
  });

  it("a minority albumartist tag does not apply (falls to later rules)", () => {
    const a = mergeAlbum(
      tracks(3, { artist: "Solo" }, (i) => (i === 0 ? { albumArtist: "Odd" } : {})),
      noHints,
    );
    expect(a.albumArtist.name).toBe("Solo");
  });

  it("exactly half is not a majority", () => {
    const a = mergeAlbum(
      tracks(2, {}, (i) => ({
        artist: i === 0 ? "One" : "Two",
        albumArtist: i === 0 ? "AA" : null,
      })),
      noHints,
    );
    expect(a.albumArtist.name).toBe(VARIOUS_ARTISTS);
  });

  it("rule 2: compilation flag on a majority gives Various Artists", () => {
    const a = mergeAlbum(
      tracks(3, { compilation: true }, (i) => ({ artist: `Artist ${i}` })),
      noHints,
    );
    expect(a.albumArtist.name).toBe(VARIOUS_ARTISTS);
    expect(a.compilation).toBe(true);
    expect(a.type).toBe("compilation");
  });

  it("rule 2 even when all tracks share one artist", () => {
    const a = mergeAlbum(tracks(3, { compilation: true, artist: "Same" }), noHints);
    expect(a.albumArtist.name).toBe(VARIOUS_ARTISTS);
  });

  it("a compilation flag on a minority is ignored", () => {
    const a = mergeAlbum(
      tracks(3, { artist: "Same" }, (i) => ({ compilation: i === 0 })),
      noHints,
    );
    expect(a.albumArtist.name).toBe("Same");
    expect(a.compilation).toBe(false);
  });

  it("rule 3: every track has the same primary artist (normalised) -> that artist", () => {
    const a = mergeAlbum(
      tracks(3, {}, (i) => ({ artist: ["Björk", "BJORK", "bjork"][i] ?? null })),
      noHints,
    );
    expect(a.albumArtist.name).toBe("Björk");
    expect(a.compilation).toBe(false);
  });

  it("rule 3 compares the primary artist after splitting on ';'", () => {
    const a = mergeAlbum(
      tracks(3, {}, (i) => ({ artist: ["Host", "Host; Guest", "Host;Other"][i] ?? null })),
      noHints,
    );
    expect(a.albumArtist.name).toBe("Host");
  });

  it("rule 4: 'feat.' tracks on a solo album keep the folder artist as album artist", () => {
    const a = mergeAlbum(
      tracks(4, {}, (i) => ({
        artist: ["Solo", "Solo", "Solo feat. Friend", "Solo"][i] ?? null,
      })),
      { ...noHints, artist: "solo" },
    );
    expect(a.albumArtist.name).toBe("Solo");
    expect(a.compilation).toBe(false);
  });

  it("rule 4 needs the hint to equal the most common artist", () => {
    const base = tracks(4, {}, (i) => ({
      artist: ["Solo", "Solo", "Solo feat. Friend", "Solo"][i] ?? null,
    }));
    const a = mergeAlbum(base, { ...noHints, artist: "Somebody Else" });
    expect(a.albumArtist.name).toBe(VARIOUS_ARTISTS);
    expect(mergeAlbum(base, noHints).albumArtist.name).toBe(VARIOUS_ARTISTS);
  });

  it("rule 5: a compilation with no flag and many artists is Various Artists", () => {
    const a = mergeAlbum(
      tracks(3, {}, (i) => ({ artist: `Artist ${i}` })),
      noHints,
    );
    expect(a.albumArtist.name).toBe(VARIOUS_ARTISTS);
    expect(a.compilation).toBe(true);
    expect(a.type).toBe("compilation");
  });

  it("rule 6: no artist tags at all -> folder artist hint", () => {
    const a = mergeAlbum(tracks(2), { ...noHints, artist: "Folder Artist" });
    expect(a.albumArtist.name).toBe("Folder Artist");
    expect(a.compilation).toBe(false);
  });

  it("rule 6: no tags and no hint -> Unknown Artist, which is not a compilation", () => {
    const a = mergeAlbum(tracks(2), noHints);
    expect(a.albumArtist.name).toBe(UNKNOWN_ARTIST);
    expect(a.compilation).toBe(false);
    expect(a.type).toBeNull();
  });

  it("a file with no tags at all is still a track", () => {
    const a = mergeAlbum([tr("Loose/07 - Something.flac")], noHints);
    expect(a.title).toBe(UNKNOWN_ALBUM);
    expect(a.albumArtist.name).toBe(UNKNOWN_ARTIST);
    expect(a.tracks).toHaveLength(1);
    expect(a.tracks[0]).toMatchObject({ title: "Something", number: 7, disc: 1 });
    expect(a.tracks[0]?.artists.map((x) => x.name)).toEqual([UNKNOWN_ARTIST]);
  });
});

describe("mergeAlbum album fields", () => {
  it("title: most common album tag, normalised vote keeps the first spelling", () => {
    const a = mergeAlbum(
      tracks(4, {}, (i) => ({ album: ["Record", "RECORD", "Other", "record"][i] ?? null })),
      noHints,
    );
    expect(a.title).toBe("Record");
  });

  it("title: ties go to the first track in play order", () => {
    const a = mergeAlbum(
      tracks(2, {}, (i) => ({ album: i === 0 ? "First" : "Second" })),
      noHints,
    );
    expect(a.title).toBe("First");
    // play order decides, not input order
    const b = mergeAlbum(
      [
        tr("A/B/02.mp3", { album: "Second", track: 2 }),
        tr("A/B/01.mp3", { album: "First", track: 1 }),
      ],
      noHints,
    );
    expect(b.title).toBe("First");
  });

  it("title falls back to the folder name, then Unknown Album", () => {
    expect(mergeAlbum(tracks(1), { ...noHints, title: "From Folder" }).title).toBe("From Folder");
    expect(mergeAlbum(tracks(1), noHints).title).toBe(UNKNOWN_ALBUM);
    expect(mergeAlbum(tracks(1, { album: "Tag" }), { ...noHints, title: "Folder" }).title).toBe(
      "Tag",
    );
  });

  it("sortTitle drops a leading article and folds diacritics", () => {
    expect(mergeAlbum(tracks(1, { album: "The Écoute" }), noHints).sortTitle).toBe("ecoute");
  });

  it("year: vote over date tags, else folder year, else null", () => {
    expect(
      mergeAlbum(
        tracks(3, {}, (i) => ({ year: [1999, 2001, 2001][i] ?? null })),
        noHints,
      ).year,
    ).toBe(2001);
    expect(mergeAlbum(tracks(2), { ...noHints, year: 1984 }).year).toBe(1984);
    expect(mergeAlbum(tracks(2, { year: 2010 }), { ...noHints, year: 1984 }).year).toBe(2010);
    expect(mergeAlbum(tracks(2), noHints).year).toBeNull();
  });

  it("year ties go to the first in play order", () => {
    const a = mergeAlbum(
      tracks(2, {}, (i) => ({ year: i === 0 ? 1990 : 2000 })),
      noHints,
    );
    expect(a.year).toBe(1990);
  });

  it("discCount is the number of distinct discs", () => {
    const a = mergeAlbum(
      [tr("A/B/CD1/01.mp3", {}, 1), tr("A/B/CD2/01.mp3", {}, 2), tr("A/B/CD2/02.mp3", {}, 2)],
      noHints,
    );
    expect(a.discCount).toBe(2);
    expect(mergeAlbum(tracks(3), noHints).discCount).toBe(1);
  });

  it("embedded MBIDs are voted", () => {
    const a = mergeAlbum(
      tracks(3, {}, (i) => ({
        mbidRelease: i === 0 ? "bbb" : "aaa",
        mbidReleaseGroup: "rg",
        mbidAlbumArtist: "aa",
      })),
      noHints,
    );
    expect(a.mbidRelease).toBe("aaa");
    expect(a.mbidReleaseGroup).toBe("rg");
    expect(a.albumArtist.mbid).toBe("aa");
    expect(mergeAlbum(tracks(1), noHints).mbidRelease).toBeNull();
  });
});

describe("mergeAlbum tracks", () => {
  it("title: tag, else filename with the leading number removed, else the basename", () => {
    const a = mergeAlbum(
      [
        tr("A/B/01 - From Name.mp3"),
        tr("A/B/02. Dotted.mp3"),
        tr("A/B/03 Spaced.mp3"),
        tr("A/B/1-04 Disc Form.mp3"),
        tr("A/B/A1 Vinyl.mp3"),
        tr("A/B/Plain Name.mp3"),
        tr("A/B/05 - Ignored.mp3", { title: "Tagged" }),
      ],
      noHints,
    );
    const titles = Object.fromEntries(a.tracks.map((t) => [t.rel.split("/")[2], t.title]));
    expect(titles).toEqual({
      "01 - From Name.mp3": "From Name",
      "02. Dotted.mp3": "Dotted",
      "03 Spaced.mp3": "Spaced",
      "1-04 Disc Form.mp3": "Disc Form",
      "A1 Vinyl.mp3": "Vinyl",
      "Plain Name.mp3": "Plain Name",
      "05 - Ignored.mp3": "Tagged",
    });
  });

  it("number: tag, else the leading digits of the file name", () => {
    const a = mergeAlbum(
      [tr("A/B/09 - x.mp3", { track: 2 }), tr("A/B/07 - y.mp3"), tr("A/B/z.mp3")],
      noHints,
    );
    const num = Object.fromEntries(a.tracks.map((t) => [t.rel, t.number]));
    expect(num).toEqual({ "A/B/09 - x.mp3": 2, "A/B/07 - y.mp3": 7, "A/B/z.mp3": null });
  });

  it("disc: tag, else D-TT file name, else merged disc folder, else 1", () => {
    const a = mergeAlbum(
      [
        tr("A/B/x/01.mp3", { disc: 4 }, 2),
        tr("A/B/2-05 Name.mp3"),
        tr("A/B/CD3/06 Name.mp3", {}, 3),
        tr("A/B/07 Name.mp3"),
        tr("A/B/1-08 Tag Wins.mp3", { disc: 5 }),
      ],
      noHints,
    );
    const disc = Object.fromEntries(a.tracks.map((t) => [t.rel, t.disc]));
    expect(disc).toEqual({
      "A/B/x/01.mp3": 4,
      "A/B/2-05 Name.mp3": 2,
      "A/B/CD3/06 Name.mp3": 3,
      "A/B/07 Name.mp3": 1,
      "A/B/1-08 Tag Wins.mp3": 5,
    });
  });

  it("track artists split on ';' and keep the names it must not split", () => {
    const a = mergeAlbum(
      [
        tr("A/B/1.mp3", { artist: "Host; Guest", albumArtist: "Host" }),
        tr("A/B/2.mp3", { artist: "AC/DC", albumArtist: "Host" }),
        tr("A/B/3.mp3", { artist: "Simon & Garfunkel", albumArtist: "Host" }),
        tr("A/B/4.mp3", { artist: "Host feat. Friend", albumArtist: "Host" }),
        tr("A/B/5.mp3", { albumArtist: "Host" }),
      ],
      noHints,
    );
    expect(a.tracks.map((t) => t.artists.map((x) => x.name))).toEqual([
      ["Host", "Guest"],
      ["AC/DC"],
      ["Simon & Garfunkel"],
      ["Host feat. Friend"],
      ["Host"],
    ]);
  });

  it("a track without an artist tag gets the album artist", () => {
    const a = mergeAlbum(
      tracks(2, {}, (i) => ({ artist: i === 0 ? "Solo" : null })),
      {
        ...noHints,
        artist: "Solo",
      },
    );
    expect(a.tracks[1]?.artists[0]?.name).toBe("Solo");
  });

  it("recording ids come from tags only", () => {
    const a = mergeAlbum(
      tracks(2, {}, (i) => ({ mbidRecording: i === 0 ? "rec" : null })),
      noHints,
    );
    expect(a.tracks.map((t) => t.mbidRecording)).toEqual(["rec", null]);
  });

  describe("artist sort names and mbids", () => {
    it("without sort tags: article dropped, diacritics folded, no inversion", () => {
      const a = mergeAlbum(
        tracks(1, { artist: "The Beatles; Zoë Keating", albumArtist: "The Beatles" }),
        noHints,
      );
      expect(a.albumArtist.sortName).toBe("beatles");
      expect(a.tracks[0]?.artists.map((x) => x.sortName)).toEqual(["beatles", "zoe keating"]);
    });

    it("album artist sort tag is used", () => {
      const a = mergeAlbum(
        tracks(2, {
          artist: "The Beatles",
          albumArtist: "The Beatles",
          albumArtistSort: "Beatles, The",
        }),
        noHints,
      );
      expect(a.albumArtist.sortName).toBe("Beatles, The");
    });

    it("artistsort applies to a single track artist, not to a split list", () => {
      const a = mergeAlbum(
        [
          tr("A/B/1.mp3", { artist: "Guest Star", artistSort: "Star, Guest", albumArtist: "Host" }),
          tr("A/B/2.mp3", {
            artist: "Duo One; Duo Two",
            artistSort: "Combined",
            albumArtist: "Host",
          }),
        ],
        noHints,
      );
      expect(a.tracks[0]?.artists[0]?.sortName).toBe("Star, Guest");
      expect(a.tracks[1]?.artists.map((x) => x.sortName)).toEqual(["duo one", "duo two"]);
    });

    it("with no album artist sort tag, an artistsort alone does not name the album artist", () => {
      const a = mergeAlbum(tracks(2, { artist: "The Band", artistSort: "Band, The" }), noHints);
      expect(a.albumArtist.sortName).toBe("band");
    });

    it("mbids: album artist from the albumartist id, a single track artist from the artist id", () => {
      const a = mergeAlbum(
        [
          tr("A/B/1.mp3", {
            artist: "Host",
            albumArtist: "Host",
            mbidAlbumArtist: "host-id",
            mbidArtist: "host-track-id",
          }),
          tr("A/B/2.mp3", {
            artist: "Guest",
            albumArtist: "Host",
            mbidAlbumArtist: "host-id",
            mbidArtist: "guest-id",
          }),
          tr("A/B/3.mp3", {
            artist: "G1; G2",
            albumArtist: "Host",
            mbidAlbumArtist: "host-id",
            mbidArtist: "ignored",
          }),
        ],
        noHints,
      );
      expect(a.albumArtist.mbid).toBe("host-id");
      expect(a.tracks[1]?.artists[0]).toMatchObject({ name: "Guest", mbid: "guest-id" });
      expect(a.tracks[2]?.artists.map((x) => x.mbid)).toEqual([null, null]);
    });
  });
});

describe("track ordering", () => {
  it("orders by disc, then number, with unnumbered tracks after numbered ones, ties by natural key", () => {
    const a = mergeAlbum(
      [
        tr("A/B/z-unnumbered.mp3", { disc: 1 }),
        tr("A/B/10.mp3", { track: 10 }),
        tr("A/B/2.mp3", { track: 2 }),
        tr("A/B/CD2/1.mp3", { track: 1 }, 2),
        tr("A/B/a-unnumbered.mp3", { disc: 1 }),
        tr("A/B/b-unnumbered 10.mp3"),
        tr("A/B/b-unnumbered 9.mp3"),
        tr("A/B/CD2/zz.mp3", {}, 2),
      ],
      noHints,
    );
    expect(a.tracks.map((t) => t.rel)).toEqual([
      "A/B/2.mp3",
      "A/B/10.mp3",
      "A/B/a-unnumbered.mp3",
      "A/B/b-unnumbered 9.mp3",
      "A/B/b-unnumbered 10.mp3",
      "A/B/z-unnumbered.mp3",
      "A/B/CD2/1.mp3",
      "A/B/CD2/zz.mp3",
    ]);
  });

  it("equal numbers tie-break by natural relative key", () => {
    const sorted = playOrder([
      { rel: "b.mp3", disc: 1, number: 1 },
      { rel: "a10.mp3", disc: 1, number: 1 },
      { rel: "a2.mp3", disc: 1, number: 1 },
    ]);
    expect(sorted.map((s) => s.rel)).toEqual(["a2.mp3", "a10.mp3", "b.mp3"]);
  });

  it("does not mutate its input", () => {
    const input = [
      { rel: "b", disc: 2, number: 1 },
      { rel: "a", disc: 1, number: 1 },
    ];
    playOrder(input);
    expect(input[0]?.rel).toBe("b");
  });
});

describe("mergeAlbum '/' artist splitting", () => {
  const names = (a: ReturnType<typeof mergeAlbum>, i = 0) =>
    a.tracks[i]?.artists.map((x) => x.name);

  it("splits around the album artist", () => {
    const a = mergeAlbum(
      [
        tr("A/B/01.mp3", {
          albumArtist: "Thomas Bergersen",
          artist: "Thomas Bergersen/Merethe Soltvedt",
        }),
        tr("A/B/02.mp3", {
          albumArtist: "Thomas Bergersen",
          artist: "Thomas Bergersen/Two Steps from Hell/Merethe Soltvedt",
        }),
        tr("A/B/03.mp3", { albumArtist: "Thomas Bergersen", artist: "Thomas Bergersen" }),
      ],
      noHints,
    );
    expect(names(a, 0)).toEqual(["Thomas Bergersen", "Merethe Soltvedt"]);
    expect(names(a, 1)).toEqual(["Thomas Bergersen", "Two Steps from Hell", "Merethe Soltvedt"]);
    expect(names(a, 2)).toEqual(["Thomas Bergersen"]);
    // The album artist part is the album artist record itself.
    expect(a.tracks[0]?.artists[0]).toBe(a.albumArtist);
  });

  it("keeps AC/DC whole when neither part is known", () => {
    const a = mergeAlbum(tracks(2, { albumArtist: "AC/DC", artist: "AC/DC" }), noHints);
    expect(a.albumArtist.name).toBe("AC/DC");
    expect(names(a)).toEqual(["AC/DC"]);
    const b = mergeAlbum(tracks(2, { artist: "AC/DC" }), noHints, new Set(["beck"]));
    expect(names(b)).toEqual(["AC/DC"]);
    expect(b.albumArtist.name).toBe("AC/DC");
  });

  it("uses the library / scan-batch known set when the album has no album artist", () => {
    const a = mergeAlbum(
      tracks(2, { artist: "Merethe Soltvedt/Thomas Bergersen" }),
      noHints,
      new Set(["thomas bergersen"]),
    );
    expect(names(a)).toEqual(["Merethe Soltvedt", "Thomas Bergersen"]);
    expect(a.albumArtist.name).toBe("Merethe Soltvedt");
  });

  it("uses an explicit ARTISTS list instead of splitting the display string", () => {
    const a = mergeAlbum(tracks(2, { artist: "AC/DC", artists: ["Angus", "Malcolm"] }), noHints);
    expect(names(a)).toEqual(["Angus", "Malcolm"]);
    // Items of the list are subject to the same rule: unknown "/" stays whole.
    const b = mergeAlbum(tracks(1, { artist: "x", artists: ["AC/DC", "Brian"] }), noHints);
    expect(names(b)).toEqual(["AC/DC", "Brian"]);
  });

  it("does not split on ',' '&' or 'feat.' even with known parts", () => {
    const known = new Set(["earth", "wind", "fire", "artist"]);
    const a = mergeAlbum(tracks(1, { artist: "Earth, Wind & Fire" }), noHints, known);
    expect(names(a)).toEqual(["Earth, Wind & Fire"]);
    const b = mergeAlbum(tracks(1, { artist: "Artist feat. Guest" }), noHints, known);
    expect(names(b)).toEqual(["Artist feat. Guest"]);
  });

  it("wholeArtistKeys collects ';'/NUL-split values, album artist and the ARTISTS list", () => {
    expect(wholeArtistKeys({ artist: "A; B/C", albumArtist: "Á", artists: ["D", "e"] })).toEqual([
      "a",
      "b/c",
      "a",
      "d",
      "e",
    ]);
  });
});
