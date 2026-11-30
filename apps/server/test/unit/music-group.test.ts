import { describe, expect, it } from "vitest";
import { classifyKey } from "../../src/scan/keys.js";
import { albumSlug, groupFolders, splitByTags } from "../../src/scan/music-group.js";
import { folderKeyOf } from "../../src/scan/strategy-music.js";

const P = "music/";

/** Classify a raw listing the way the scanner does, then run the folder pass. */
function run(keys: string[]) {
  const audio = keys.filter((k) => classifyKey(k, "music") === "audio");
  const covers = keys.filter((k) => classifyKey(k, "music") === "cover");
  return groupFolders(P, audio, covers);
}
const byFolder = (g: ReturnType<typeof run>, folder: string) => {
  const found = g.find((x) => x.folderRel === folder);
  if (!found) throw new Error(`no group for ${folder}`);
  return found;
};

describe("classifyKey for music", () => {
  it("accepts music audio, ignores .m4b and unsupported extensions", () => {
    for (const e of ["mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "wav"])
      expect(classifyKey(`A/B/01.${e}`, "music")).toBe("audio");
    expect(classifyKey("A/B/book.m4b", "music")).toBe("other");
    expect(classifyKey("A/B/01.wma", "music")).toBe("other");
    expect(classifyKey("A/B/notes.txt", "music")).toBe("other");
  });
  it("recognises sidecar covers and ignores junk", () => {
    for (const n of ["cover.jpg", "Folder.JPEG", "front.png", "albumart.webp"])
      expect(classifyKey(`A/B/${n}`, "music")).toBe("cover");
    expect(classifyKey("A/B/random.jpg", "music")).toBe("other");
    expect(classifyKey("A/B/cover.gif", "music")).toBe("other");
    for (const junk of [
      "A/B/AlbumArt_{1234-5678}_Large.jpg",
      "A/B/AlbumArtSmall.jpg",
      "A/B/FolderSmall.jpg",
      "A/B/Thumbs.db",
      "desktop.ini",
      "A/@eaDir/01.mp3",
      "A/.hidden/01.mp3",
      "A/B/._01.mp3",
      "A/B/",
    ])
      expect(classifyKey(junk, "music")).toBe("ignored");
  });
});

describe("groupFolders", () => {
  it("Artist/Album: one album per folder, source_key is the full prefix with trailing slash", () => {
    const g = run(["Artist/Album/02.mp3", "Artist/Album/01.mp3"]);
    expect(g).toHaveLength(1);
    const a = g[0];
    expect(a?.sourceKey).toBe("music/Artist/Album/");
    expect(a?.folderRel).toBe("Artist/Album");
    expect(a?.forceSplit).toBe(false);
    expect(a?.audioRels).toEqual(["Artist/Album/01.mp3", "Artist/Album/02.mp3"]);
    expect(a?.hints).toEqual({ artist: "Artist", title: "Album", year: null });
  });

  it("Artist/Group/Album: the grouping folder is ignored, artist is the top segment", () => {
    const g = run(["Artist/Studio Albums/(2019) Album/01.mp3"]);
    expect(g[0]?.hints).toEqual({ artist: "Artist", title: "Album", year: 2019 });
    expect(g[0]?.sourceKey).toBe("music/Artist/Studio Albums/(2019) Album/");
  });

  it("an album folder directly under the root has no artist hint", () => {
    const g = run(["Album/01.mp3"]);
    expect(g[0]?.hints).toEqual({ artist: null, title: "Album", year: null });
  });

  it("deeper than two levels above the album: no artist hint and a warning", () => {
    const g = run(["a/b/c/Album/01.mp3"]);
    expect(g[0]?.hints.artist).toBeNull();
    expect(g[0]?.warnings).toHaveLength(1);
  });

  it("strips a leading 'Artist - ' equal to the artist hint", () => {
    const g = run(["Pink Floyd/Pink Floyd - The Wall (1979)/01.mp3"]);
    expect(g[0]?.hints).toEqual({ artist: "Pink Floyd", title: "The Wall", year: 1979 });
  });

  it("merges CD1 and Disc 2 folders into the parent album", () => {
    const g = run([
      "Artist/Album/CD1/01.mp3",
      "Artist/Album/CD1/02.mp3",
      "Artist/Album/Disc 2/01.mp3",
    ]);
    expect(g).toHaveLength(1);
    const a = g[0];
    expect(a?.sourceKey).toBe("music/Artist/Album/");
    expect(a?.audioRels).toHaveLength(3);
    expect(a?.discByRel.get("Artist/Album/CD1/01.mp3")).toBe(1);
    expect(a?.discByRel.get("Artist/Album/Disc 2/01.mp3")).toBe(2);
    expect(a?.hints.title).toBe("Album");
  });

  it("merges 'disk_03' style folders", () => {
    const g = run(["Artist/Album/disk_03/01.mp3"]);
    expect(g[0]?.folderRel).toBe("Artist/Album");
    expect(g[0]?.discByRel.get("Artist/Album/disk_03/01.mp3")).toBe(3);
  });

  it("keeps 'CD1 - Live' as its own album", () => {
    const g = run(["Artist/Album/CD1 - Live/01.mp3", "Artist/Album/CD1/01.mp3"]);
    expect(g.map((x) => x.folderRel).sort()).toEqual(["Artist/Album", "Artist/Album/CD1 - Live"]);
    // the merged CD1 sits in "Artist/Album", which now also holds another album folder below it
    expect(byFolder(g, "Artist/Album").forceSplit).toBe(true);
    expect(byFolder(g, "Artist/Album/CD1 - Live").forceSplit).toBe(false);
  });

  it("does not merge 'Part 1' (a movement name, not a disc)", () => {
    const g = run(["Artist/Symphony/Part 1/01.mp3", "Artist/Symphony/Part 2/01.mp3"]);
    expect(g.map((x) => x.folderRel).sort()).toEqual([
      "Artist/Symphony/Part 1",
      "Artist/Symphony/Part 2",
    ]);
  });

  it("loose root files form one force-split group with an empty split prefix", () => {
    const g = run(["a.mp3", "b.flac"]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({
      folderRel: "",
      sourceKey: "music/",
      splitPrefix: "",
      forceSplit: true,
    });
    expect(g[0]?.hints).toEqual({ artist: null, title: null, year: null });
    expect(g[0]?.coverRel).toBeNull();
  });

  it("a folder that also contains other albums is split by tag", () => {
    const g = run(["Artist/x.mp3", "Artist/Album/01.mp3"]);
    const parent = byFolder(g, "Artist");
    expect(parent.forceSplit).toBe(true);
    expect(parent.splitPrefix).toBe("music/Artist/");
    expect(byFolder(g, "Artist/Album").forceSplit).toBe(false);
  });

  it("ignores .m4b, unsupported files and junk entirely", () => {
    const g = run([
      "Artist/Album/01.mp3",
      "Artist/Album/book.m4b",
      "Artist/Album/readme.txt",
      "Artist/Album/Thumbs.db",
      "Artist/Album/.hidden.mp3",
      "Artist/Only Book/book.m4b",
      "Artist/@eaDir/01.mp3",
    ]);
    expect(g).toHaveLength(1);
    expect(g[0]?.audioRels).toEqual(["Artist/Album/01.mp3"]);
  });

  it("sorts tracks naturally", () => {
    const g = run(["A/B/10.mp3", "A/B/2.mp3", "A/B/1.mp3"]);
    expect(g[0]?.audioRels).toEqual(["A/B/1.mp3", "A/B/2.mp3", "A/B/10.mp3"]);
  });

  describe("sidecar cover preference", () => {
    it("prefers cover over folder over front over albumart", () => {
      const keys = [
        "A/B/01.mp3",
        "A/B/albumart.jpg",
        "A/B/front.jpg",
        "A/B/folder.jpg",
        "A/B/cover.jpg",
      ];
      expect(run(keys)[0]?.coverRel).toBe("A/B/cover.jpg");
      expect(run(keys.filter((k) => !k.endsWith("cover.jpg")))[0]?.coverRel).toBe("A/B/folder.jpg");
      expect(run(["A/B/01.mp3", "A/B/albumart.jpg", "A/B/front.png"])[0]?.coverRel).toBe(
        "A/B/front.png",
      );
    });
    it("prefers .jpg over .png for the same name", () => {
      expect(run(["A/B/01.mp3", "A/B/cover.png", "A/B/cover.jpg"])[0]?.coverRel).toBe(
        "A/B/cover.jpg",
      );
      expect(run(["A/B/01.mp3", "A/B/cover.webp", "A/B/cover.png"])[0]?.coverRel).toBe(
        "A/B/cover.png",
      );
    });
    it("name ranks before extension", () => {
      expect(run(["A/B/01.mp3", "A/B/cover.png", "A/B/folder.jpg"])[0]?.coverRel).toBe(
        "A/B/cover.png",
      );
    });
    it("ignores covers in unrelated subfolders but counts merged disc folders", () => {
      expect(run(["A/B/01.mp3", "A/B/Scans/cover.jpg"])[0]?.coverRel).toBeNull();
      expect(run(["A/B/CD1/01.mp3", "A/B/CD1/cover.jpg"])[0]?.coverRel).toBe("A/B/CD1/cover.jpg");
    });
    it("a cover in the album folder beats one in a disc folder", () => {
      const g = run(["A/B/CD1/01.mp3", "A/B/CD1/cover.jpg", "A/B/folder.jpg"]);
      // name rank wins first, so equal-name case is the depth tie-break
      expect(g[0]?.coverRel).toBe("A/B/CD1/cover.jpg");
      const h = run(["A/B/CD1/01.mp3", "A/B/CD1/cover.jpg", "A/B/cover.jpg"]);
      expect(h[0]?.coverRel).toBe("A/B/cover.jpg");
    });
    it("a cover is never attached to a root or split group", () => {
      expect(run(["x.mp3", "cover.jpg"])[0]?.coverRel).toBeNull();
    });
  });
});

describe("splitByTags", () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `A/B/${i + 1}.mp3`);
  const group = (rels: string[]) => {
    const g = groupFolders(P, rels, [])[0];
    if (!g) throw new Error("no group");
    return g;
  };
  const tags = (rels: string[], values: (string | null)[]) =>
    new Map(rels.map((r, i) => [r, values[i] ?? null]));

  it("does not split a folder with one album tag", () => {
    const rels = files(3);
    const out = splitByTags(group(rels), tags(rels, ["X", "X", "X"]));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ sourceKey: "music/A/B/", split: false, rels });
  });

  it("splits two albums that each cover at least two files", () => {
    const rels = files(4);
    const out = splitByTags(group(rels), tags(rels, ["One", "Two", "One", "Two"]));
    expect(out.map((o) => o.sourceKey).sort()).toEqual(["music/A/B/#one", "music/A/B/#two"]);
    expect(out.every((o) => o.split)).toBe(true);
    expect(out.find((o) => o.sourceKey.endsWith("#one"))?.rels).toEqual(["A/B/1.mp3", "A/B/3.mp3"]);
  });

  it("a stray mis-tagged file does not split the folder", () => {
    const rels = files(5);
    const out = splitByTags(group(rels), tags(rels, ["X", "X", "Oops", "X", "X"]));
    expect(out).toHaveLength(1);
    expect(out[0]?.sourceKey).toBe("music/A/B/");
    expect(out[0]?.rels).toHaveLength(5);
  });

  it("untagged files do not make a split and join the largest tagged group when splitting", () => {
    const rels = files(6);
    const out = splitByTags(group(rels), tags(rels, ["One", "One", "One", "Two", "Two", null]));
    expect(out).toHaveLength(2);
    expect(out.find((o) => o.sourceKey.endsWith("#one"))?.rels).toContain("A/B/6.mp3");
  });

  it("a folder with no tags at all stays one album", () => {
    const rels = files(3);
    expect(splitByTags(group(rels), tags(rels, [null, null, null]))).toHaveLength(1);
  });

  it("root files are always split by tag with '#<norm album>' keys", () => {
    const rels = ["a.mp3", "b.mp3", "c.mp3"];
    const out = splitByTags(group(rels), tags(rels, ["Álbum  Uno", "álbum uno", "Other"]));
    expect(out.map((o) => o.sourceKey).sort()).toEqual(["#album uno", "#other"]);
    expect(out.find((o) => o.sourceKey === "#album uno")?.rels).toEqual(["a.mp3", "b.mp3"]);
  });

  it("root files without an album tag go to '#unknown'", () => {
    const rels = ["a.mp3", "b.mp3"];
    const out = splitByTags(group(rels), tags(rels, [null, null]));
    expect(out).toHaveLength(1);
    expect(out[0]?.sourceKey).toBe("#unknown");
  });

  it("files of a mixed folder use '<folder prefix>#<album>' keys", () => {
    const g = groupFolders(P, ["Artist/x.mp3", "Artist/Album/01.mp3"], []);
    const parent = byFolder(g, "Artist");
    const out = splitByTags(parent, new Map([["Artist/x.mp3", "Single"]]));
    expect(out[0]?.sourceKey).toBe("music/Artist/#single");
  });

  it("albumSlug folds case, diacritics and separators", () => {
    expect(albumSlug("  Café  Del Mar ")).toBe("cafe del mar");
    expect(albumSlug("AC/DC #1")).toBe("ac-dc -1");
    expect(albumSlug(null)).toBe("unknown");
    expect(albumSlug("   ")).toBe("unknown");
  });
});

describe("folderKeyOf", () => {
  it("returns the folder prefix of a tag-split key and leaves folder keys alone", () => {
    expect(folderKeyOf("music/Artist/Album/")).toBe("music/Artist/Album/");
    expect(folderKeyOf("music/Artist/#live at x")).toBe("music/Artist/");
    expect(folderKeyOf("#unknown")).toBe("");
    expect(folderKeyOf("music/#a")).toBe("music/");
  });
});
