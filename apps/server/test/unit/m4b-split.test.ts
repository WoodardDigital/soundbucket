import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupBooks } from "../../src/scan/group.js";
import { bookTag, decideSplit, namesLookLikeParts, splitGroup } from "../../src/scan/split.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

const P = "books/";
const f = (key: string, tags: Record<string, string> | null) => ({ key, tags });

describe("groupBooks: split candidates", () => {
  it("marks a folder of two or more .m4b files only", () => {
    const g = groupBooks(
      P,
      ["JP/A.m4b", "JP/B.m4b", "X/1.mp3", "X/2.mp3", "Y/Only.m4b", "Z/a.m4b", "Z/b.mp3"],
      [],
    );
    const by = Object.fromEntries(g.map((x) => [x.sourceKey, x.splitCandidate === true]));
    expect(by).toEqual({
      "books/JP/": true,
      "books/X/": false,
      "books/Y/": false,
      "books/Z/": false,
    });
  });
});

describe("bookTag / namesLookLikeParts", () => {
  it("prefers album, falls back to title, folds case and space", () => {
    expect(bookTag({ album: "  Maps  of Meaning ", title: "x" })).toBe("maps of meaning");
    expect(bookTag({ title: "Hello" })).toBe("hello");
    expect(bookTag({})).toBe("");
    expect(bookTag(null)).toBe("");
  });
  it("recognises parts of one book", () => {
    for (const set of [
      ["Part 1", "Part 2"],
      ["Book Pt 01", "Book Pt 02"],
      ["Disc 1", "Disc 2"],
      ["CD1", "CD2"],
      ["Book 1 - Part 3", "Book 1 - Part 4"],
      ["Dune 1", "Dune 2"],
      ["01", "02"],
    ])
      expect(namesLookLikeParts(set), set.join()).toBe(true);
  });
  it("rejects distinct titles", () => {
    expect(namesLookLikeParts(["Maps of Meaning", "We Who Wrestle with God"])).toBe(false);
    expect(namesLookLikeParts(["Dune 1", "Emma 2"])).toBe(false);
    expect(namesLookLikeParts(["Part 1", "Epilogue"])).toBe(false);
    expect(namesLookLikeParts(["Only"])).toBe(false);
  });
});

describe("decideSplit", () => {
  it("splits when albums differ", () => {
    expect(decideSplit([f("a/1.m4b", { album: "Maps" }), f("a/2.m4b", { album: "Rules" })])).toBe(
      "split",
    );
  });
  it("merges when albums are all equal", () => {
    expect(
      decideSplit([f("a/Part 1.m4b", { album: "Maps" }), f("a/Part 2.m4b", { album: " MAPS " })]),
    ).toBe("merge");
    // equal albums win over names that look unrelated
    expect(decideSplit([f("a/x.m4b", { album: "Maps" }), f("a/y.m4b", { title: "maps" })])).toBe(
      "merge",
    );
  });
  it("falls back to names when tags are missing", () => {
    expect(decideSplit([f("a/Part 1.m4b", {}), f("a/Part 2.m4b", null)])).toBe("merge");
    expect(decideSplit([f("a/Maps.m4b", {}), f("a/Rules.m4b", {})])).toBe("split");
    expect(decideSplit([f("a/Maps.m4b", { album: "M" }), f("a/Rules.m4b", {})])).toBe("split");
  });
  it("keeps the prior layout when a probe failed", () => {
    const fs = [f("a/Maps.m4b", { album: "M" }), f("a/Rules.m4b", null)];
    expect(decideSplit(fs, "merge")).toBe("merge");
    expect(decideSplit(fs, null)).toBe("split");
  });
});

describe("splitGroup", () => {
  it("builds one book per file with author/series from the folder", () => {
    const [g] = groupBooks(
      P,
      ["Jordan Peterson/A.m4b", "Jordan Peterson/B.m4b"],
      ["Jordan Peterson/cover.jpg"],
    );
    const parts = splitGroup(
      P,
      g as never,
      new Map<string, Record<string, string>>([
        ["books/Jordan Peterson/A.m4b", { album: "Alpha", title: "t" }],
        ["books/Jordan Peterson/B.m4b", {}],
      ]),
    );
    expect(parts.map((p) => p.sourceKey)).toEqual([
      "books/Jordan Peterson/A.m4b",
      "books/Jordan Peterson/B.m4b",
    ]);
    expect(parts.map((p) => p.folder.title)).toEqual(["Alpha", "B"]);
    expect(parts[0]?.folder.author).toBe("Jordan Peterson");
    expect(parts[0]?.folder.series).toBeNull();
    expect(parts[0]?.preferEmbeddedCover).toBe(true);
    expect(parts[0]?.coverKey).toBe("books/Jordan Peterson/cover.jpg");
  });
  it("takes author and series from two levels, and parses the file name", () => {
    const [g] = groupBooks(P, ["Au/Ser/2 - Two (2019).m4b", "Au/Ser/3 - Three.m4b"], []);
    const parts = splitGroup(P, g as never, new Map());
    expect(parts[0]?.folder).toMatchObject({
      author: "Au",
      series: "Ser",
      sequence: "2",
      year: 2019,
    });
  });
});

// --- scanner level (fake Drive) ------------------------------------------------------------------

const tagsByName = new Map<string, Record<string, string>>();
const probe = async (key: string) => ({
  ok: true as const,
  result: {
    durationMs: 3_600_000,
    bitrate: 32_000,
    codec: "aac",
    sampleRate: 22_050,
    channels: 1,
    tags: tagsByName.get(key.slice(key.lastIndexOf("/") + 1)) ?? {},
    chapters: [],
    attachedPicStream: null,
  },
});

let e: DriveMediaEnv;
beforeEach(async () => {
  tagsByName.clear();
  e = await makeDriveMediaEnv({ probeFile: probe as never });
});
afterEach(async () => {
  await e.cleanup();
});

async function libWith(layout: Record<string, string[]>) {
  const root = e.fake.addFolder("Audio");
  const folders = new Map<string, string>();
  for (const [path, names] of Object.entries(layout)) {
    let parent = root.id;
    let at = "";
    for (const seg of path.split("/").filter(Boolean)) {
      at += `/${seg}`;
      let id = folders.get(at);
      if (!id) {
        id = e.fake.addFolder(seg, { parents: [parent] }).id;
        folders.set(at, id);
      }
      parent = id;
    }
    for (const n of names) e.fake.addFile(n, `${path}/${n}`, { parents: [parent] });
  }
  const alice = await e.user("alice");
  const lib = await e.library(alice, root);
  await e.scans.idle();
  return lib;
}

const books = (libraryId: string) =>
  e.opened.db.all<{ source_key: string; title: string; n: number; author: string | null }>(
    sql`SELECT i.source_key, i.title,
          (SELECT COUNT(*) FROM book_files b WHERE b.item_id = i.id) n,
          (SELECT GROUP_CONCAT(a.name) FROM item_people ba JOIN people a ON a.id = ba.person_id WHERE ba.item_id = i.id AND ba.role = 'author') author
        FROM items i WHERE i.library_id = ${libraryId} ORDER BY i.source_key`,
  );
const rel = (k: string, id: string) => k.slice(`drive/${id}/`.length);

describe("scanner: loose .m4b files in one folder", () => {
  it("splits the Jordan Peterson layout into one book per file", async () => {
    tagsByName.set("12 Rules.m4b", { album: "12 Rules for Life" });
    tagsByName.set("Maps.m4b", { album: "Maps of Meaning" });
    tagsByName.set("Wrestle.m4b", { title: "We Who Wrestle with God" });
    tagsByName.set("Beyond Order.m4b", { album: "Beyond Order" });
    const lib = await libWith({
      "Jordan Peterson": ["12 Rules.m4b", "Maps.m4b", "Wrestle.m4b"],
      "Jordan Peterson/BeyondOrder": ["Beyond Order.m4b"],
    });
    const rows = books(lib.id);
    expect(rows.map((r) => [rel(r.source_key, lib.id), r.title, r.n, r.author])).toEqual([
      ["Jordan Peterson/12 Rules.m4b", "12 Rules for Life", 1, "Jordan Peterson"],
      ["Jordan Peterson/BeyondOrder/", "BeyondOrder", 1, "Jordan Peterson"],
      ["Jordan Peterson/Maps.m4b", "Maps of Meaning", 1, "Jordan Peterson"],
      ["Jordan Peterson/Wrestle.m4b", "We Who Wrestle with God", 1, "Jordan Peterson"],
    ]);
  });

  it("keeps Part 1 / Part 2 with the same album as one book", async () => {
    tagsByName.set("Part 1.m4b", { album: "Big Book" });
    tagsByName.set("Part 2.m4b", { album: "Big Book" });
    const lib = await libWith({ "Au/Big Book": ["Part 1.m4b", "Part 2.m4b"] });
    const rows = books(lib.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Big Book", n: 2 });
  });

  it("leaves a single .m4b, many mp3s and a mixed folder alone", async () => {
    const lib = await libWith({
      "Au/One": ["Only.m4b"],
      "Au/Mp3s": ["01.mp3", "02.mp3", "03.mp3"],
      "Au/Mixed": ["a.m4b", "b.m4b", "c.mp3"],
    });
    expect(books(lib.id).map((r) => [rel(r.source_key, lib.id), r.n])).toEqual([
      ["Au/Mixed/", 3],
      ["Au/Mp3s/", 3],
      ["Au/One/", 1],
    ]);
  });

  it("rescans cleanly: a previously merged folder becomes per-file books, no orphans", async () => {
    // The pre-existing production state: two unrelated files merged because their tags agreed
    // (or were not read). Tags that now differ must resplit on a plain rescan.
    tagsByName.set("Maps.m4b", { album: "Same" });
    tagsByName.set("Rules.m4b", { album: "Same" });
    const lib = await libWith({ Au: ["Maps.m4b", "Rules.m4b"] });
    expect(books(lib.id).map((r) => [rel(r.source_key, lib.id), r.n])).toEqual([["Au/", 2]]);

    tagsByName.set("Maps.m4b", { album: "Maps of Meaning" });
    tagsByName.set("Rules.m4b", { album: "12 Rules" });
    e.scans.start({ id: lib.id }, { trigger: "manual" });
    await e.scans.idle();
    expect(books(lib.id).map((r) => [rel(r.source_key, lib.id), r.title, r.n])).toEqual([
      ["Au/Maps.m4b", "Maps of Meaning", 1],
      ["Au/Rules.m4b", "12 Rules", 1],
    ]);
    // Already split: a further scan keeps it, and a full scan too.
    e.scans.start({ id: lib.id }, { trigger: "manual" });
    await e.scans.idle();
    e.scans.start({ id: lib.id }, { trigger: "manual", full: true });
    await e.scans.idle();
    expect(books(lib.id)).toHaveLength(2);
    const orphans = e.opened.db.all<{ n: number }>(
      sql`SELECT COUNT(*) n FROM files f WHERE f.library_id = ${lib.id}
          AND NOT EXISTS (SELECT 1 FROM book_files b WHERE b.file_id = f.id)`,
    );
    expect(orphans[0]?.n).toBe(0);
  });
});
