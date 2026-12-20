import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type McpEnvT, makeMcpEnv } from "../helpers/mcp-env.js";

let t: McpEnvT;
let sermonId: string;
let hiddenSermonId: string;

beforeAll(async () => {
  t = await makeMcpEnv();
  const lib = t.e.svc.libraries.create({
    name: "Messages",
    kind: "sermon",
    prefix: "sermons/",
  });
  t.e.svc.libraries.setGrant({ libraryId: lib.id, userId: t.mem.id, role: "listener" });
  const hidden = t.e.svc.libraries.create({
    name: "Private messages",
    kind: "sermon",
    prefix: "private/",
  });
  sermonId = t.e.seed({
    libraryId: lib.id,
    sourceKey: "sermons/Pastor Example/Romans/Book One of Grace.mp3",
    title: "Book One of Grace",
    authors: ["Pastor Example"],
    series: { name: "Romans", sequence: "1" },
    preachedOn: "1985-03-10",
    files: [
      { key: "sermons/Pastor Example/Romans/Book One of Grace.mp3", size: 10, durationMs: 600_000 },
    ],
  }).itemId;
  hiddenSermonId = t.e.seed({
    libraryId: hidden.id,
    sourceKey: "private/Other/Book Secret.mp3",
    title: "Book Secret",
    authors: ["Hidden Preacher"],
    files: [{ key: "private/Other/Book Secret.mp3", size: 10 }],
  }).itemId;
});
afterAll(() => t.close());

describe("MCP sermons", () => {
  it("search has a sermons kind with preacher, series and a /sermons link", async () => {
    const { client } = await t.as(t.mem.id, ["library:read"]);
    const r = await t.call(client, "search", { query: "Grace", kinds: ["sermons"] });
    expect(r.isError).toBe(false);
    expect(r.data.sermons).toEqual([
      expect.objectContaining({
        id: sermonId,
        title: "Book One of Grace",
        preacher: "Pastor Example",
        series: "Romans",
        preachedOn: "1985-03-10",
        durationMs: 600_000,
        url: `${t.e.publicUrl}/sermons/${sermonId}`,
      }),
    ]);
    expect(r.data.books).toBeUndefined();
    // preacher and series match too
    for (const query of ["Example", "Romans"]) {
      const m = await t.call(client, "search", { query, kinds: ["sermons"] });
      expect(m.data.sermons.map((x: { id: string }) => x.id)).toEqual([sermonId]);
    }
    // only the libraries the member can reach
    const hidden = await t.call(client, "search", { query: "Secret", kinds: ["sermons"] });
    expect(hidden.data.sermons).toEqual([]);
    expect(JSON.stringify(hidden.data)).not.toContain(hiddenSermonId);
  });

  it("an unscoped search returns a separate sermons group and books never include sermons", async () => {
    const { client } = await t.as(t.mem.id, ["library:read"]);
    const all = await t.call(client, "search", { query: "Book" });
    expect(all.data.sermons.map((x: { id: string }) => x.id)).toEqual([sermonId]);
    expect(all.data.books.map((x: { title: string }) => x.title)).toEqual(["Book One"]);
    const books = await t.call(client, "search", { query: "Book", kinds: ["books"] });
    expect(books.data.books.map((x: { id: string }) => x.id)).not.toContain(sermonId);
    const none = await t.call(client, "search", { query: "Grace", kinds: ["books"] });
    expect(none.data.books).toEqual([]);
  });

  it("a member with no sermons grant gets an empty group", async () => {
    const { client } = await t.as(t.other.id, ["library:read"]);
    const r = await t.call(client, "search", { query: "Grace", kinds: ["sermons"] });
    expect(r.data.sermons).toEqual([]);
  });

  it("books_in_progress leaves sermons out", async () => {
    const { client } = await t.as(t.mem.id, ["library:read"]);
    t.e.opened.db.run(
      // a started sermon
      sql`INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES (${t.mem.id}, 'book', ${sermonId}, 300000, 600000, 0, ${t.e.clock.t}, ${t.e.clock.t})`,
    );
    const r = await t.call(client, "books_in_progress");
    expect(r.data.items.map((i: { id: string }) => i.id)).not.toContain(sermonId);
  });

  it("mark_finished takes kind sermon, and keeps books and sermons apart", async () => {
    const w = await t.as(t.mem.id, ["library:read", "library:write"]);
    expect(
      (await t.call(w.client, "mark_finished", { kind: "book", id: sermonId })).data.error.code,
    ).toBe("not_found");
    expect(
      (await t.call(w.client, "mark_finished", { kind: "sermon", id: t.book.itemId })).data.error
        .code,
    ).toBe("not_found");
    expect(
      (await t.call(w.client, "mark_finished", { kind: "sermon", id: hiddenSermonId })).data.error
        .code,
    ).toBe("not_found");
    const ok = await t.call(w.client, "mark_finished", { kind: "sermon", id: sermonId });
    expect(ok.isError).toBe(false);
    expect(ok.data).toMatchObject({ kind: "sermon", id: sermonId, finished: true });
    const row = t.e.opened.sqlite
      .prepare("SELECT is_finished FROM progress WHERE target_id = ?")
      .get(sermonId) as { is_finished: number };
    expect(row.is_finished).toBe(1);
  });

  it("list_sermons browses with preacher and series facets, filters and links", async () => {
    const { client } = await t.as(t.mem.id, ["library:read"]);
    const r = await t.call(client, "list_sermons");
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toBe("1 sermon.");
    expect(r.data.sermons).toEqual([
      expect.objectContaining({
        id: sermonId,
        title: "Book One of Grace",
        preacher: "Pastor Example",
        series: "Romans",
        preachedOn: "1985-03-10",
        url: `${t.e.publicUrl}/sermons/${sermonId}`,
      }),
    ]);
    expect(r.data.preachers).toEqual([
      expect.objectContaining({ name: "Pastor Example", count: 1 }),
    ]);
    expect(r.data.series).toEqual([expect.objectContaining({ name: "Romans", count: 1 })]);
    expect(JSON.stringify(r.data)).not.toContain("Hidden Preacher");

    const preacherId = r.data.preachers[0].id as string;
    const byPreacher = await t.call(client, "list_sermons", { preacherId });
    expect(byPreacher.data.sermons.map((x: { id: string }) => x.id)).toEqual([sermonId]);
    // an earlier test marked it finished: the status filter follows progress
    const played = await t.call(client, "list_sermons", { status: "played" });
    expect(played.data.sermons.map((x: { id: string }) => x.id)).toEqual([sermonId]);
    const unplayed = await t.call(client, "list_sermons", { status: "unplayed" });
    expect(unplayed.data.sermons).toEqual([]);
    const words = await t.call(client, "list_sermons", { query: "Grace" });
    expect(words.data.total).toBe(1);
    const bad = await t.call(client, "list_sermons", { query: "!!!" });
    expect(bad.data.error.code).toBe("invalid_request");
  });

  it("get_sermon returns one sermon the member can reach, and not_found otherwise", async () => {
    const { client } = await t.as(t.mem.id, ["library:read"]);
    const r = await t.call(client, "get_sermon", { sermonId });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.sermon).toMatchObject({
      id: sermonId,
      preacher: "Pastor Example",
      durationMs: 600_000,
      files: 1,
    });
    const hidden = await t.call(client, "get_sermon", { sermonId: hiddenSermonId });
    expect(hidden.data.error.code).toBe("not_found");
  });
});
