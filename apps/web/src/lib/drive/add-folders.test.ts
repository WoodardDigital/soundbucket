import { describe, expect, it } from "vitest";
import {
  addFoldersBlock,
  buildRows,
  createRequest,
  defaultName,
  guessKind,
  nameProblems,
  rowKindOptions,
  selectedRows,
} from "./add-folders";

describe("guessKind", () => {
  it.each([
    ["Music", "music", true],
    ["Audiobooks", "audiobooks", true],
    ["audiobook", "audiobooks", true],
    ["Books", "audiobooks", true],
    ["Sermons", "sermons", true],
    ["Preaching", "sermons", true],
    ["Messages", "sermons", true],
    ["My_Podcasts", "podcast", true],
    ["Holiday photos", "audiobooks", false],
  ])("%s", (name, kind, known) => {
    expect(guessKind(name)).toEqual({ kind, known });
  });
});

describe("defaultName", () => {
  it("keeps the folder name when it is free", () => {
    expect(defaultName("Music", "Drive", new Set(["Books"]))).toEqual({
      name: "Music",
      note: null,
    });
  });
  it("adds the top folder when taken, and numbers it if that is taken too", () => {
    const a = defaultName("Music", "Family", new Set(["Music"]));
    expect(a.name).toBe("Music (Family)");
    expect(a.note).toContain("already exists");
    expect(defaultName("Music", "Family", new Set(["Music", "Music (Family)"])).name).toBe(
      "Music (Family) 2",
    );
  });
});

describe("buildRows", () => {
  const rows = buildRows({
    entries: [
      { id: "f1", name: "Music" },
      { id: "f2", name: "Sermons" },
      { id: "f3", name: "Misc" },
      { id: "f4", name: "Podcasts" },
    ],
    topName: "Family",
    usedRootIds: new Set(["f4"]),
    takenNames: new Set(["Music"]),
  });
  it("prefills kind, selection and names", () => {
    expect(rows.map((r) => [r.folderName, r.kind, r.include, r.name])).toEqual([
      ["Music", "music", true, "Music (Family)"],
      ["Sermons", "sermons", true, "Sermons"],
      ["Misc", "audiobooks", false, "Misc"],
      ["Podcasts", "podcast", false, "Podcasts"],
    ]);
    expect(rows[0]?.nameNote).toContain("already exists");
  });
  it("marks folders that already root a library and never selects them", () => {
    expect(rows[3]?.alreadyLibrary).toBe(true);
    rows.forEach((r) => {
      r.include = true;
    });
    expect(selectedRows(rows).map((r) => r.id)).toEqual(["f1", "f2", "f3"]);
  });
});

describe("nameProblems and createRequest", () => {
  const mk = (id: string, name: string) => ({
    ...buildRows({
      entries: [{ id, name }],
      topName: "T",
      usedRootIds: new Set(),
      takenNames: new Set(),
    })[0],
    include: true,
    name,
  });
  it("flags empty, taken and repeated names", () => {
    const rows = [mk("a", ""), mk("b", "Taken"), mk("c", "Dup"), mk("d", "Dup")] as never[];
    const p = nameProblems(rows, new Set(["Taken"]));
    expect([...p.keys()]).toEqual(["a", "b", "c", "d"]);
  });
  it("builds the create body; sermons are a book with the sermons layout", () => {
    expect(createRequest({ ...mk("f2", " Shelf "), kind: "audiobooks" } as never, "c1")).toEqual({
      name: "Shelf",
      kind: "book",
      source: { type: "gdrive", connectionId: "c1", folder: "f2" },
    });
    const s = { ...mk("f2", "S"), kind: "sermons" } as never;
    expect(createRequest(s, "c1")).toMatchObject({ kind: "book", bookLayout: "sermons" });
    expect(createRequest({ ...mk("f", "M"), kind: "music" } as never, "c1").kind).toBe("music");
    expect(createRequest({ ...mk("f", "P"), kind: "podcast" } as never, "c1").kind).toBe("podcast");
  });
});

describe("options and blocks", () => {
  it("offers Podcasts only on a writable connection", () => {
    expect(rowKindOptions({ scopeLevel: "write" }).map((k) => k.label)).toEqual([
      "Music",
      "Audiobooks",
      "Sermons",
      "Podcasts",
    ]);
    expect(rowKindOptions({ scopeLevel: "read" }).map((k) => k.value)).not.toContain("podcast");
    expect(rowKindOptions({ scopeLevel: "write" }, true).map((k) => k.value)).not.toContain(
      "podcast",
    );
  });
  it("blocks a drive.file server connection and one that needs reconnecting", () => {
    expect(addFoldersBlock({ mode: "server", scopeLevel: "file", status: "connected" })).toBe(
      "file_scope",
    );
    expect(addFoldersBlock({ mode: "byo", scopeLevel: "read", status: "needs_reconnect" })).toBe(
      "needs_reconnect",
    );
    expect(addFoldersBlock({ mode: "server", scopeLevel: "read", status: "connected" })).toBeNull();
  });
});
