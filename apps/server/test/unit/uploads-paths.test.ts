import { describe, expect, it } from "vitest";
import { parseTitleFolder } from "../../src/scan/folder-names.js";
import { groupBooks } from "../../src/scan/group.js";
import { groupFolders } from "../../src/scan/music-group.js";
import { mergeAlbum } from "../../src/scan/music-merge.js";
import { emptyTags, type TrackTags } from "../../src/scan/music-tags.js";
import {
  buildTitleFolder,
  chunkCount,
  classifyName,
  dedupeNames,
  foldName,
  MAX_KEY_BYTES,
  MAX_PARTS,
  type PlanFile,
  partLength,
  planBook,
  planMusic,
  reuseFolder,
  sanitizeFileName,
  sanitizeSegment,
} from "../../src/uploads/paths.js";

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const none = async () => [] as string[];
const tags = (t: Partial<TrackTags>): TrackTags => ({ ...emptyTags(), ...t });
const audio = (index: number, name: string, t: Partial<TrackTags> = {}, raw = {}): PlanFile => ({
  index,
  name,
  kind: "audio",
  tags: tags(t),
  rawTags: raw,
});
const cover = (index: number, name = "front.png"): PlanFile => ({
  index,
  name,
  kind: "cover",
  tags: null,
  rawTags: {},
});

describe("segment hygiene", () => {
  it.each([
    ["..", "Unknown"],
    [".", "Unknown"],
    ["", "Unknown"],
    ["a/b", "a_b"],
    ['a\\b:c*d?e"f<g>h|i', "a_b_c_d_e_f_g_h_i"],
    ["trailing dots...", "trailing dots"],
    ["  lead and trail  ", "lead and trail"],
    [".hidden", "hidden"],
    ["tab\tand\u0000nul\u001fx", "tabandnulx"],
    ["a    b", "a b"],
    ["CON", "CON_"],
    ["nul", "nul_"],
    ["COM3", "COM3_"],
    ["foo..bar", "foo.bar"],
  ])("%j -> %j", (input, want) => {
    expect(sanitizeSegment(input)).toBe(want);
  });

  it("caps a 300-byte name at 120 bytes on a character boundary", () => {
    const out = sanitizeSegment("é".repeat(150));
    expect(bytes(out)).toBeLessThanOrEqual(120);
    expect(out).toMatch(/^é+$/u);
    expect(bytes(sanitizeSegment("x".repeat(300)))).toBe(120);
  });

  it("keeps RTL text and combining marks, normalises to NFC, drops bidi overrides", () => {
    expect(sanitizeSegment("שלום עולם")).toBe("שלום עולם");
    expect(sanitizeSegment("é")).toBe("é");
    expect(sanitizeSegment("a‮b")).toBe("ab");
    expect(sanitizeSegment("a‏b")).toBe("a‏b");
  });

  it("keeps the extension and bounds the whole file name", () => {
    expect(sanitizeFileName("Part 1.MP3")).toBe("Part 1.mp3");
    expect(sanitizeFileName("CON.mp3")).toBe("CON_.mp3");
    expect(bytes(sanitizeFileName(`${"y".repeat(300)}.m4b`))).toBeLessThanOrEqual(120);
    expect(sanitizeFileName("a/../b.mp3")).not.toContain("..");
  });

  it("numbers duplicate names inside a session", () => {
    expect(dedupeNames(["a.mp3", "A.mp3", "b.mp3", "a.mp3"])).toEqual([
      "a.mp3",
      "A (2).mp3",
      "b.mp3",
      "a (3).mp3",
    ]);
  });

  it("folds case, diacritics and whitespace for folder reuse", () => {
    expect(foldName("  Émile   ZOLA ")).toBe("emile zola");
    expect(reuseFolder("homer", ["Homer", "Other"])).toBe("Homer");
    expect(reuseFolder("Zoë", ["Zoe"])).toBe("Zoe");
    expect(reuseFolder("New", ["Old"])).toBe("New");
  });
});

describe("chunk math", () => {
  const C = 5 * 1024 * 1024;
  it("counts and lengths around the boundaries", () => {
    expect(chunkCount(1, C)).toBe(1);
    expect(partLength(1, C, 1)).toBe(1);
    expect(chunkCount(C, C)).toBe(1);
    expect(partLength(C, C, 1)).toBe(C);
    expect(chunkCount(C + 1, C)).toBe(2);
    expect(partLength(C + 1, C, 1)).toBe(C);
    expect(partLength(C + 1, C, 2)).toBe(1);
    expect(chunkCount(3 * C, C)).toBe(3);
    expect(partLength(3 * C, C, 3)).toBe(C);
    expect(partLength(3 * C, C, 4)).toBe(0);
    expect(partLength(3 * C, C, 0)).toBe(0);
  });
  it("a last part may be shorter than 5 MiB and the lengths add up", () => {
    const size = 12 * 1024 * 1024 + 7;
    const n = chunkCount(size, C);
    let sum = 0;
    for (let i = 1; i <= n; i++) sum += partLength(size, C, i);
    expect(sum).toBe(size);
    expect(partLength(size, C, n)).toBe(2 * 1024 * 1024 + 7);
  });
  it("more than 10 000 parts is detectable", () => {
    expect(chunkCount(5 * 1024 ** 3, C)).toBeLessThanOrEqual(MAX_PARTS);
    expect(chunkCount(50_001 * C, C)).toBeGreaterThan(MAX_PARTS);
  });
});

describe("file classification", () => {
  it("accepts per kind and refuses the rest", () => {
    expect(classifyName("book", "a.m4b")).toMatchObject({ ok: true, kind: "audio" });
    expect(classifyName("music", "a.m4b").ok).toBe(false);
    expect(classifyName("book", "a.wav").ok).toBe(false);
    expect(classifyName("music", "a.wav").ok).toBe(true);
    expect(classifyName("music", "notes.txt").ok).toBe(false);
    expect(classifyName("book", "front.PNG")).toMatchObject({ ok: true, kind: "cover" });
    expect(classifyName("book", "AlbumArt_{ABC}_Large.jpg").ok).toBe(false);
  });
});

describe("book placement round trip with the scanner", () => {
  const roundTrip = async (hints: Record<string, string>, files: PlanFile[]) => {
    const plan = await planBook(files, hints, none, 6);
    const rels = plan.placements.map((p) => p.rel);
    const audioRels = rels.filter((r) => !/cover\./.test(r));
    const coverRels = rels.filter((r) => /cover\./.test(r));
    return { plan, groups: groupBooks("books/", audioRels, coverRels) };
  };

  it("author, series, sequence, title, year, narrator", async () => {
    const { groups } = await roundTrip(
      {
        author: "Brandon Sanderson",
        series: "Stormlight",
        sequence: "2",
        title: "Words of Radiance",
        year: "2014",
        narrator: "Kate Reading",
      },
      [audio(0, "Part 2.mp3"), audio(1, "Part 10.mp3"), cover(2)],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.folder).toEqual({
      author: "Brandon Sanderson",
      series: "Stormlight",
      sequence: "2",
      title: "Words of Radiance",
      year: 2014,
      narrator: "Kate Reading",
    });
    expect(groups[0]?.audioKeys).toEqual([
      "books/Brandon Sanderson/Stormlight/2 - Words of Radiance (2014) {Kate Reading}/Part 2.mp3",
      "books/Brandon Sanderson/Stormlight/2 - Words of Radiance (2014) {Kate Reading}/Part 10.mp3",
    ]);
    expect(groups[0]?.coverKey).toMatch(/cover\.png$/);
  });

  it("no author and no series: the book folder sits under the library root", async () => {
    const { groups } = await roundTrip({ title: "Plain Title" }, [audio(0, "x.mp3")]);
    expect(groups[0]?.folder).toMatchObject({ author: null, series: null, title: "Plain Title" });
  });

  it("author without series; a sequence is not written without a series", async () => {
    const { groups } = await roundTrip({ author: "Homer", title: "The Odyssey", sequence: "3" }, [
      audio(0, "a.mp3"),
    ]);
    expect(groups[0]?.folder).toMatchObject({
      author: "Homer",
      series: null,
      sequence: null,
      title: "The Odyssey",
    });
  });

  it("hints win over tags; without hints the tags and then the file name decide", async () => {
    const t = { albumArtist: "Tagged Author; Other", album: "Tagged Album", title: "T" };
    const raw = { series: "Tagged Series", "series-part": "4" };
    const a = await planBook([audio(0, "01 Name.mp3", t, raw)], { author: "Typed" }, none);
    expect(a.placements[0]?.folder).toBe("Typed/Tagged Series/4 - Tagged Album/");
    const b = await planBook([audio(0, "07 - The Name.mp3")], {}, none);
    expect(b.placements[0]?.folder).toBe("The Name/");
    const c = await planBook([audio(0, "x.mp3", { title: "Only Title" })], {}, none);
    expect(c.placements[0]?.folder).toBe("Only Title/");
  });

  it("reuses an existing folder spelling and rejects a second cover", async () => {
    const lookup = async (p: string) => (p === "" ? ["Homer"] : []);
    const plan = await planBook(
      [audio(0, "a.mp3"), cover(1), cover(2, "other.jpg")],
      { author: "homer", title: "Iliad" },
      lookup,
    );
    expect(plan.placements[0]?.folder).toBe("Homer/Iliad/");
    expect(plan.rejections).toEqual([{ index: 2, code: "duplicate_cover" }]);
  });

  it("keeps the whole key within 1000 bytes by shortening the title first", async () => {
    const plan = await planBook(
      [audio(0, `${"n".repeat(100)}.mp3`)],
      {
        author: "A".repeat(120),
        series: "S".repeat(120),
        title: "T".repeat(300),
      },
      none,
      900 - 360,
    );
    const rel = plan.placements[0]?.rel as string;
    expect(bytes(rel) + 540).toBeLessThanOrEqual(MAX_KEY_BYTES);
    expect(rel.startsWith(`${"A".repeat(120)}/${"S".repeat(120)}/`)).toBe(true);
  });

  it("title folder builder is the inverse of parseTitleFolder", () => {
    const f = buildTitleFolder({
      title: "Dune",
      series: "Dune",
      sequence: "1.5",
      year: "1965",
      narrator: "S. Brick",
    });
    expect(parseTitleFolder(f, true)).toMatchObject({
      title: "Dune",
      sequence: "1.5",
      year: 1965,
      narrator: "S. Brick",
    });
  });
});

describe("music placement round trip with the scanner", () => {
  /** Read the plan back the way the scanner does: folder hints, then tags win. */
  const readBack = (plan: Awaited<ReturnType<typeof planMusic>>, files: PlanFile[]) => {
    const rels = plan.placements.map((p) => p.rel);
    const byFolder = groupFolders("music/", rels, []);
    return byFolder.map((g) => {
      const members = g.audioRels.map((rel) => {
        const p = plan.placements.find((x) => x.rel === rel);
        const f = files.find((x) => x.index === p?.index) as PlanFile;
        return { rel, tags: f.tags as TrackTags, discFolder: null };
      });
      return { g, rec: mergeAlbum(members, g.hints) };
    });
  };

  it("album artist from tags (majority), plus folder hints agree", async () => {
    const files = [
      audio(0, "1.mp3", {
        album: "Abbey Road",
        albumArtist: "The Beatles",
        artist: "The Beatles",
        title: "Come Together",
      }),
      audio(1, "2.mp3", {
        album: "Abbey Road",
        albumArtist: "The Beatles",
        artist: "George Harrison",
        title: "Something",
      }),
    ];
    const plan = await planMusic(files, {}, none);
    expect(plan.placements.map((p) => p.folder)).toEqual([
      "The Beatles/Abbey Road/",
      "The Beatles/Abbey Road/",
    ]);
    const [r] = readBack(plan, files);
    expect(r?.rec.albumArtist.name).toBe("The Beatles");
    expect(r?.rec.title).toBe("Abbey Road");
  });

  it("compilation flag and differing artists give Various Artists", async () => {
    const comp = [
      audio(0, "1.mp3", { album: "Mix", artist: "A", compilation: true }),
      audio(1, "2.mp3", { album: "Mix", artist: "B", compilation: true }),
    ];
    expect((await planMusic(comp, {}, none)).placements[0]?.folder).toBe("Various Artists/Mix/");
    const diff = [
      audio(0, "1.mp3", { album: "Mix2", artist: "A" }),
      audio(1, "2.mp3", { album: "Mix2", artist: "B" }),
    ];
    expect((await planMusic(diff, {}, none)).placements[0]?.folder).toBe("Various Artists/Mix2/");
  });

  it("one common artist and feat. folding", async () => {
    const files = [
      audio(0, "1.mp3", { album: "Feat", artist: "Miles Davis" }),
      audio(1, "2.mp3", { album: "Feat", artist: "Miles Davis feat. John Coltrane" }),
    ];
    const plan = await planMusic(files, {}, none);
    const [r] = readBack(plan, files);
    expect(r?.rec.albumArtist.name).toBe(plan.placements[0]?.folder.split("/")[0]);
  });

  it("untagged files: hints fill gaps; without hints Unknown Artist/Unknown Album", async () => {
    const files = [audio(0, "a.mp3"), audio(1, "b.mp3")];
    expect(
      (await planMusic(files, { artist: "Hinted", album: "Typed Album" }, none)).placements[0]
        ?.folder,
    ).toBe("Hinted/Typed Album/");
    expect((await planMusic(files, {}, none)).placements[0]?.folder).toBe(
      "Unknown Artist/Unknown Album/",
    );
  });

  it("hints never override tags", async () => {
    const files = [
      audio(0, "a.mp3", { album: "Tagged", artist: "Tag Artist", albumArtist: "Tag Artist" }),
    ];
    const plan = await planMusic(files, { artist: "Typed", album: "Typed" }, none);
    expect(plan.placements[0]?.folder).toBe("Tag Artist/Tagged/");
  });

  it("several albums become several folders; a cover needs exactly one album", async () => {
    const two = [
      audio(0, "a.mp3", { album: "One", artist: "X" }),
      audio(1, "b.mp3", { album: "Two", artist: "X" }),
      cover(2),
    ];
    const plan = await planMusic(two, {}, none);
    expect(plan.placements.map((p) => p.folder)).toEqual(["X/One/", "X/Two/"]);
    expect(plan.rejections).toEqual([{ index: 2, code: "ambiguous_cover" }]);
    const one = await planMusic(
      [audio(0, "a.mp3", { album: "One", artist: "X" }), cover(1), cover(2, "b.png")],
      {},
      none,
    );
    expect(one.placements.find((p) => p.index === 1)?.rel).toBe("X/One/cover.png");
    expect(one.rejections).toEqual([{ index: 2, code: "duplicate_cover" }]);
  });

  it("reuses an existing artist and album folder spelling", async () => {
    const lookup = async (p: string) =>
      p === "" ? ["Pink Floyd"] : p === "Pink Floyd/" ? ["Animals"] : [];
    const plan = await planMusic(
      [audio(0, "a.mp3", { album: "animals", artist: "pink floyd" })],
      {},
      lookup,
    );
    expect(plan.placements[0]?.folder).toBe("Pink Floyd/Animals/");
  });
});
