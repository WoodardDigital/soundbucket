import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupBooks, groupSermons } from "../../src/scan/group.js";
import { mergeMetadata, parsePreachedOn } from "../../src/scan/metadata.js";
import { emptyTags, type TrackTags } from "../../src/scan/music-tags.js";
import { type PlanFile, planSermons } from "../../src/uploads/paths.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

const P = "books/";

describe("groupSermons", () => {
  it("makes every file its own book; root files have no author", () => {
    const g = groupSermons(P, ["Loose message.mp3"], []);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({
      sourceKey: "books/Loose message.mp3",
      audioKeys: ["books/Loose message.mp3"],
      coverKey: null,
      layout: "sermon",
      preferEmbeddedCover: true,
      folder: { author: null, series: null, title: "Loose message" },
    });
    expect(g[0]?.splitCandidate).toBeUndefined();
  });

  it("reads Preacher/file, parsing a trailing year and keeping a number in the title", () => {
    const g = groupSermons(
      P,
      ["Pastor Example/Faith Alone.mp3", "Pastor Example/Another message (2025).mp3"],
      [],
    );
    expect(g.map((x) => x.sourceKey)).toEqual([
      "books/Pastor Example/Another message (2025).mp3",
      "books/Pastor Example/Faith Alone.mp3",
    ]);
    expect(g[0]?.folder).toMatchObject({
      author: "Pastor Example",
      series: null,
      title: "Another message",
      year: 2025,
    });
    // Without a series folder a leading number stays in the title.
    const n = groupSermons(P, ["Pastor Example/01 - Intro.mp3"], []);
    expect(n[0]?.folder).toMatchObject({ series: null, sequence: null, title: "01 - Intro" });
  });

  it("reads Preacher/Series/NN - file as author, series and sequence", () => {
    const g = groupSermons(P, ["Pastor Example/Romans/02 - Grace.mp3"], []);
    expect(g[0]?.folder).toMatchObject({
      author: "Pastor Example",
      series: "Romans",
      sequence: "02",
      title: "Grace",
    });
    expect(g[0]?.warnings).toEqual([]);
  });

  it("warns about deeper levels and ignores them", () => {
    const g = groupSermons(P, ["Pastor Example/Romans/Part A/Deep.mp3"], []);
    expect(g[0]?.folder).toMatchObject({ author: "Pastor Example", series: "Romans" });
    expect(g[0]?.warnings[0]).toContain("Part A");
  });

  it("does not collapse disc folders", () => {
    const g = groupSermons(P, ["Pastor Example/CD 1/One.mp3", "Pastor Example/CD 1/Two.mp3"], []);
    expect(g).toHaveLength(2);
    expect(g[0]?.folder.series).toBe("CD 1");
  });

  it("takes the best cover from the file's own folder only", () => {
    const g = groupSermons(
      P,
      ["A/Series/one.mp3", "A/two.mp3", "B/three.mp3"],
      ["A/Series/folder.jpg", "A/Series/cover.png", "A/cover.jpg"],
    );
    const by = Object.fromEntries(g.map((x) => [x.sourceKey, x.coverKey]));
    expect(by["books/A/Series/one.mp3"]).toBe("books/A/Series/cover.png");
    expect(by["books/A/two.mp3"]).toBe("books/A/cover.jpg");
    expect(by["books/B/three.mp3"]).toBeNull();
  });

  it("differs from groupBooks, which merges the folder into one book", () => {
    expect(groupBooks(P, ["A/x/1.mp3", "A/x/2.mp3"], [])).toHaveLength(1);
    expect(groupSermons(P, ["A/x/1.mp3", "A/x/2.mp3"], [])).toHaveLength(2);
  });
});

describe("mergeMetadata for sermons", () => {
  const group = (rel: string) =>
    groupSermons(P, [rel], [])[0] as ReturnType<typeof groupSermons>[number];

  it("prefers the title tag, then the file name, and never the album tag", () => {
    const g = group("Pastor Example/Grace (2024).mp3");
    expect(mergeMetadata(g, { title: "Grace Abounds", album: "Example Church" }, true).title).toBe(
      "Grace Abounds",
    );
    const m = mergeMetadata(g, { album: "Example Church" }, true);
    expect(m.title).toBe("Grace");
    expect(m.publishYear).toBe(2024);
    expect(mergeMetadata(group("Loose.mp3"), {}, true).title).toBe("Loose");
  });

  it("takes the author from the folder over tags, and from tags at the root", () => {
    const tags = { artist: "Tag Preacher", album_artist: "Tag Preacher" };
    expect(mergeMetadata(group("Pastor Example/x.mp3"), tags, true).authors).toEqual([
      "Pastor Example",
    ]);
    expect(mergeMetadata(group("x.mp3"), tags, true).authors).toEqual(["Tag Preacher"]);
  });

  it("keeps the folder-book precedence unchanged (album first)", () => {
    const g = groupBooks(P, ["A/Book/1.mp3"], [])[0] as never;
    expect(mergeMetadata(g, { album: "Album Title", title: "T" }, true).title).toBe("Book");
  });

  it("uses the series folder and sequence", () => {
    const m = mergeMetadata(group("Pastor Example/Romans/03 - Grace.mp3"), {}, true);
    expect(m.series).toEqual({ name: "Romans", sequence: "03" });
  });
});

describe("planSermons", () => {
  const none = async () => [] as string[];
  const tags = (t: Partial<TrackTags>): TrackTags => ({ ...emptyTags(), ...t });
  const audio = (index: number, name: string, t: Partial<TrackTags> = {}): PlanFile => ({
    index,
    name,
    kind: "audio",
    tags: tags(t),
    rawTags: {},
  });
  const cover = (index: number): PlanFile => ({
    index,
    name: "art.png",
    kind: "cover",
    tags: null,
    rawTags: {},
  });

  it("places Preacher/<file> from the author hint, one file per book", async () => {
    const plan = await planSermons(
      [audio(0, "One.mp3"), audio(1, "Two.mp3")],
      { author: "Pastor Example" },
      none,
    );
    expect(plan.placements.map((p) => p.rel)).toEqual([
      "Pastor Example/One.mp3",
      "Pastor Example/Two.mp3",
    ]);
  });

  it("adds a series folder from the hint and uses artist tags when there is no author hint", async () => {
    const plan = await planSermons(
      [audio(0, "One.mp3", { artist: "Pastor Tagged" })],
      { series: "Romans", title: "Grace", sequence: "2", year: "2024" },
      none,
    );
    expect(plan.placements[0]?.rel).toBe("Pastor Tagged/Romans/2 - Grace (2024).mp3");
  });

  it("falls back to the library root with no preacher, and dedupes colliding names", async () => {
    const plan = await planSermons([audio(0, "a.mp3"), audio(1, "A.mp3")], {}, none);
    expect(plan.placements.map((p) => p.rel)).toEqual(["a.mp3", "A (2).mp3"]);
  });

  it("reuses an existing preacher folder and puts a cover beside a single folder of audio", async () => {
    const lookup = async (parent: string) => (parent === "" ? ["pastor example"] : []);
    const plan = await planSermons(
      [audio(0, "One.mp3"), cover(1)],
      { author: "Pastor Example" },
      lookup,
    );
    expect(plan.placements.map((p) => p.rel)).toEqual([
      "pastor example/One.mp3",
      "pastor example/cover.png",
    ]);
  });

  it("rejects a cover when audio goes to several folders", async () => {
    const plan = await planSermons(
      [audio(0, "a.mp3", { artist: "X" }), audio(1, "b.mp3", { artist: "Y" }), cover(2)],
      {},
      none,
    );
    expect(plan.rejections).toEqual([{ index: 2, code: "ambiguous_cover" }]);
  });
});

// --- scans, routes ----------------------------------------------------------------------------------

const probeFor =
  (tags: Record<string, string> = {}) =>
  async () => ({
    ok: true as const,
    result: {
      durationMs: 60_000,
      bitrate: 32_000,
      codec: "mp3",
      sampleRate: 22_050,
      channels: 1,
      tags,
      chapters: [],
      attachedPicStream: null,
    },
  });

let e: DriveMediaEnv;
beforeEach(async () => {
  e = await makeDriveMediaEnv({ probeFile: probeFor() as never, uploads: {} });
});
afterEach(async () => {
  await e.cleanup();
});

const books = (libraryId: string) =>
  e.opened.db.all<{ source_key: string; title: string; n: number }>(
    sql`SELECT i.source_key, i.title, (SELECT COUNT(*) FROM book_files bf WHERE bf.item_id = i.id) AS n
        FROM items i WHERE i.library_id = ${libraryId} ORDER BY i.source_key`,
  );

describe("sermons libraries over HTTP", () => {
  /** `"kind"`: create with kind sermon; `"legacy"`: the old `{ kind: "book", bookLayout: "sermons" }`. */
  async function seeded(as?: "kind" | "legacy") {
    const root = e.fake.addFolder("Audio");
    const preacher = e.fake.addFolder("Pastor Example", { parents: [root.id] });
    const series = e.fake.addFolder("Romans", { parents: [preacher.id] });
    e.fake.addFile("Faith.mp3", "x".repeat(100), { parents: [preacher.id] });
    e.fake.addFile("01 - Grace.mp3", "y".repeat(110), { parents: [series.id] });
    e.fake.addFile("02 - Peace.mp3", "z".repeat(120), { parents: [series.id] });
    const alice = await e.user("alice");
    // `e.library` posts without a layout; post again with the layout for this test.
    const first = await e.library(alice, root, "Drive Books", "book");
    if (as) {
      // A second library over the same connection and folder, created as a sermons library.
      const res = await e.api.post(
        "/api/libraries",
        {
          name: "Sermons",
          ...(as === "kind" ? { kind: "sermon" } : { kind: "book", bookLayout: "sermons" }),
          source: { type: "gdrive", connectionId: first.connectionId, folder: root.id },
        },
        { cookie: alice.cookie },
      );
      await e.scans.idle();
      return { root, alice, first, res, id: res.json().library?.id as string };
    }
    await e.scans.idle();
    return { root, alice, first, res: first.res, id: first.id };
  }

  it.each(["kind", "legacy"] as const)(
    "creates a Drive sermons library (%s input): kind sermon, one sermon per file, bookLayout folders",
    async (as) => {
      const { res, id, alice } = await seeded(as);
      expect(res.statusCode).toBe(201);
      expect(res.json().library).toMatchObject({ kind: "sermon", bookLayout: "folders" });
      expect(
        e.opened.db.all<{ kind: string }>(
          sql`SELECT DISTINCT kind FROM items WHERE library_id = ${id}`,
        ),
      ).toEqual([{ kind: "sermon" }]);
      expect(
        books(id).map((b) => [b.source_key.replace(`drive/${id}/`, ""), b.title, b.n]),
      ).toEqual([
        ["Pastor Example/Faith.mp3", "Faith", 1],
        ["Pastor Example/Romans/01 - Grace.mp3", "Grace", 1],
        ["Pastor Example/Romans/02 - Peace.mp3", "Peace", 1],
      ]);
      const authors = e.opened.db.all<{ name: string }>(
        sql`SELECT DISTINCT p.name FROM item_people ip JOIN people p ON p.id = ip.person_id JOIN items i ON i.id = ip.item_id WHERE i.library_id = ${id} AND ip.role = 'author'`,
      );
      expect(authors.map((a) => a.name)).toEqual(["Pastor Example"]);
      const list = (await e.api.get("/api/libraries", { cookie: alice.cookie })).json().libraries;
      expect(list.find((l: { id: string }) => l.id === id)).toMatchObject({
        kind: "sermon",
        bookLayout: "folders",
      });
      const me = (await e.api.get("/api/me", { cookie: alice.cookie })).json();
      expect(me.libraries.find((l: { id: string }) => l.id === id)).toMatchObject({
        kind: "sermon",
        bookLayout: "folders",
      });
    },
  );

  it("refuses sermons on a non-book library, create and update, with a clear 400", async () => {
    const { first, root, alice } = await seeded();
    const created = await e.api.post(
      "/api/libraries",
      {
        name: "Tunes",
        kind: "music",
        bookLayout: "sermons",
        source: { type: "gdrive", connectionId: first.connectionId, folder: root.id },
      },
      { cookie: alice.cookie },
    );
    expect(created.statusCode).toBe(400);
    expect(created.json().error.code).toBe("invalid_book_layout");
    expect(created.json().error.message).toMatch(/audiobook/);

    const admin = await e.user("root", { admin: true });
    const adminCreate = await e.api.post(
      "/api/admin/libraries",
      { name: "Tunes", kind: "music", prefix: "tunes/", bookLayout: "sermons" },
      { cookie: admin.cookie },
    );
    expect(adminCreate.statusCode).toBe(400);
    expect(adminCreate.json().error.code).toBe("invalid_book_layout");

    // An unknown value is a plain validation error.
    const bad = await e.api.post(
      "/api/admin/libraries",
      { name: "Tunes", kind: "book", prefix: "tunes/", bookLayout: "nope" },
      { cookie: admin.cookie },
    );
    expect(bad.statusCode).toBe(400);

    // Changing a book library to music while asking for sermons is refused; the layout is unchanged.
    const patch = await e.api.patch(
      `/api/admin/libraries/${first.id}`,
      { kind: "music", bookLayout: "sermons" },
      { cookie: admin.cookie },
    );
    expect(patch.statusCode).toBe(400);
    const row = e.opened.db.all<{ kind: string; book_layout: string }>(
      sql`SELECT kind, book_layout FROM libraries WHERE id = ${first.id}`,
    )[0];
    expect(row).toEqual({ kind: "book", book_layout: "folders" });
  });

  it("switching folders to sermons regroups on the next scan: the multi-file book goes, per-file books appear", async () => {
    const root = e.fake.addFolder("Audio");
    const author = e.fake.addFolder("Pastor Example", { parents: [root.id] });
    const msgs = e.fake.addFolder("Romans", { parents: [author.id] });
    e.fake.addFile("a.mp3", "x".repeat(100), { parents: [msgs.id] });
    e.fake.addFile("b.mp3", "y".repeat(110), { parents: [msgs.id] });
    const owner = await e.user("owner");
    const lib = await e.library(owner, root, "Messages", "book");
    await e.scans.idle();
    expect(books(lib.id).map((b) => b.n)).toEqual([2]);
    const oldId = e.opened.db.all<{ id: string }>(
      sql`SELECT id FROM items WHERE library_id = ${lib.id}`,
    )[0]?.id;

    // Owner edit (the Drive library has no admin-created prefix); the route requests a full scan.
    const res = await e.api.patch(
      `/api/libraries/${lib.id}`,
      { kind: "sermon" },
      { cookie: owner.cookie },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().library).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    await e.scans.idle();
    const runs = e.opened.db.all<{ full: number }>(
      sql`SELECT full FROM scan_runs WHERE library_id = ${lib.id} ORDER BY started_at DESC`,
    );
    expect(runs[0]?.full).toBe(1);

    const after = books(lib.id);
    expect(after.map((b) => [b.source_key.replace(`drive/${lib.id}/`, ""), b.n])).toEqual([
      ["Pastor Example/Romans/a.mp3", 1],
      ["Pastor Example/Romans/b.mp3", 1],
    ]);
    // The old multi-file item was removed, not relinked onto one of the new books.
    expect(e.opened.db.all<{ id: string }>(sql`SELECT id FROM items WHERE id = ${oldId}`)).toEqual(
      [],
    );
    expect(
      e.opened.db.all<{ n: number }>(
        sql`SELECT COUNT(*) n FROM files WHERE library_id = ${lib.id} AND missing_since IS NOT NULL`,
      )[0]?.n,
    ).toBe(0);

    const kinds = (id: string) =>
      e.opened.db
        .all<{ kind: string }>(sql`SELECT DISTINCT kind FROM items WHERE library_id = ${id}`)
        .map((r) => r.kind);
    expect(kinds(lib.id)).toEqual(["sermon"]);

    // And back again: one book of two files, and no sermon rows left behind.
    await e.api.patch(`/api/libraries/${lib.id}`, { kind: "book" }, { cookie: owner.cookie });
    await e.scans.idle();
    expect(books(lib.id).map((b) => b.n)).toEqual([2]);
    expect(kinds(lib.id)).toEqual(["book"]);
    // Setting the same kind again does not queue another scan.
    const before = e.opened.db.all<{ n: number }>(
      sql`SELECT COUNT(*) n FROM scan_runs WHERE library_id = ${lib.id}`,
    )[0]?.n;
    await e.api.patch(`/api/libraries/${lib.id}`, { kind: "book" }, { cookie: owner.cookie });
    await e.scans.idle();
    expect(
      e.opened.db.all<{ n: number }>(
        sql`SELECT COUNT(*) n FROM scan_runs WHERE library_id = ${lib.id}`,
      )[0]?.n,
    ).toBe(before);
  });

  it("flipping the layout off and back on mid-scan ends grouped by the final layout", async () => {
    const { id, alice } = await seeded("kind");
    expect(books(id)).toHaveLength(3);
    // Hold the next scan in its Drive refresh so the second change arrives while it is running.
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    e.scans.setPrepare(async (lib, ctx) => {
      entered();
      await held;
      return e.runtime.prepare(lib, ctx);
    });
    const off = await e.api.patch(
      `/api/libraries/${id}`,
      { bookLayout: "folders" },
      { cookie: alice.cookie },
    );
    expect(off.statusCode).toBe(200);
    await inside; // the folders run has started and read the folders row
    const on = await e.api.patch(
      `/api/libraries/${id}`,
      { bookLayout: "sermons" },
      { cookie: alice.cookie },
    );
    expect(on.statusCode).toBe(200);
    release();
    await e.scans.idle();
    await e.scans.idle();
    expect(books(id).map((b) => b.n)).toEqual([1, 1, 1]);
  });

  it("admin PATCH takes kind sermon, and the legacy bookLayout input means the same", async () => {
    const { first } = await seeded();
    const admin = await e.user("root", { admin: true });
    const view = async () =>
      (
        (await e.api.get("/api/admin/libraries", { cookie: admin.cookie })).json().libraries as {
          id: string;
          kind: string;
          bookLayout: string;
        }[]
      ).find((l) => l.id === first.id);
    const res = await e.api.patch(
      `/api/admin/libraries/${first.id}`,
      { kind: "sermon" },
      { cookie: admin.cookie },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().library).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    expect(await view()).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    // Old admin screens untick "Sermons" by sending the layout alone: back to a book library.
    const off = await e.api.patch(
      `/api/admin/libraries/${first.id}`,
      { bookLayout: "folders" },
      { cookie: admin.cookie },
    );
    expect(off.json().library).toMatchObject({ kind: "book", bookLayout: "folders" });
    // ... and tick it again: legacy input on a book library becomes kind sermon.
    const on = await e.api.patch(
      `/api/admin/libraries/${first.id}`,
      { bookLayout: "sermons" },
      { cookie: admin.cookie },
    );
    expect(on.json().library).toMatchObject({ kind: "sermon", bookLayout: "folders" });
    // Legacy create through the admin route.
    const created = await e.api.post(
      "/api/admin/libraries",
      { name: "Old client", kind: "book", prefix: "old/", bookLayout: "sermons" },
      { cookie: admin.cookie },
    );
    expect(created.json().library).toMatchObject({ kind: "sermon", bookLayout: "folders" });
  });

  it("stores preached_on for sermons from the file name, and leaves it null for plain books", async () => {
    const root = e.fake.addFolder("Audio");
    const preacher = e.fake.addFolder("Pastor Example", { parents: [root.id] });
    e.fake.addFile("1985-03-10 Faith.mp3", "x".repeat(100), { parents: [preacher.id] });
    e.fake.addFile("Hope (1990).mp3", "y".repeat(110), { parents: [preacher.id] });
    e.fake.addFile("Plain.mp3", "z".repeat(120), { parents: [preacher.id] });
    const alice = await e.user("alice");
    const first = await e.library(alice, root, "Drive Books", "book");
    const res = await e.api.post(
      "/api/libraries",
      {
        name: "Sermons",
        kind: "sermon",
        source: { type: "gdrive", connectionId: first.connectionId, folder: root.id },
      },
      { cookie: alice.cookie },
    );
    await e.scans.idle();
    const id = res.json().library.id as string;
    const dates = (lib: string) =>
      e.opened.db
        .all<{ title: string; preached_on: string | null }>(
          sql`SELECT i.title, b.preached_on FROM items i JOIN books b ON b.item_id = i.id WHERE i.library_id = ${lib} ORDER BY i.title`,
        )
        .map((r) => [r.title, r.preached_on]);
    expect(dates(id)).toEqual([
      ["Faith", "1985-03-10"],
      ["Hope", "1990"],
      ["Plain", null],
    ]);
    expect(dates(first.id).every(([, d]) => d === null)).toBe(true);
    // Rescanning as a books library clears it.
    await e.api.patch(`/api/libraries/${id}`, { kind: "book" }, { cookie: alice.cookie });
    await e.scans.idle();
    expect(dates(id).every(([, d]) => d === null)).toBe(true);
  });
});

describe("parsePreachedOn", () => {
  it("reads a full date in the file name: ISO, dotted and month-day-year", () => {
    expect(parsePreachedOn("1985-03-10 Faith", {})).toBe("1985-03-10");
    expect(parsePreachedOn("1985.03.10 - Faith", {})).toBe("1985-03-10");
    expect(parsePreachedOn("Faith 03-10-1985", {})).toBe("1985-03-10");
    expect(parsePreachedOn("Faith 3-9-1985", {})).toBe("1985-03-09");
    expect(parsePreachedOn("Faith_2001-1-5_morning", {})).toBe("2001-01-05");
  });

  it("rejects impossible dates and falls through", () => {
    expect(parsePreachedOn("1985-13-40 Faith", {})).toBe("1985");
    expect(parsePreachedOn("02-30-1985", {})).toBe("1985");
    expect(parsePreachedOn("1985-02-29 x", {})).toBe("1985");
    expect(parsePreachedOn("2000-02-29 leap", {})).toBe("2000-02-29");
  });

  it("prefers the file name's full date over any tag", () => {
    expect(parsePreachedOn("1985-03-10 Faith", { date: "1999-01-01", year: "2005" })).toBe(
      "1985-03-10",
    );
  });

  it("uses date, recording_date and TDRC tags (case-insensitive) when the name has no full date", () => {
    expect(parsePreachedOn("Faith", { date: "1999-04-02" })).toBe("1999-04-02");
    expect(parsePreachedOn("Faith", { date: "1999-04-02T08:30:00" })).toBe("1999-04-02");
    expect(parsePreachedOn("Faith", { recording_date: "1999/04/02" })).toBe("1999-04-02");
    expect(parsePreachedOn("Faith", { TDRC: "19990402" })).toBe("1999-04-02");
    expect(parsePreachedOn("Faith", { tdrc: "1999-04" })).toBe("1999-04");
    expect(parsePreachedOn("Faith", { date: "1999-04-02", recording_date: "2001-01-01" })).toBe(
      "1999-04-02",
    );
    // a date tag beats a year in the file name
    expect(parsePreachedOn("Faith (1980)", { date: "1999-04-02" })).toBe("1999-04-02");
  });

  it("falls back to a bare year: file name, then a year-only date tag, then the year tag", () => {
    expect(parsePreachedOn("Faith (1985)", {})).toBe("1985");
    expect(parsePreachedOn("Faith 1985", {})).toBe("1985");
    expect(parsePreachedOn("Faith (1985)", { year: "2001" })).toBe("1985");
    expect(parsePreachedOn("Faith", { date: "1999" })).toBe("1999");
    expect(parsePreachedOn("Faith", { date: "1999", year: "2001" })).toBe("1999");
    expect(parsePreachedOn("Faith", { year: "2001" })).toBe("2001");
    expect(parsePreachedOn("Faith", { year: "2001-06-01" })).toBe("2001");
  });

  it("leaves unparseable values null", () => {
    expect(parsePreachedOn("Faith", {})).toBeNull();
    expect(
      parsePreachedOn("Faith", { date: "sometime", year: "n/a", recording_date: "" }),
    ).toBeNull();
    expect(parsePreachedOn("Psalm 119 verse 12345", {})).toBeNull();
    expect(parsePreachedOn("Faith", { year: "0000" })).toBeNull();
  });

  it("is set by mergeMetadata for sermons only", () => {
    const sermon = groupSermons(P, ["Pastor Example/1985-03-10 Faith.mp3"], [])[0] as never;
    expect(mergeMetadata(sermon, {}, true).preachedOn).toBe("1985-03-10");
    const book = groupBooks(P, ["A/Book (1985)/1.mp3"], [])[0] as never;
    expect(mergeMetadata(book, { date: "1999-04-02" }, true).preachedOn).toBeNull();
  });
});
