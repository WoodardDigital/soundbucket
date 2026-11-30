import { describe, expect, it } from "vitest";
import { ftsQuery } from "../../src/items/search.js";
import { redactUrls } from "../../src/lib/redact.js";
import { buildChapters } from "../../src/scan/chapters.js";
import { jpegSize } from "../../src/scan/covers.js";
import { parseTitleFolder } from "../../src/scan/folder-names.js";
import { groupBooks, orderByTags } from "../../src/scan/group.js";
import { classifyKey, naturalCompare, normalizeEtag } from "../../src/scan/keys.js";
import { mergeMetadata, sortName, sortTitle, splitNames } from "../../src/scan/metadata.js";
import { parseProbeJson } from "../../src/scan/probe.js";
import { planRelinks, signature } from "../../src/scan/relink.js";

const P = "books/";

describe("classifyKey", () => {
  it("classifies audio, covers, ignored and other", () => {
    expect(classifyKey("A/B/x.M4B")).toBe("audio");
    expect(classifyKey("A/B/x.flac")).toBe("audio");
    expect(classifyKey("A/B/Cover.JPG")).toBe("cover");
    expect(classifyKey("A/B/poster.webp")).toBe("cover");
    expect(classifyKey("A/B/random.jpg")).toBe("other");
    expect(classifyKey("A/B/notes.txt")).toBe("other");
    expect(classifyKey("A/B/")).toBe("ignored");
    expect(classifyKey("A/.hidden/x.mp3")).toBe("ignored");
    expect(classifyKey("A/@eaDir/x.mp3")).toBe("ignored");
    expect(classifyKey("A/Thumbs.db")).toBe("ignored");
    expect(classifyKey("desktop.ini")).toBe("ignored");
    expect(classifyKey("A/._x.mp3")).toBe("ignored");
  });
  it("normalises etags", () => {
    expect(normalizeEtag('"abc"')).toBe("abc");
    expect(normalizeEtag('W/"abc"')).toBe("abc");
    expect(normalizeEtag(undefined)).toBeNull();
  });
});

describe("naturalCompare", () => {
  it("sorts digit runs numerically", () => {
    const l = ["Part 10.mp3", "Part 2.mp3", "Part 1.mp3"].sort(naturalCompare);
    expect(l).toEqual(["Part 1.mp3", "Part 2.mp3", "Part 10.mp3"]);
  });
  it("sorts disc folders by number", () => {
    expect(["Disc 10/a.mp3", "Disc 2/a.mp3"].sort(naturalCompare)[0]).toBe("Disc 2/a.mp3");
  });
});

describe("parseTitleFolder", () => {
  it("parses sequence, year and narrator", () => {
    expect(parseTitleFolder("Vol 1 - 1983 - The Colour of Magic {Nigel Planer}", true)).toEqual({
      title: "The Colour of Magic",
      sequence: "1",
      year: 1983,
      narrator: "Nigel Planer",
    });
    expect(parseTitleFolder("Vol. 2.5 - Title", true).sequence).toBe("2.5");
    expect(parseTitleFolder("3 - Title (2019)", true)).toMatchObject({
      sequence: "3",
      year: 2019,
      title: "Title",
    });
    expect(parseTitleFolder("2019 - Title", false)).toMatchObject({ year: 2019, title: "Title" });
  });
  it("keeps the sequence in the title when there is no series", () => {
    expect(parseTitleFolder("1 - Title", false)).toMatchObject({
      sequence: null,
      title: "1 - Title",
    });
  });
});

describe("groupBooks", () => {
  const g = (audio: string[], covers: string[] = []) => groupBooks(P, audio, covers);

  it("Author/Title", () => {
    const [b] = g(["Jane/Emma/a.m4b"]);
    expect(b).toMatchObject({
      sourceKey: "books/Jane/Emma/",
      audioKeys: ["books/Jane/Emma/a.m4b"],
    });
    expect(b?.folder).toMatchObject({ author: "Jane", series: null, title: "Emma" });
  });
  it("Author/Series/Title", () => {
    const [b] = g(["Terry/Discworld/Vol 1 - Colour/a.mp3"]);
    expect(b?.folder).toMatchObject({
      author: "Terry",
      series: "Discworld",
      sequence: "1",
      title: "Colour",
    });
  });
  it("loose root file is its own book", () => {
    const groups = g(["One.mp3", "Two.mp3"]);
    expect(groups.map((x) => x.sourceKey)).toEqual(["books/One.mp3", "books/Two.mp3"]);
    expect(groups[0]?.folder.title).toBeNull();
  });
  it("a book folder under the root has no author", () => {
    expect(g(["Title/a.mp3"])[0]?.folder).toMatchObject({
      author: null,
      series: null,
      title: "Title",
    });
  });
  it("merges disc folders into the book", () => {
    const groups = g(["A/T/CD 1/a.mp3", "A/T/CD 2/a.mp3", "A/T/Disc 10/a.mp3", "A/T/Part 3/b.mp3"]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sourceKey).toBe("books/A/T/");
    expect(groups[0]?.audioKeys.map((k) => k.slice(8))).toEqual([
      "T/CD 1/a.mp3",
      "T/CD 2/a.mp3",
      "T/Disc 10/a.mp3",
      "T/Part 3/b.mp3",
    ]);
  });
  it("makes a book of every folder holding audio (nested books)", () => {
    const groups = g(["A/T/a.mp3", "A/T/Sub/b.mp3"]);
    expect(groups.map((x) => x.sourceKey)).toEqual(["books/A/T/", "books/A/T/Sub/"]);
  });
  it("warns beyond two levels above the book", () => {
    const [b] = g(["A/S/X/Y/a.mp3"]);
    expect(b?.folder).toMatchObject({ author: "A", series: "S", title: "Y" });
    expect(b?.warnings).toHaveLength(1);
  });
  it("prefers cover over folder over front and jpg over png", () => {
    const [b] = g(
      ["A/T/a.mp3"],
      ["A/T/folder.jpg", "A/T/cover.png", "A/T/cover.jpg", "A/T/Sub/cover.jpg"],
    );
    expect(b?.coverKey).toBe("books/A/T/cover.jpg");
    expect(g(["A/T/a.mp3"], ["A/T/folder.jpg", "A/T/front.jpg"])[0]?.coverKey).toBe(
      "books/A/T/folder.jpg",
    );
  });
  it("sorts files naturally", () => {
    const [b] = g(["A/T/Part 10.mp3", "A/T/Part 2.mp3"]);
    expect(b?.audioKeys[0]).toBe("books/A/T/Part 2.mp3");
  });
  it("orders by disc and track tags when every file has them", () => {
    const files = [
      { key: "a", disc: 2, track: 1 },
      { key: "b", disc: 1, track: 2 },
      { key: "c", disc: 1, track: 1 },
    ];
    expect(orderByTags(files).map((f) => f.key)).toEqual(["c", "b", "a"]);
    const partial = [
      { key: "a", disc: null, track: 3 },
      { key: "b", disc: null, track: null },
    ];
    expect(orderByTags(partial).map((f) => f.key)).toEqual(["a", "b"]);
  });
});

describe("metadata", () => {
  const group = (
    folder: Partial<ReturnType<typeof groupBooks>[number]["folder"]>,
    keys = ["books/x/a.mp3"],
  ) => ({
    sourceKey: "books/x/",
    audioKeys: keys,
    coverKey: null,
    folder: {
      author: null,
      series: null,
      sequence: null,
      title: null,
      year: null,
      narrator: null,
      ...folder,
    },
    warnings: [],
  });

  it("folder beats tags; tags fill gaps", () => {
    const m = mergeMetadata(
      group({ author: "Folder Author", title: "Folder Title", narrator: "N1 & N2", year: 2001 }),
      {
        album: "Tag Album",
        artist: "Tag Artist",
        narrator: "Tag N",
        date: "1999-01-01",
        description: "d",
        asin: "B00X",
      },
      true,
    );
    expect(m).toMatchObject({
      title: "Folder Title",
      authors: ["Folder Author"],
      narrators: ["N1", "N2"],
      publishYear: 2001,
      description: "d",
      asin: "B00X",
    });
  });
  it("falls back through album, title tag, basename", () => {
    expect(mergeMetadata(group({}), { album: "Al", title: "Ti" }, true).title).toBe("Al");
    expect(mergeMetadata(group({}), { title: "Ti" }, true).title).toBe("Ti");
    expect(mergeMetadata(group({}), { title: "Ti" }, false).title).toBe("a");
  });
  it("uses tag authors, series and year", () => {
    const m = mergeMetadata(
      group({ title: "T" }),
      { album_artist: "A; B & C", series: "S", "series-part": "2", year: "2020", composer: "Nar" },
      true,
    );
    expect(m.authors).toEqual(["A", "B", "C"]);
    expect(m.series).toEqual({ name: "S", sequence: "2" });
    expect(m.publishYear).toBe(2020);
    expect(m.narrators).toEqual(["Nar"]);
  });
  it("sort_title and sort_name", () => {
    expect(sortTitle("The Éclair")).toBe("eclair");
    expect(sortTitle("A Tale")).toBe("tale");
    expect(sortTitle("The")).toBe("the");
    expect(sortName("Jane Austen")).toBe("Austen, Jane");
    expect(sortName("Ursula K. Le Guin")).toBe("Guin, Ursula K. Le");
    expect(sortName("Plato")).toBe("Plato");
    expect(splitNames("A & B; A")).toEqual(["A", "B"]);
  });
});

describe("buildChapters", () => {
  it("shifts embedded chapters by the file offset", () => {
    const out = buildChapters(
      [
        {
          offsetMs: 0,
          durationMs: 10_000,
          chapters: [
            { startMs: 0, endMs: 4000, title: "One" },
            { startMs: 4000, endMs: 10_000, title: null },
          ],
          titleTag: null,
          baseName: "a",
        },
        { offsetMs: 10_000, durationMs: 5000, chapters: [], titleTag: "Epilogue", baseName: "b" },
      ],
      15_000,
    );
    expect(out).toEqual([
      { startMs: 0, endMs: 4000, title: "One" },
      { startMs: 4000, endMs: 10_000, title: "Chapter 2" },
      { startMs: 10_000, endMs: 15_000, title: "Epilogue" },
    ]);
  });
  it("one chapter per file without chapters, titled from basename", () => {
    const out = buildChapters(
      [
        { offsetMs: 0, durationMs: 100, chapters: [], titleTag: null, baseName: "01 - Intro" },
        {
          offsetMs: 100,
          durationMs: 100,
          chapters: [{ startMs: 0, endMs: 100, title: "X" }],
          titleTag: "From Tag",
          baseName: "02",
        },
      ],
      200,
    );
    expect(out.map((c) => c.title)).toEqual(["Intro", "From Tag"]);
  });
  it("a single file without chapters has none", () => {
    expect(
      buildChapters(
        [{ offsetMs: 0, durationMs: 100, chapters: [], titleTag: null, baseName: "a" }],
        100,
      ),
    ).toEqual([]);
  });
  it("makes the result monotonic", () => {
    const out = buildChapters(
      [
        {
          offsetMs: 0,
          durationMs: 100,
          chapters: [
            { startMs: 50, endMs: 90, title: "B" },
            { startMs: 0, endMs: 70, title: "A" },
            { startMs: 90, endMs: 90, title: "zero" },
            { startMs: 90, endMs: 500, title: "C" },
          ],
          titleTag: null,
          baseName: "a",
        },
      ],
      100,
    );
    expect(out).toEqual([
      { startMs: 0, endMs: 50, title: "A" },
      { startMs: 50, endMs: 90, title: "B" },
      { startMs: 90, endMs: 100, title: "C" },
    ]);
  });
});

describe("parseProbeJson", () => {
  it("extracts what the scanner needs", () => {
    const r = parseProbeJson(
      JSON.stringify({
        format: { duration: "12.3456", bit_rate: "64000", tags: { TITLE: "T", Artist: "A" } },
        streams: [
          { index: 0, codec_type: "audio", codec_name: "aac", sample_rate: "44100", channels: 2 },
          { index: 1, codec_type: "video", disposition: { attached_pic: 1 } },
        ],
        chapters: [{ start_time: "0.000", end_time: "5.5", tags: { title: "One" } }],
      }),
    );
    expect(r).toMatchObject({
      durationMs: 12346,
      bitrate: 64000,
      codec: "aac",
      sampleRate: 44100,
      channels: 2,
      attachedPicStream: 1,
    });
    expect(r?.tags).toMatchObject({ title: "T", artist: "A" });
    expect(r?.chapters).toEqual([{ startMs: 0, endMs: 5500, title: "One" }]);
  });
  it("rejects garbage", () => {
    expect(parseProbeJson("nope")).toBeNull();
    expect(parseProbeJson("{}")).toBeNull();
  });
});

describe("jpegSize", () => {
  it("reads SOF dimensions", () => {
    const buf = Buffer.from("ffd8ffc0001108000a0014030111002102110311000000", "hex");
    expect(jpegSize(Buffer.concat([buf, Buffer.alloc(16)]))).toEqual({ width: 20, height: 10 });
    expect(jpegSize(Buffer.from("nope"))).toBeNull();
  });
});

describe("ftsQuery", () => {
  it("sanitises into prefix tokens", () => {
    expect(ftsQuery('foo "bar" OR baz*')).toBe('"foo"* "bar"* "OR"* "baz"*');
    expect(ftsQuery("Café déjà-vu")).toBe('"Café"* "déjà"* "vu"*');
    expect(ftsQuery("日本語")).toBe('"日本語"*');
  });
  it("returns null when nothing is searchable", () => {
    expect(ftsQuery("")).toBeNull();
    expect(ftsQuery('*"()-:^')).toBeNull();
  });
});

describe("redactUrls", () => {
  it("removes query strings and signatures", () => {
    const t = redactUrls(
      "http://h:9000/b/k.m4b?X-Amz-Signature=abcdef0123456789&X-Amz-Credential=x: Connection refused",
    );
    expect(t).not.toContain("X-Amz");
    expect(t).not.toContain("abcdef");
    expect(t).toContain("Connection refused");
  });
});

describe("relink planning", () => {
  const f = (size: number, etag: string | null) => ({ size, etag });
  const now = 1_000_000_000;
  const graceMs = 72 * 3_600_000;
  const lost = (
    itemId: string,
    files: [number, string | null][],
    missingSince: number | null = null,
  ) => ({
    itemId,
    files: files.map(([size, etag]) => ({ size, etag, missingSince })),
  });

  it("signature ignores order and paths, but not duplicates", () => {
    expect(signature([f(2, "b"), f(1, "a")])).toBe(signature([f(1, "a"), f(2, "b")]));
    expect(signature([f(1, "a"), f(1, "a")])).not.toBe(signature([f(1, "a")]));
    expect(signature([f(1, null)])).toBeNull();
    expect(signature([])).toBeNull();
  });
  it("re-links a unique match", () => {
    const plan = planRelinks({
      groups: [{ sourceKey: "new/", files: [f(2, "b"), f(1, "a")] }],
      lost: [
        lost("i1", [
          [1, "a"],
          [2, "b"],
        ]),
      ],
      now,
      graceMs,
    });
    expect(plan.relinks).toEqual([{ sourceKey: "new/", itemId: "i1" }]);
    expect(plan.ambiguous).toEqual([]);
  });
  it("does not match different bytes", () => {
    const plan = planRelinks({
      groups: [{ sourceKey: "new/", files: [f(1, "a2")] }],
      lost: [lost("i1", [[1, "a"]])],
      now,
      graceMs,
    });
    expect(plan.relinks).toEqual([]);
    expect(plan.ambiguous).toEqual([]);
  });
  it("is ambiguous with two lost items", () => {
    const plan = planRelinks({
      groups: [{ sourceKey: "new/", files: [f(1, "a")] }],
      lost: [lost("i1", [[1, "a"]]), lost("i2", [[1, "a"]])],
      now,
      graceMs,
    });
    expect(plan.relinks).toEqual([]);
    expect(plan.ambiguous).toEqual([{ sourceKey: "new/", lostItems: 2, newBooks: 1 }]);
  });
  it("is ambiguous with two new books", () => {
    const plan = planRelinks({
      groups: [
        { sourceKey: "n1/", files: [f(1, "a")] },
        { sourceKey: "n2/", files: [f(1, "a")] },
      ],
      lost: [lost("i1", [[1, "a"]])],
      now,
      graceMs,
    });
    expect(plan.relinks).toEqual([]);
    expect(plan.ambiguous.map((a) => a.sourceKey).sort()).toEqual(["n1/", "n2/"]);
  });
  it("ignores items missing longer than the grace period and files without etag", () => {
    const old = lost("i1", [[1, "a"]], now - graceMs - 1);
    const recent = lost("i2", [[3, "c"]], now - 1000);
    const plan = planRelinks({
      groups: [
        { sourceKey: "n1/", files: [f(1, "a")] },
        { sourceKey: "n2/", files: [f(3, "c")] },
        { sourceKey: "n3/", files: [f(4, null)] },
      ],
      lost: [old, recent, lost("i3", [[4, null]])],
      now,
      graceMs,
    });
    expect(plan.relinks).toEqual([{ sourceKey: "n2/", itemId: "i2" }]);
  });
});
