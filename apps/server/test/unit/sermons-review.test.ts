import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HomeResponse,
  ItemsResponse,
  SermonDetail,
  SermonProgress,
  SermonsResponse,
} from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parsePreachedOn } from "../../src/scan/metadata.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";
import { makeMcpEnv } from "../helpers/mcp-env.js";

/**
 * Independent pre-ship review of the Sermons section. Unlike sermons-api.test.ts (which seeds rows),
 * everything here is built through the real routes and the real scanner: a Drive sermons library and
 * a Drive books library, then the HTTP API as a member with access, a member without, and an admin.
 *
 * Set SB_SERMON_CAPTURE_DIR to write the real JSON responses to disk (the client contract fixtures in
 * apps/android and apps/web were pasted from that output).
 */

/** Tags by file base name (the probe is stubbed; grouping, metadata and the DB writes are real). */
const TAGS: Record<string, Record<string, string>> = {
  "Hope.mp3": { title: "Hope", date: "2001-05-06" },
  "Mercy.mp3": { title: "Mercy for today", TDRC: "1999" },
};
const probe = async (key: string) => ({
  ok: true as const,
  result: {
    durationMs: 600_000,
    bitrate: 32_000,
    codec: "mp3",
    sampleRate: 22_050,
    channels: 1,
    tags: TAGS[key.split("/").pop() ?? ""] ?? {},
    chapters: [],
    attachedPicStream: null,
  },
});

let e: DriveMediaEnv;
beforeEach(async () => {
  e = await makeDriveMediaEnv({ probeFile: probe as never, uploads: {} });
});
afterEach(async () => {
  await e.cleanup();
});

const capture = (name: string, body: unknown) => {
  const dir = process.env.SB_SERMON_CAPTURE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(body, null, 2)}\n`);
};

async function world() {
  const sRoot = e.fake.addFolder("Messages");
  const pastor = e.fake.addFolder("Pastor Example", { parents: [sRoot.id] });
  const romans = e.fake.addFolder("Romans", { parents: [pastor.id] });
  const teacher = e.fake.addFolder("Teacher Sample", { parents: [sRoot.id] });
  e.fake.addFile("1985-03-10 Faith.mp3", "a".repeat(100), { parents: [pastor.id] });
  e.fake.addFile("01 - Grace.mp3", "b".repeat(110), { parents: [romans.id] });
  e.fake.addFile("02 - Peace (1990).mp3", "c".repeat(120), { parents: [romans.id] });
  e.fake.addFile("Hope.mp3", "d".repeat(130), { parents: [teacher.id] });
  e.fake.addFile("Mercy.mp3", "f".repeat(140), { parents: [teacher.id] });
  e.fake.addFile("Loose message.mp3", "g".repeat(150), { parents: [sRoot.id] });

  const bRoot = e.fake.addFolder("Audiobooks");
  const austen = e.fake.addFolder("Jane Austen", { parents: [bRoot.id] });
  const emma = e.fake.addFolder("Emma", { parents: [austen.id] });
  e.fake.addFile("01.mp3", "h".repeat(160), { parents: [emma.id] });
  e.fake.addFile("02.mp3", "i".repeat(170), { parents: [emma.id] });

  const owner = await e.user("owner");
  const books = await e.library(owner, bRoot, "Audiobooks", "book");
  expect(books.res.statusCode).toBe(201);
  const created = await e.api.post(
    "/api/libraries",
    {
      name: "Messages",
      kind: "sermon",

      source: { type: "gdrive", connectionId: books.connectionId, folder: sRoot.id },
    },
    { cookie: owner.cookie },
  );
  expect(created.statusCode).toBe(201);
  const sermonsLib = created.json().library.id as string;
  await e.scans.idle();

  const member = await e.user("member");
  const outsider = await e.user("outsider");
  const admin = await e.user("root", { admin: true });
  for (const libraryId of [books.id, sermonsLib]) {
    e.svc.libraries.setGrant({ libraryId, userId: member.account.id, role: "listener" });
  }
  // The outsider reaches the books library only.
  e.svc.libraries.setGrant({ libraryId: books.id, userId: outsider.account.id, role: "listener" });

  const rows = e.opened.db.all<{ id: string; title: string; library_id: string }>(
    sql`SELECT id, title, library_id FROM items WHERE library_id IN (${books.id}, ${sermonsLib})`,
  );
  const id = (title: string) => {
    const r = rows.find((x) => x.title === title);
    if (!r) throw new Error(`no item titled ${title}: ${rows.map((x) => x.title).join(", ")}`);
    return r.id;
  };
  return { owner, member, outsider, admin, booksLib: books.id, sermonsLib, sRoot, id, rows };
}
const get = (path: string, cookie: string) => e.api.get(path, { cookie });
const list = async (cookie: string, qs = "") => {
  const r = await get(`/api/sermons${qs}`, cookie);
  expect(r.statusCode).toBe(200);
  return SermonsResponse.parse(r.json());
};
const titles = async (cookie: string, qs = "") =>
  (await list(cookie, qs)).items.map((i) => i.title);
let tick = 0;
const putProgress = (cookie: string, id: string, over: Record<string, unknown> = {}) =>
  e.api.put(
    `/api/progress/books/${id}`,
    {
      positionMs: 120_000,
      durationMs: 600_000,
      isFinished: false,
      clientUpdatedAt: Date.now() + ++tick,
      deviceId: "review-device",
      ...over,
    },
    { cookie },
  );

const NEWEST = ["Hope", "Mercy for today", "Peace", "Faith"];
const UNDATED = ["Grace", "Loose message"];

describe("sermons review: the scanner builds the section", () => {
  it("scans one sermon per file with preacher, series position and date preached; the book stays a book", async () => {
    const w = await world();
    const all = await list(w.member.cookie);
    capture("sermons-list", all);
    expect(all.total).toBe(6);
    const by = new Map(all.items.map((i) => [i.title, i]));
    expect(by.get("Hope")).toMatchObject({
      libraryId: w.sermonsLib,
      preacher: { name: "Teacher Sample" },
      series: null,
      preachedOn: "2001-05-06", // `date` tag
      durationMs: 600_000,
      progress: null,
    });
    expect(by.get("Mercy for today")?.preachedOn).toBe("1999"); // TDRC year
    expect(by.get("Peace")).toMatchObject({
      preachedOn: "1990", // `(1990)` in the file name
      series: { name: "Romans", position: 2 },
    });
    expect(by.get("Grace")).toMatchObject({
      preachedOn: null,
      series: { name: "Romans", position: 1 },
    });
    expect(by.get("Faith")?.preachedOn).toBe("1985-03-10");
    expect(by.get("Loose message")).toMatchObject({ preacher: null, series: null });
    // the two libraries never mix
    expect(all.items.map((i) => i.title)).not.toContain("Emma");
    const books = ItemsResponse.parse((await get("/api/items", w.member.cookie)).json());
    expect(books.items.map((i) => i.title)).toEqual(["Emma"]);
  });
});

describe("sermons review: GET /api/sermons", () => {
  it("sorts newest (default), oldest and by title; undated sermons come last", async () => {
    const w = await world();
    const c = w.member.cookie;
    const newest = await titles(c);
    expect(newest.slice(0, 4)).toEqual(NEWEST);
    expect(newest.slice(4).sort()).toEqual(UNDATED);
    expect(await titles(c, "?sort=newest")).toEqual(newest);
    const oldest = await titles(c, "?sort=oldest");
    expect(oldest.slice(0, 4)).toEqual([...NEWEST].reverse());
    expect(oldest.slice(4).sort()).toEqual(UNDATED);
    expect(await titles(c, "?sort=title")).toEqual([
      "Faith",
      "Grace",
      "Hope",
      "Loose message",
      "Mercy for today",
      "Peace",
    ]);
    expect((await get("/api/sermons?sort=recent", c)).statusCode).toBe(400);
    expect((await get("/api/sermons?sort=nope", c)).statusCode).toBe(400);
  });

  it("returns facets with counts, and filters by preacher and series ids from them", async () => {
    const w = await world();
    const c = w.member.cookie;
    const { facets } = await list(c);
    expect(facets.preachers.map((p) => [p.name, p.count])).toEqual([
      ["Pastor Example", 3],
      ["Teacher Sample", 2],
    ]);
    const pastor = facets.preachers[0]?.id as string;
    const teacher = facets.preachers[1]?.id as string;
    expect(facets.series).toEqual([
      { id: expect.any(String), name: "Romans", preacherId: pastor, count: 2 },
    ]);
    const romans = facets.series[0]?.id as string;

    expect((await titles(c, `?preacher=${pastor}`)).sort()).toEqual(["Faith", "Grace", "Peace"]);
    expect((await titles(c, `?preacher=${teacher}`)).sort()).toEqual(["Hope", "Mercy for today"]);
    expect((await titles(c, `?series=${romans}`)).sort()).toEqual(["Grace", "Peace"]);
    expect(await titles(c, `?series=${romans}&sort=title`)).toEqual(["Grace", "Peace"]);
    expect(await titles(c, `?preacher=${teacher}&series=${romans}`)).toEqual([]);

    // Facets ignore the filters, except that the preacher narrows the series list.
    const filtered = await list(c, `?preacher=${teacher}&q=hope&status=unplayed`);
    expect(filtered.items.map((i) => i.title)).toEqual(["Hope"]);
    expect(filtered.total).toBe(1);
    expect(filtered.facets.preachers).toEqual(facets.preachers);
    expect(filtered.facets.series).toEqual([]);
    expect((await list(c, `?series=${romans}`)).facets).toEqual(facets);
    capture("sermons-list-filtered", await list(c, `?preacher=${pastor}&series=${romans}`));

    // An unknown id is an empty page, not an error.
    const none = await list(c, "?preacher=nobody");
    expect(none).toMatchObject({ items: [], total: 0 });
    expect(none.facets.preachers).toEqual(facets.preachers);
  });

  it("searches title, preacher and series; rejects text with nothing searchable", async () => {
    const w = await world();
    const c = w.member.cookie;
    expect(await titles(c, "?q=faith")).toEqual(["Faith"]);
    expect(await titles(c, "?q=fai")).toEqual(["Faith"]); // as-you-type prefix
    expect((await titles(c, "?q=Romans")).sort()).toEqual(["Grace", "Peace"]);
    expect((await titles(c, "?q=Teacher")).sort()).toEqual(["Hope", "Mercy for today"]);
    expect(await titles(c, "?q=Emma")).toEqual([]);
    expect(await titles(c, "?q=Austen")).toEqual([]);
    expect((await get("/api/sermons?q=!!!", c)).statusCode).toBe(400);
    const r = await list(c, "?q=Romans&limit=1");
    expect(r.items).toHaveLength(1);
    expect(r.total).toBe(2);
  });

  it("filters by the caller's own played state", async () => {
    const w = await world();
    const c = w.member.cookie;
    expect((await putProgress(c, w.id("Hope"))).statusCode).toBe(200);
    const played = await e.api.post(
      `/api/sermons/${w.id("Peace")}/played`,
      { played: true },
      { cookie: c },
    );
    expect(played.statusCode).toBe(200);
    capture("sermons-list-progress", await list(c, "?sort=title"));
    expect(await titles(c, "?status=inprogress")).toEqual(["Hope"]);
    expect(await titles(c, "?status=played")).toEqual(["Peace"]);
    const unplayed = await titles(c, "?status=unplayed");
    expect(unplayed.sort()).toEqual(["Faith", "Grace", "Loose message", "Mercy for today"]);
    expect(await titles(c, "?status=all")).toHaveLength(6);
    expect((await get("/api/sermons?status=finished", c)).statusCode).toBe(400);
    // Another member's state is their own.
    expect(await titles(w.owner.cookie, "?status=played")).toEqual([]);
    expect(await titles(w.owner.cookie, "?status=unplayed")).toHaveLength(6);
  });

  it("pages with limit and offset without repeating or dropping a sermon", async () => {
    const w = await world();
    const c = w.member.cookie;
    const all = await titles(c, "?sort=title");
    const seen: string[] = [];
    for (let offset = 0; offset < 8; offset += 2) {
      const page = await list(c, `?sort=title&limit=2&offset=${offset}`);
      expect(page.total).toBe(6);
      seen.push(...page.items.map((i) => i.title));
    }
    expect(seen).toEqual(all);
    // The default order is stable across pages too (ties on date and added time break on id).
    const paged: string[] = [];
    for (let offset = 0; offset < 6; offset += 1) {
      paged.push(...(await list(c, `?limit=1&offset=${offset}`)).items.map((i) => i.id));
    }
    expect(paged).toEqual((await list(c)).items.map((i) => i.id));
    for (const bad of ["?limit=0", "?limit=201", "?offset=-1", "?limit=abc"]) {
      expect((await get(`/api/sermons${bad}`, c)).statusCode, bad).toBe(400);
    }
  });
});

describe("sermons review: who can see sermons", () => {
  it("a member without a sermons library gets nothing, by list or by id", async () => {
    const w = await world();
    const c = w.outsider.cookie;
    const faith = w.id("Faith");
    expect(await list(c)).toEqual({ items: [], total: 0, facets: { preachers: [], series: [] } });
    expect((await list(c, "?q=faith")).items).toEqual([]);
    expect((await get(`/api/sermons/${faith}`, c)).statusCode).toBe(404);
    expect(
      (await e.api.post(`/api/sermons/${faith}/played`, { played: true }, { cookie: c }))
        .statusCode,
    ).toBe(404);
    expect((await putProgress(c, faith)).statusCode).toBe(404);
    expect((await get(`/api/items/${faith}/stream`, c)).statusCode).toBe(404);
    expect((await get(`/api/items/${faith}`, c)).statusCode).toBe(404);
    expect((await get(`/api/items/${faith}/bookmarks`, c)).statusCode).toBe(404);
    expect(e.opened.db.all(sql`SELECT 1 FROM progress WHERE target_id = ${faith}`)).toEqual([]);
    const home = (await get("/api/home", c)).body;
    for (const r of w.rows.filter((x) => x.library_id === w.sermonsLib)) {
      expect(home).not.toContain(r.id);
    }
    // The outsider still has their books.
    expect((await get("/api/items", c)).json().items).toHaveLength(1);
  });

  it("needs a session", async () => {
    const w = await world();
    const faith = w.id("Faith");
    expect((await e.api.get("/api/sermons")).statusCode).toBe(401);
    expect((await e.api.get(`/api/sermons/${faith}`)).statusCode).toBe(401);
    expect((await e.api.post(`/api/sermons/${faith}/played`, { played: true })).statusCode).toBe(
      401,
    );
  });

  it("an admin sees the sermons and can open one", async () => {
    const w = await world();
    const c = w.admin.cookie;
    expect((await list(c)).total).toBe(6);
    const d = await get(`/api/sermons/${w.id("Hope")}`, c);
    expect(d.statusCode).toBe(200);
    expect((await get(`/api/items/${w.id("Hope")}`, c)).statusCode).toBe(404);
  });
});

describe("sermons review: detail, played state, progress and playback", () => {
  it("returns the detail with one file and the member's download right", async () => {
    const w = await world();
    const c = w.member.cookie;
    const peace = w.id("Peace");
    const r = await get(`/api/sermons/${peace}`, c);
    expect(r.statusCode).toBe(200);
    const d = SermonDetail.parse(r.json());
    expect(d).toMatchObject({
      id: peace,
      libraryId: w.sermonsLib,
      title: "Peace",
      preacher: { name: "Pastor Example" },
      series: { name: "Romans", position: 2 },
      preachedOn: "1990",
      durationMs: 600_000,
      progress: null,
      canDownload: true,
    });
    expect(d.files).toHaveLength(1);
    expect(d.files[0]).toMatchObject({
      idx: 0,
      offsetMs: 0,
      durationMs: 600_000,
      size: 120,
      downloadPath: `/api/items/${peace}/files/${d.files[0]?.id}/download`,
    });
    // 404: a book id, an unknown id.
    expect((await get(`/api/sermons/${w.id("Emma")}`, c)).statusCode).toBe(404);
    expect((await get("/api/sermons/nope", c)).statusCode).toBe(404);
    // A grant without downloads says so.
    e.svc.libraries.setGrant({
      libraryId: w.sermonsLib,
      userId: w.member.account.id,
      role: "listener",
      canDownload: false,
    });
    expect((await get(`/api/sermons/${peace}`, c)).json().canDownload).toBe(false);
  });

  it("the existing progress endpoints take a sermon id: resume position, then played and unplayed", async () => {
    const w = await world();
    const c = w.member.cookie;
    const faith = w.id("Faith");
    const put = await putProgress(c, faith, { positionMs: 123_000 });
    expect(put.statusCode).toBe(200);
    expect(put.json().applied).toBe(true);
    let d = SermonDetail.parse((await get(`/api/sermons/${faith}`, c)).json());
    capture("sermon-detail", d);
    expect(d.progress).toMatchObject({ positionMs: 123_000, durationMs: 600_000, played: false });
    expect((await list(c)).items.find((i) => i.id === faith)?.progress).toEqual(d.progress);

    // The progress feed the clients sync from carries it under the book target type.
    const feed = (await get("/api/progress", c)).json().progress as Record<string, unknown>[];
    expect(feed.find((p) => p.targetId === faith)).toMatchObject({
      targetType: "book",
      positionMs: 123_000,
      isFinished: false,
    });

    const played = await e.api.post(
      `/api/sermons/${faith}/played`,
      { played: true },
      { cookie: c },
    );
    expect(played.statusCode).toBe(200);
    capture("sermon-played", played.json());
    expect(SermonProgress.parse(played.json())).toMatchObject({
      positionMs: 600_000,
      durationMs: 600_000,
      played: true,
    });
    d = SermonDetail.parse((await get(`/api/sermons/${faith}`, c)).json());
    expect(d.progress?.played).toBe(true);
    // The feed sees the same write, newer than the device's.
    const after = (await get("/api/progress", c)).json().progress as Record<string, number>[];
    const row = after.find((p) => (p.targetId as unknown as string) === faith);
    expect(row).toMatchObject({ isFinished: true, positionMs: 600_000 });
    expect(row?.clientUpdatedAt).toBeGreaterThan(put.json().progress.clientUpdatedAt);

    const un = await e.api.post(`/api/sermons/${faith}/played`, { played: false }, { cookie: c });
    capture("sermon-unplayed", un.json());
    expect(SermonProgress.parse(un.json())).toMatchObject({ positionMs: 0, played: false });
    expect(await titles(c, "?status=played")).toEqual([]);
    expect(await titles(c, "?status=inprogress")).toEqual([]);

    // Bad bodies.
    for (const body of [{}, { played: "yes" }, { isFinished: true }]) {
      expect(
        (await e.api.post(`/api/sermons/${faith}/played`, body, { cookie: c })).statusCode,
      ).toBe(400);
    }
    // A book id is not a sermon.
    expect(
      (await e.api.post(`/api/sermons/${w.id("Emma")}/played`, { played: true }, { cookie: c }))
        .statusCode,
    ).toBe(404);
    // "Mark as not started" through the shared route works with a sermon id as well.
    await putProgress(c, faith, { positionMs: 5000 });
    expect((await e.api.delete(`/api/items/${faith}/progress`, { cookie: c })).statusCode).toBe(
      204,
    );
    expect(await titles(c, "?status=inprogress")).toEqual([]);
  });

  it("streams and downloads a sermon through the shared item routes", async () => {
    const w = await world();
    const c = w.member.cookie;
    const hope = w.id("Hope");
    const stream = await get(`/api/items/${hope}/stream`, c);
    expect(stream.statusCode).toBe(200);
    capture("sermon-stream", stream.json());
    const files = stream.json().files as { fileId: string; url: string; durationMs: number }[];
    expect(files).toHaveLength(1);
    expect(files[0]?.durationMs).toBe(600_000);
    const media = await get(files[0]?.url as string, c);
    expect(media.statusCode).toBe(200);
    expect(media.body).toBe("d".repeat(130));
    const d = SermonDetail.parse((await get(`/api/sermons/${hope}`, c)).json());
    const dl = await get(d.files[0]?.downloadPath as string, c);
    expect(dl.statusCode).toBe(200);
    expect(dl.body).toBe("d".repeat(130));
    expect((await get(`/api/items/${hope}/bookmarks`, c)).statusCode).toBe(200);
  });
});

describe("sermons review: sermons never appear as books", () => {
  it("GET /api/items/:id is 404 for a sermon and the default list leaves sermons out", async () => {
    const w = await world();
    const c = w.member.cookie;
    for (const r of w.rows.filter((x) => x.library_id === w.sermonsLib)) {
      expect((await get(`/api/items/${r.id}`, c)).statusCode, r.title).toBe(404);
    }
    expect((await get(`/api/items/${w.id("Emma")}`, c)).statusCode).toBe(200);
    for (const qs of ["", "?q=faith", "?q=Romans", "?q=Teacher", `?library=${w.sermonsLib}`]) {
      const r = await get(`/api/items${qs}`, c);
      expect(r.statusCode).toBe(200);
      const got = (r.json().items as { title: string }[]).map((i) => i.title);
      expect(
        got.filter((t) => t !== "Emma"),
        qs,
      ).toEqual([]);
    }
  });

  // docs/API.md keeps `layout=sermons|all` "for older clients". Recorded here so the consequence is
  // a decision: the released Android app lists sermons through it and opens each row with
  // `GET /api/items/:id`, which now answers 404 for every one of them.
  it("the compat `layout=sermons` list still answers, but none of its rows opens on the item route", async () => {
    const w = await world();
    const c = w.member.cookie;
    const r = await get("/api/items?layout=sermons", c);
    expect(r.statusCode).toBe(200);
    const listed = r.json().items as { id: string; kind: string }[];
    expect(listed).toHaveLength(6);
    expect(listed.every((i) => i.kind === "book")).toBe(true);
    for (const i of listed) expect((await get(`/api/items/${i.id}`, c)).statusCode).toBe(404);
    const all = (await get("/api/items?layout=all", c)).json().items as { id: string }[];
    expect(all).toHaveLength(7);
  });

  it("Home: an in-progress sermon is a sermon card in Continue Listening and in a customized row", async () => {
    const w = await world();
    const c = w.member.cookie;
    const faith = w.id("Faith");
    const emma = w.id("Emma");
    await putProgress(c, emma, { positionMs: 5000 });
    await putProgress(c, faith, { positionMs: 120_000 });
    const res = await get("/api/home", c);
    expect(res.statusCode).toBe(200);
    capture("home-default", res.json());
    const home = HomeResponse.parse(res.json());
    expect(home.continueListening.map((x) => [x.kind, x.id])).toEqual([
      ["sermon", faith],
      ["book", emma],
    ]);
    const card = home.continueListening[0];
    expect(card).toMatchObject({
      kind: "sermon",
      title: "Faith",
      preacher: { name: "Pastor Example" },
      progress: { positionMs: 120_000, durationMs: 600_000, played: false },
    });
    expect(home.recentlyAdded.map((x) => x.id)).toEqual([emma]);

    const layout = {
      version: 1,
      rows: [
        { id: "c", kind: "continue", limit: 5 },
        { id: "cb", kind: "continue_books" },
        { id: "ra", kind: "recently_added" },
        {
          id: "p",
          kind: "pinned",
          pins: [
            { type: "book", id: faith },
            { type: "book", id: emma },
          ],
        },
      ],
    };
    expect((await e.api.put("/api/home/layout", { layout }, { cookie: c })).statusCode).toBe(200);
    const custom = await get("/api/home", c);
    capture("home-custom", custom.json());
    const rows = HomeResponse.parse(custom.json()).rows ?? [];
    const row = (id: string) => rows.find((r) => r.id === id)?.items ?? [];
    expect(row("c").map((x) => [x.type, x.id])).toEqual([
      ["sermon", faith],
      ["book", emma],
    ]);
    expect(row("c")[0]).toMatchObject({
      type: "sermon",
      title: "Faith",
      subtitle: "Pastor Example",
      progress: { position: 120_000, duration: 600_000 },
    });
    expect(row("cb").map((x) => [x.type, x.id])).toEqual([["book", emma]]);
    expect(row("ra").map((x) => x.id)).toEqual([emma]);
    // A sermon pinned as a book tile (how pins were stored before the sermon kind) shows as a sermon.
    expect(row("p").map((x) => [x.type, x.id])).toEqual([
      ["sermon", faith],
      ["book", emma],
    ]);

    // Played sermons leave Continue Listening.
    await e.api.post(`/api/sermons/${faith}/played`, { played: true }, { cookie: c });
    const done = HomeResponse.parse((await get("/api/home", c)).json());
    expect(done.continueListening.map((x) => x.kind)).toEqual(["book"]);
  });

  // "Jump back in" (Home `shortcuts`, top level and row) is a books surface when the tile says book.
  it("Home shortcuts never present a sermon as a book tile", async () => {
    const w = await world();
    const c = w.member.cookie;
    const faith = w.id("Faith");
    await putProgress(c, w.id("Emma"), { positionMs: 5000 });
    await putProgress(c, faith, { positionMs: 120_000 });
    const home = (await get("/api/home", c)).json();
    capture("home-shortcuts", { shortcuts: home.shortcuts, row: home.rows[0] });
    const asBook = (tiles: { kind?: string; type?: string; id: string | null }[]) =>
      tiles.filter((t) => t.id === faith && (t.kind === "book" || t.type === "book"));
    expect(asBook(home.shortcuts), "top-level shortcuts").toEqual([]);
    const row = (home.rows as { kind: string; items: never[] }[]).find(
      (r) => r.kind === "shortcuts",
    );
    expect(asBook(row?.items ?? []), "shortcuts row").toEqual([]);
  });
});

describe("sermons review: /api/me", () => {
  it("lists a sermon library as kind sermon next to a book and a music library", async () => {
    const w = await world();
    const music = e.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
    e.svc.libraries.setGrant({
      libraryId: music.id,
      userId: w.member.account.id,
      role: "listener",
    });
    const res = await get("/api/me", w.member.cookie);
    expect(res.statusCode).toBe(200);
    const me = res.json() as { libraries: { id: string; kind: string; bookLayout?: string }[] };
    const kinds = Object.fromEntries(me.libraries.map((l) => [l.id, l.kind]));
    expect(kinds[w.sermonsLib]).toBe("sermon");
    expect(kinds[w.booksLib]).toBe("book");
    expect(kinds[music.id]).toBe("music");
    // Old clients still find the field; it is `folders` for every non-legacy library.
    expect(me.libraries.map((l) => l.bookLayout)).toEqual(me.libraries.map(() => "folders"));
    capture("me", me);
  });
});

describe("sermons review: layout flips and rescans", () => {
  it("a full rescan keeps ids, dates and progress", async () => {
    const w = await world();
    const c = w.member.cookie;
    const faith = w.id("Faith");
    await putProgress(c, faith, { positionMs: 123_000 });
    const before = await list(c, "?sort=title");
    const scan = await e.api.post(
      `/api/libraries/${w.sermonsLib}/scan`,
      { full: true },
      { cookie: w.owner.cookie },
    );
    expect(scan.statusCode).toBe(202);
    await e.scans.idle();
    const after = await list(c, "?sort=title");
    expect(after.items.map((i) => [i.id, i.title, i.preachedOn, i.progress])).toEqual(
      before.items.map((i) => [i.id, i.title, i.preachedOn, i.progress]),
    );
    expect(after.facets).toEqual(before.facets);
  });

  it("sermons to folders: the section empties for everyone and old ids stop resolving", async () => {
    const w = await world();
    const c = w.member.cookie;
    const faith = w.id("Faith");
    await putProgress(c, faith, { positionMs: 123_000 });
    const off = await e.api.patch(
      `/api/libraries/${w.sermonsLib}`,
      { bookLayout: "folders" },
      { cookie: w.owner.cookie },
    );
    expect(off.statusCode).toBe(200);
    await e.scans.idle();
    expect(await list(c)).toEqual({ items: [], total: 0, facets: { preachers: [], series: [] } });
    expect((await get(`/api/sermons/${faith}`, c)).statusCode).toBe(404);
    expect(HomeResponse.parse((await get("/api/home", c)).json()).continueListening).toEqual([]);
    // They are books now (regrouped by folder), so the Books list has them.
    const books = (await get("/api/items", c)).json().items as { title: string }[];
    expect(books.map((b) => b.title).sort()).toEqual([
      "Emma",
      "Loose message",
      "Pastor Example",
      "Romans",
      "Teacher Sample",
    ]);
  });

  it("folders to sermons: books regroup into sermons and none stays behind as a book", async () => {
    const w = await world();
    const c = w.member.cookie;
    await e.api.patch(
      `/api/libraries/${w.sermonsLib}`,
      { bookLayout: "folders" },
      { cookie: w.owner.cookie },
    );
    await e.scans.idle();
    const asBooks = (await get("/api/items", c)).json().items as { id: string; title: string }[];
    const romans = asBooks.find((b) => b.title === "Romans")?.id as string;
    await putProgress(c, romans, { positionMs: 60_000, durationMs: 1_200_000 });
    const on = await e.api.patch(
      `/api/libraries/${w.sermonsLib}`,
      { bookLayout: "sermons" },
      { cookie: w.owner.cookie },
    );
    expect(on.statusCode).toBe(200);
    await e.scans.idle();
    const back = await list(c, "?sort=title");
    expect(back.items.map((i) => i.title)).toEqual([
      "Faith",
      "Grace",
      "Hope",
      "Loose message",
      "Mercy for today",
      "Peace",
    ]);
    expect(back.items.find((i) => i.title === "Peace")?.preachedOn).toBe("1990");
    expect(
      ((await get("/api/items", c)).json().items as { title: string }[]).map((b) => b.title),
    ).toEqual(["Emma"]);
    // The old multi-file book is gone by id on both surfaces, and Home has no dangling card for it.
    expect((await get(`/api/items/${romans}`, c)).statusCode).toBe(404);
    expect((await get(`/api/sermons/${romans}`, c)).statusCode).toBe(404);
    expect((await get("/api/home", c)).body).not.toContain(romans);
    // Documented behaviour, not a wish: a regroup makes new items, so listening state does not
    // follow a layout change (the book's progress row is orphaned, the new sermons start unplayed).
    expect(back.items.every((i) => i.progress === null)).toBe(true);
  });
});

describe("sermons review: parsePreachedOn edge cases", () => {
  const p = (name: string, tags: Record<string, string> = {}) => parsePreachedOn(name, tags);

  it("reads the documented file name forms", () => {
    expect(p("1985-03-10 Faith")).toBe("1985-03-10");
    expect(p("Faith 1985.03.10")).toBe("1985-03-10");
    expect(p("03-10-1985 Faith")).toBe("1985-03-10");
    expect(p("1985-3-1 Faith")).toBe("1985-03-01");
    expect(p("Faith (1985)")).toBe("1985");
    expect(p("Faith 1985")).toBe("1985");
    expect(p("2024-03-10T10-00 Faith")).toBe("2024-03-10");
  });

  it("never invents a date: impossible days, months and years fall through", () => {
    expect(p("Faith 1985-02-30")).toBe("1985"); // not a day; the year still reads
    expect(p("Faith 1985-13-01")).toBe("1985");
    expect(p("13-13-1985 Faith")).toBe("1985");
    expect(p("Romans 8.28-30")).toBeNull();
    expect(p("Faith 12345")).toBeNull();
    expect(p("Faith 3000")).toBeNull();
    expect(p("Faith", { date: "2001-13-01" })).toBeNull();
    expect(p("Faith", { date: "0000" })).toBeNull();
    expect(p("Faith", { year: "0" })).toBeNull();
    expect(p("Faith", { date: "not a date" })).toBeNull();
    expect(p("", {})).toBeNull();
  });

  it("uses tags in the documented order after the file name", () => {
    expect(p("1985-03-10 Faith", { date: "2001-05-06" })).toBe("1985-03-10");
    expect(p("Faith", { DATE: "2001-05-06T10:00:00Z" })).toBe("2001-05-06");
    expect(p("Faith", { recording_date: "20010506" })).toBe("2001-05-06");
    expect(p("Faith", { TDRC: "2001-05" })).toBe("2001-05");
    expect(p("Faith", { date: "2001", recording_date: "1999-01-02" })).toBe("1999-01-02");
    expect(p("Faith (1985)", { date: "2001" })).toBe("1985");
    expect(p("Faith", { date: "2001", year: "1999" })).toBe("2001");
    expect(p("Faith", { year: "1999" })).toBe("1999");
  });

  // Not in the contract; recorded so a change is a decision. See the review report.
  it("reads only what the file name clearly says; verse references and titles are not dates", () => {
    expect(p("20240310 Faith")).toBeNull(); // compact date in a file name: not read
    expect(p("3-10-24 Faith")).toBeNull(); // two-digit year: not read
    expect(p("Faith March 10, 1985")).toBe("1985"); // month names: year only
    expect(p("10-03-1985 Faith")).toBe("1985-10-03"); // always month-day-year
    expect(p("John 3.16.1985")).toBeNull(); // a dotted verse reference is not a date
    expect(p("The Year 2000 Problem")).toBeNull(); // a year mid-title is not the date
  });
});

describe("sermons review: MCP", () => {
  it("keeps sermons out of every books tool and books out of the sermons kind", async () => {
    const t = await makeMcpEnv();
    try {
      const lib = t.e.svc.libraries.create({
        name: "Messages",
        kind: "sermon",
        prefix: "sermons/",
      });
      t.e.svc.libraries.setGrant({ libraryId: lib.id, userId: t.mem.id, role: "listener" });
      const sermon = t.e.seed({
        libraryId: lib.id,
        sourceKey: "sermons/Pastor Example/An Author on Faith.mp3",
        title: "An Author on Faith",
        authors: ["Pastor Example"],
        preachedOn: "1985-03-10",
        files: [
          { key: "sermons/Pastor Example/An Author on Faith.mp3", size: 10, durationMs: 600_000 },
        ],
      }).itemId;
      const loose = t.e.seed({
        libraryId: lib.id,
        sourceKey: "sermons/Loose.mp3",
        title: "Loose word",
        authors: [],
        files: [{ key: "sermons/Loose.mp3", size: 10 }],
      }).itemId;
      const r = await t.as(t.mem.id, ["library:read", "library:write"]);

      // "Author" matches the book's author and the sermon's title: each lands in its own group.
      const both = await t.call(r.client, "search", { query: "Author" });
      expect(both.data.books.map((b: { id: string }) => b.id)).toEqual([t.book.itemId]);
      expect(both.data.sermons.map((b: { id: string }) => b.id)).toEqual([sermon]);
      expect(both.data.sermons[0].url).toContain(`/sermons/${sermon}`);
      expect(JSON.stringify(both.data.books)).not.toContain("/sermons/");
      expect(JSON.stringify(both.data.sermons)).not.toContain("/books/");
      // A sermon with no preacher, series, date or duration still has a well-formed row.
      const bare = await t.call(r.client, "search", { query: "Loose", kinds: ["sermons"] });
      expect(bare.data.sermons).toEqual([
        expect.objectContaining({
          id: loose,
          preacher: null,
          series: null,
          preachedOn: null,
          progress: null,
        }),
      ]);
      // One kind pages with a cursor like the other kinds.
      const page = await t.call(r.client, "search", {
        query: "Pastor",
        kinds: ["sermons"],
        limit: 1,
      });
      expect(page.isError).toBe(false);
      expect(page.data.sermons).toHaveLength(1);

      // A refused mark_finished writes nothing.
      const wrong = await t.call(r.client, "mark_finished", { kind: "book", id: sermon });
      expect(wrong.data.error.code).toBe("not_found");
      const rows = () =>
        t.e.opened.db.all<{ is_finished: number }>(
          sql`SELECT is_finished FROM progress WHERE target_id = ${sermon}`,
        );
      expect(rows()).toEqual([]);
      const other = await t.as(t.other.id, ["library:read", "library:write"]);
      const denied = await t.call(other.client, "mark_finished", { kind: "sermon", id: sermon });
      expect(denied.data.error.code).toBe("not_found");
      expect(rows()).toEqual([]);

      // Finished through MCP shows as played over HTTP, and never as a book in progress.
      const ok = await t.call(r.client, "mark_finished", { kind: "sermon", id: sermon });
      expect(ok.isError).toBe(false);
      expect(rows()).toEqual([{ is_finished: 1 }]);
      const svc = t.e.opened.db.all<{ position_ms: number; duration_ms: number }>(
        sql`SELECT position_ms, duration_ms FROM progress WHERE target_id = ${sermon}`,
      );
      expect(svc[0]?.position_ms).toBe(600_000);
      const inProgress = await t.call(r.client, "books_in_progress");
      expect(JSON.stringify(inProgress.data)).not.toContain(sermon);
    } finally {
      await t.close();
    }
  });
});
