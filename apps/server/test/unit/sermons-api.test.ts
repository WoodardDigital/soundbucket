import { HomeResponse, SermonDetail, SermonsResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const DEVICE = "dev-1";
const progressBody = (over: Record<string, unknown> = {}) => ({
  positionMs: 1000,
  durationMs: 600_000,
  isFinished: false,
  clientUpdatedAt: Date.now(),
  deviceId: DEVICE,
  ...over,
});

async function setup() {
  const e = makeMediaEnv();
  env = e;
  const w = await e.world();
  const lib = e.svc.libraries.create({
    name: "Messages",
    kind: "sermon",
    prefix: "sermons/",
  });
  const hiddenLib = e.svc.libraries.create({
    name: "Private messages",
    kind: "sermon",
    prefix: "hidden/",
  });
  e.svc.libraries.setGrant({ libraryId: lib.id, userId: w.listener.id, role: "listener" });
  const sermon = (
    key: string,
    title: string,
    preacher: string,
    extra: {
      series?: { name: string; sequence: string | null };
      preachedOn?: string;
      addedAt: number;
      libraryId?: string;
    },
  ) =>
    e.seed({
      libraryId: extra.libraryId ?? lib.id,
      sourceKey: `sermons/${key}`,
      title,
      authors: [preacher],
      series: extra.series,
      preachedOn: extra.preachedOn,
      addedAt: extra.addedAt,
      files: [{ key: `sermons/${key}`, size: 10, durationMs: 600_000 }],
    });
  const faith = sermon("Pastor Example/Faith.mp3", "Faith", "Pastor Example", {
    preachedOn: "1985-03-10",
    addedAt: 100,
  });
  const hope = sermon("Pastor Example/Romans/02 - Hope.mp3", "Hope", "Pastor Example", {
    series: { name: "Romans", sequence: "2" },
    preachedOn: "1990",
    addedAt: 200,
  });
  const love = sermon("Pastor Example/Romans/01 - Love.mp3", "Love", "Pastor Example", {
    series: { name: "Romans", sequence: "1" },
    preachedOn: "1990-05",
    addedAt: 300,
  });
  const grace = sermon("Teacher Sample/Grace.mp3", "Grace", "Teacher Sample", {
    addedAt: 400,
  });
  const mercy = sermon("Teacher Sample/Acts/Mercy.mp3", "Mercy", "Teacher Sample", {
    series: { name: "Acts", sequence: "first" },
    preachedOn: "2001-01-01",
    addedAt: 50,
  });
  const secret = sermon("Other/Secret.mp3", "Secret message", "Hidden Preacher", {
    series: { name: "Hidden series", sequence: null },
    preachedOn: "2020-01-01",
    addedAt: 500,
    libraryId: hiddenLib.id,
  });
  const book = e.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Austen/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/Austen/Emma/a.mp3", size: 10, durationMs: 600_000 }],
    addedAt: 600,
  });
  e.svc.libraries.setGrant({ libraryId: w.lib.id, userId: w.listener.id, role: "listener" });
  return {
    e,
    w,
    lib,
    hiddenLib,
    ids: {
      faith: faith.itemId,
      hope: hope.itemId,
      love: love.itemId,
      grace: grace.itemId,
      mercy: mercy.itemId,
      secret: secret.itemId,
      book: book.itemId,
    },
    listener: await e.cookieFor(w.listener),
    outsider: await e.cookieFor(w.outsider),
    admin: await e.cookieFor(w.admin),
  };
}
type S = Awaited<ReturnType<typeof setup>>;

const list = async (s: S, qs = "", cookie = s.listener) => {
  const r = await s.e.api.get(`/api/sermons${qs}`, { cookie });
  expect(r.statusCode).toBe(200);
  return SermonsResponse.parse(r.json());
};
const titles = async (s: S, qs = "") => (await list(s, qs)).items.map((i) => i.title);
const putProgress = (s: S, id: string, over: Record<string, unknown>) =>
  s.e.api.put(`/api/progress/books/${id}`, progressBody(over), { cookie: s.listener });

describe("GET /api/sermons", () => {
  it("lists newest first by date preached, then added; sermons without a date come last", async () => {
    const s = await setup();
    expect(await titles(s)).toEqual(["Mercy", "Love", "Hope", "Faith", "Grace"]);
    expect(await titles(s, "?sort=oldest")).toEqual(["Faith", "Hope", "Love", "Mercy", "Grace"]);
    expect(await titles(s, "?sort=title")).toEqual(["Faith", "Grace", "Hope", "Love", "Mercy"]);
  });

  it("returns the summary shape with preacher, series position, date and duration", async () => {
    const s = await setup();
    const all = await list(s);
    const love = all.items.find((i) => i.title === "Love");
    expect(love).toMatchObject({
      id: s.ids.love,
      libraryId: s.lib.id,
      preacher: { name: "Pastor Example" },
      series: { name: "Romans", position: 1 },
      preachedOn: "1990-05",
      durationMs: 600_000,
      progress: null,
      addedAt: 300,
    });
    // a non-numeric sequence has no position; no series is null
    expect(all.items.find((i) => i.title === "Mercy")?.series?.position).toBeNull();
    expect(all.items.find((i) => i.title === "Faith")?.series).toBeNull();
    expect(all.items.find((i) => i.title === "Grace")?.preachedOn).toBeNull();
    expect(all.total).toBe(5);
  });

  it("filters by preacher and by series using facet ids", async () => {
    const s = await setup();
    const { facets } = await list(s);
    const pastor = facets.preachers.find((p) => p.name === "Pastor Example");
    const romans = facets.series.find((x) => x.name === "Romans");
    expect(await titles(s, `?preacher=${pastor?.id}`)).toEqual(["Love", "Hope", "Faith"]);
    expect(await titles(s, `?series=${romans?.id}`)).toEqual(["Love", "Hope"]);
    const teacher = facets.preachers.find((p) => p.name === "Teacher Sample");
    expect(await titles(s, `?preacher=${teacher?.id}&series=${romans?.id}`)).toEqual([]);
    expect(await titles(s, "?preacher=nope")).toEqual([]);
  });

  it("searches title, preacher and series", async () => {
    const s = await setup();
    expect(await titles(s, "?q=hope")).toEqual(["Hope"]);
    expect(await titles(s, "?q=Teacher")).toEqual(["Mercy", "Grace"]);
    expect(await titles(s, "?q=romans")).toEqual(["Love", "Hope"]);
    expect(await titles(s, "?q=zzz")).toEqual([]);
    const bad = await s.e.api.get("/api/sermons?q=***", { cookie: s.listener });
    expect(bad.statusCode).toBe(400);
  });

  it("filters by status from the caller's own progress", async () => {
    const s = await setup();
    await putProgress(s, s.ids.faith, { positionMs: 5000 });
    await putProgress(s, s.ids.hope, { positionMs: 600_000, isFinished: true });
    expect(await titles(s, "?status=inprogress")).toEqual(["Faith"]);
    expect(await titles(s, "?status=played")).toEqual(["Hope"]);
    expect(await titles(s, "?status=unplayed")).toEqual(["Mercy", "Love", "Grace"]);
    expect(await titles(s, "?status=all")).toHaveLength(5);
    const faith = (await list(s)).items.find((i) => i.title === "Faith");
    expect(faith?.progress).toMatchObject({ positionMs: 5000, durationMs: 600_000, played: false });
    // someone else's progress never shows
    const admin = await list(s, "?status=inprogress", s.admin);
    expect(admin.items).toEqual([]);
    expect(
      (await s.e.api.get("/api/sermons?status=bogus", { cookie: s.listener })).statusCode,
    ).toBe(400);
  });

  it("pages with limit and offset and reports the total", async () => {
    const s = await setup();
    const page1 = await list(s, "?limit=2");
    expect(page1.items.map((i) => i.title)).toEqual(["Mercy", "Love"]);
    expect(page1.total).toBe(5);
    expect(await titles(s, "?limit=2&offset=4")).toEqual(["Grace"]);
    expect((await s.e.api.get("/api/sermons?limit=0", { cookie: s.listener })).statusCode).toBe(
      400,
    );
  });

  it("returns facets for the caller's libraries that ignore the filters, series narrowed by preacher", async () => {
    const s = await setup();
    const unfiltered = (await list(s)).facets;
    expect(unfiltered.preachers.map((p) => [p.name, p.count])).toEqual([
      ["Pastor Example", 3],
      ["Teacher Sample", 2],
    ]);
    expect(unfiltered.series.map((x) => [x.name, x.count])).toEqual([
      ["Acts", 1],
      ["Romans", 2],
    ]);
    const pastor = unfiltered.preachers.find((p) => p.name === "Pastor Example");
    const romans = unfiltered.series.find((x) => x.name === "Romans");
    expect(romans?.preacherId).toBe(pastor?.id);
    // filters and search do not change the preacher facet
    const filtered = (await list(s, `?q=hope&series=${romans?.id}&status=played`)).facets;
    expect(filtered.preachers).toEqual(unfiltered.preachers);
    expect(filtered.series).toEqual(unfiltered.series);
    // preacher narrows the series facet only
    const teacher = unfiltered.preachers.find((p) => p.name === "Teacher Sample");
    const narrowed = (await list(s, `?preacher=${teacher?.id}`)).facets;
    expect(narrowed.series.map((x) => x.name)).toEqual(["Acts"]);
    expect(narrowed.preachers).toEqual(unfiltered.preachers);
    // the hidden library's preacher and series never appear
    expect(JSON.stringify(unfiltered)).not.toContain("Hidden");
  });

  it("is scoped to the sermons libraries the caller can reach", async () => {
    const s = await setup();
    const all = await list(s);
    expect(JSON.stringify(all)).not.toContain("Secret");
    expect(all.items.map((i) => i.title)).not.toContain("Emma");
    const none = await list(s, "", s.outsider);
    expect(none).toMatchObject({ items: [], total: 0, facets: { preachers: [], series: [] } });
    // an admin reaches every library
    const admin = await list(s, "", s.admin);
    expect(admin.items.map((i) => i.title)).toContain("Secret message");
  });

  it("needs a session", async () => {
    const s = await setup();
    expect((await s.e.api.get("/api/sermons")).statusCode).toBe(401);
    expect((await s.e.api.get(`/api/sermons/${s.ids.faith}`)).statusCode).toBe(401);
    expect(
      (await s.e.api.post(`/api/sermons/${s.ids.faith}/played`, { played: true })).statusCode,
    ).toBe(401);
  });

  it("hides a sermon whose file is missing", async () => {
    const s = await setup();
    s.e.seed({
      libraryId: s.lib.id,
      sourceKey: "sermons/Gone.mp3",
      title: "Gone",
      authors: ["Pastor Example"],
      files: [{ key: "sermons/Gone.mp3", size: 1, missing: true }],
    });
    expect(await titles(s, "?q=gone")).toEqual([]);
  });
});

describe("GET /api/sermons/:id", () => {
  it("returns the detail with files and download rights", async () => {
    const s = await setup();
    const r = await s.e.api.get(`/api/sermons/${s.ids.love}`, { cookie: s.listener });
    expect(r.statusCode).toBe(200);
    const d = SermonDetail.parse(r.json());
    expect(d).toMatchObject({
      id: s.ids.love,
      title: "Love",
      preacher: { name: "Pastor Example" },
      series: { name: "Romans", position: 1 },
      preachedOn: "1990-05",
      canDownload: true,
    });
    expect(d.files).toHaveLength(1);
    expect(d.files[0]?.downloadPath).toBe(
      `/api/items/${s.ids.love}/files/${d.files[0]?.id}/download`,
    );
  });

  it("404s for a book, an unknown id and a sermon the caller cannot reach", async () => {
    const s = await setup();
    for (const id of [s.ids.book, "nope", s.ids.secret]) {
      const r = await s.e.api.get(`/api/sermons/${id}`, { cookie: s.listener });
      expect(r.statusCode, id).toBe(404);
    }
    expect(
      (await s.e.api.get(`/api/sermons/${s.ids.faith}`, { cookie: s.outsider })).statusCode,
    ).toBe(404);
  });
});

describe("POST /api/sermons/:id/played", () => {
  it("marks played, keeps the position at the end, then clears it", async () => {
    const s = await setup();
    const post = (played: boolean, id = s.ids.faith, cookie = s.listener) =>
      s.e.api.post(`/api/sermons/${id}/played`, { played }, { cookie });
    const on = await post(true);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ positionMs: 600_000, durationMs: 600_000, played: true });
    expect(typeof on.json().updatedAt).toBe("number");
    expect(await titles(s, "?status=played")).toEqual(["Faith"]);
    // the existing progress feed sees it as a finished book
    const feed = (await s.e.api.get("/api/progress", { cookie: s.listener })).json();
    expect(feed.progress).toEqual([
      expect.objectContaining({ targetType: "book", targetId: s.ids.faith, isFinished: true }),
    ]);

    const off = await post(false);
    expect(off.json()).toMatchObject({ positionMs: 0, played: false });
    expect(await titles(s, "?status=played")).toEqual([]);
    expect(await titles(s, "?status=unplayed")).toHaveLength(5);
    // toggling twice in the same millisecond still lands in order
    expect((await post(true)).json().played).toBe(true);
    expect((await post(true)).json().played).toBe(true);
    const d = SermonDetail.parse(
      (await s.e.api.get(`/api/sermons/${s.ids.faith}`, { cookie: s.listener })).json(),
    );
    expect(d.progress?.played).toBe(true);
  });

  it("does not add play history and never touches other members", async () => {
    const s = await setup();
    await s.e.api.post(
      `/api/sermons/${s.ids.faith}/played`,
      { played: true },
      { cookie: s.listener },
    );
    const adminView = await list(s, "", s.admin);
    expect(adminView.items.every((i) => i.progress === null)).toBe(true);
  });

  it("404s for books and unreachable sermons, 400s for a bad body", async () => {
    const s = await setup();
    const post = (id: string, body: unknown, cookie = s.listener) =>
      s.e.api.post(`/api/sermons/${id}/played`, body, { cookie });
    expect((await post(s.ids.book, { played: true })).statusCode).toBe(404);
    expect((await post(s.ids.secret, { played: true })).statusCode).toBe(404);
    expect((await post("nope", { played: true })).statusCode).toBe(404);
    expect((await post(s.ids.faith, { played: true }, s.outsider)).statusCode).toBe(404);
    expect((await post(s.ids.faith, { played: "yes" })).statusCode).toBe(400);
    expect((await post(s.ids.faith, {})).statusCode).toBe(400);
  });
});

describe("sermons stay out of the books surfaces", () => {
  it("makes /api/items/:id 404 for a sermon, while books still resolve", async () => {
    const s = await setup();
    expect(
      (await s.e.api.get(`/api/items/${s.ids.faith}`, { cookie: s.listener })).statusCode,
    ).toBe(404);
    expect((await s.e.api.get(`/api/items/${s.ids.book}`, { cookie: s.listener })).statusCode).toBe(
      200,
    );
    // an admin reaches the sermon's library but it is still not a book
    expect((await s.e.api.get(`/api/items/${s.ids.faith}`, { cookie: s.admin })).statusCode).toBe(
      404,
    );
  });

  it("keeps the shared machinery working with the sermon id (cover route, bookmarks, progress)", async () => {
    const s = await setup();
    expect(
      (await s.e.api.get(`/api/items/${s.ids.faith}/bookmarks`, { cookie: s.listener })).statusCode,
    ).toBe(200);
    expect((await putProgress(s, s.ids.faith, { positionMs: 42 })).statusCode).toBe(200);
  });

  it("shows an in-progress sermon in Continue Listening as kind sermon, never in book rows", async () => {
    const s = await setup();
    await putProgress(s, s.ids.love, { positionMs: 300_000 });
    await putProgress(s, s.ids.book, { positionMs: 1000 });
    const home = (await s.e.api.get("/api/home", { cookie: s.listener })).json();
    const parsed = HomeResponse.parse(home);
    expect(parsed.continueListening.map((c) => [c.kind, c.title])).toEqual(
      expect.arrayContaining([
        ["sermon", "Love"],
        ["book", "Emma"],
      ]),
    );
    expect(parsed.recentlyAdded.map((c) => c.title)).not.toContain("Love");
    expect(parsed.recentlyAdded.map((c) => c.title)).toContain("Emma");

    const rows = home.rows as { kind: string; items: Record<string, unknown>[] }[];
    const cont = rows.find((r) => r.kind === "continue");
    const card = cont?.items.find((c) => c.type === "sermon");
    expect(card).toMatchObject({
      type: "sermon",
      id: s.ids.love,
      title: "Love",
      subtitle: "Pastor Example",
      progress: { position: 300_000, duration: 600_000 },
    });
    // a layout with only the books row has no sermons in it
    const custom = {
      version: 1,
      rows: [{ id: "cb", kind: "continue_books" }],
    };
    await s.e.api.put("/api/home/layout", { layout: custom }, { cookie: s.listener });
    const homeBooks = (await s.e.api.get("/api/home", { cookie: s.listener })).json();
    expect(homeBooks.rows[0].items.map((c: { type: string }) => c.type)).toEqual(["book"]);
    // finished or untouched sermons leave Continue Listening
    await s.e.api.post(
      `/api/sermons/${s.ids.love}/played`,
      { played: true },
      { cookie: s.listener },
    );
    const after = HomeResponse.parse(
      (await s.e.api.get("/api/home", { cookie: s.listener })).json(),
    );
    expect(after.continueListening.map((c) => c.kind)).not.toContain("sermon");
  });

  it("shows a sermon pinned as a book tile as a sermon card, never a book", async () => {
    const s = await setup();
    const pin = await s.e.api.post(
      "/api/home/pins",
      { pin: { type: "book", id: s.ids.faith } },
      { cookie: s.listener },
    );
    expect(pin.statusCode).toBe(200);
    const home = (await s.e.api.get("/api/home", { cookie: s.listener })).json();
    const pinned = (home.rows as { kind: string; items: unknown[] }[]).find(
      (r) => r.kind === "pinned",
    );
    const items = (pinned?.items ?? []) as { type: string; id: string }[];
    expect(items.map((c) => [c.type, c.id])).toEqual([["sermon", s.ids.faith]]);
  });
});
