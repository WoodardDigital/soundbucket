import {
  defaultHomeLayout,
  HomeLayout,
  HomeLayoutResponse,
  HomeResponse,
  type HomeLayout as Layout,
  type Pin,
} from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { addPin, removePin } from "../../src/home/layout.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const row = (over: Record<string, unknown> = {}) => ({ id: "r1", kind: "continue", ...over });
const layout = (rows: unknown[]) => ({ version: 1, rows });

describe("layout schema", () => {
  it("accepts the default layout and a full pinned row", () => {
    expect(HomeLayout.safeParse(defaultHomeLayout()).success).toBe(true);
    const pins: Pin[] = [
      { type: "book", id: "b" },
      { type: "liked" },
      { type: "view", view: "books_in_progress" },
      { type: "genre", id: "g" },
    ];
    expect(
      HomeLayout.safeParse(
        layout([row({ kind: "pinned", pins, title: "Mine", hidden: true, limit: 30 })]),
      ).success,
    ).toBe(true);
  });

  const bad: [string, unknown][] = [
    ["unknown kind", layout([row({ kind: "nope" })])],
    ["bad version", { version: 2, rows: [] }],
    ["duplicate ids", layout([row(), row()])],
    ["pins on a non-pinned row", layout([row({ pins: [] })])],
    ["limit 0", layout([row({ limit: 0 })])],
    ["limit 31", layout([row({ limit: 31 })])],
    ["fractional limit", layout([row({ limit: 1.5 })])],
    ["empty title", layout([row({ title: "" })])],
    ["long title", layout([row({ title: "x".repeat(61) })])],
    ["bad id characters", layout([row({ id: "a b" })])],
    ["long id", layout([row({ id: "x".repeat(41) })])],
    ["too many rows", layout(Array.from({ length: 21 }, (_, i) => row({ id: `r${i}` })))],
    [
      "too many pins",
      layout([
        row({
          kind: "pinned",
          pins: Array.from({ length: 31 }, (_, i) => ({ type: "book", id: `b${i}` })),
        }),
      ]),
    ],
    ["unknown pin type", layout([row({ kind: "pinned", pins: [{ type: "movie", id: "x" }] })])],
    ["bad view", layout([row({ kind: "pinned", pins: [{ type: "view", view: "nope" }] })])],
    ["book pin without id", layout([row({ kind: "pinned", pins: [{ type: "book" }] })])],
    ["unknown row field", layout([row({ extra: 1 })])],
  ];
  it.each(bad)("rejects %s", (_n, body) => {
    expect(HomeLayout.safeParse(body).success).toBe(false);
  });
});

describe("pin operations", () => {
  const book = (id: string): Pin => ({ type: "book", id });
  const mk = () => `new-${Math.random().toString(16).slice(2)}`;

  it("creates a Pinned row on top when there is none", () => {
    const r = addPin(defaultHomeLayout(), book("a"), undefined, mk);
    expect(r.ok && r.changed).toBe(true);
    if (!r.ok) return;
    expect(r.layout.rows[0]).toMatchObject({ kind: "pinned", title: "Pinned", pins: [book("a")] });
    expect(r.layout.rows).toHaveLength(5);
    expect(HomeLayout.safeParse(r.layout).success).toBe(true);
  });

  it("appends to the first pinned row, or the named one, and no-ops on a repeat", () => {
    const base: Layout = {
      version: 1,
      rows: [
        { id: "p1", kind: "pinned", pins: [book("a")] },
        { id: "p2", kind: "pinned", pins: [] },
      ],
    };
    const first = addPin(base, book("b"), undefined, mk);
    expect(first.ok && first.layout.rows[0]?.pins).toEqual([book("a"), book("b")]);
    const named = addPin(base, { type: "liked" }, "p2", mk);
    expect(named.ok && named.layout.rows[1]?.pins).toEqual([{ type: "liked" }]);
    const dup = addPin(base, book("a"), undefined, mk);
    expect(dup).toMatchObject({ ok: true, changed: false });
    expect(addPin(base, book("a"), "nope", mk)).toEqual({ ok: false, error: "row_not_found" });
  });

  it("reports a full row and a full layout", () => {
    const pins = Array.from({ length: 30 }, (_, i) => book(`b${i}`));
    expect(
      addPin({ version: 1, rows: [{ id: "p", kind: "pinned", pins }] }, book("x"), undefined, mk),
    ).toEqual({ ok: false, error: "row_full" });
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, kind: "continue" as const }));
    expect(addPin({ version: 1, rows }, book("x"), undefined, mk)).toEqual({
      ok: false,
      error: "layout_full",
    });
  });

  it("removes from one row or from all", () => {
    const base: Layout = {
      version: 1,
      rows: [
        { id: "p1", kind: "pinned", pins: [book("a"), book("b")] },
        { id: "p2", kind: "pinned", pins: [book("a")] },
      ],
    };
    const one = removePin(base, book("a"), "p1");
    expect(one.layout.rows.map((r) => r.pins?.length)).toEqual([1, 1]);
    const all = removePin(base, book("a"), undefined);
    expect(all.layout.rows.map((r) => r.pins?.length)).toEqual([1, 0]);
    expect(removePin(base, book("zzz"), undefined).changed).toBe(false);
  });
});

async function setup() {
  env = makeMediaEnv();
  const w = await env.world();
  const music = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  env.svc.libraries.setGrant({ libraryId: music.id, userId: w.listener.id, role: "listener" });
  const cookie = await env.cookieFor(w.listener);
  const outsider = await env.cookieFor(w.outsider);
  const book = env.seed({
    libraryId: w.lib.id,
    sourceKey: "books/A/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    files: [{ key: "books/A/Emma/a.mp3", size: 10 }],
    addedAt: 1000,
  });
  const book2 = env.seed({
    libraryId: w.lib.id,
    sourceKey: "books/A/Mort/",
    title: "Mort",
    authors: ["Terry Pratchett"],
    files: [{ key: "books/A/Mort/a.mp3", size: 10 }],
    addedAt: 2000,
  });
  const secret = env.seed({
    libraryId: w.other.id,
    sourceKey: "other/S/",
    title: "Secret Book",
    authors: ["Hidden"],
    files: [{ key: "other/S/s.mp3", size: 5 }],
    addedAt: 3000,
  });
  const alb = seedAlbum(env, {
    libraryId: music.id,
    title: "Abbey Road",
    albumArtist: "The Beatles",
    addedAt: 1500,
    tracks: [{ title: "Come Together", genres: ["Rock"] }],
  });
  const hidden = seedAlbum(env, {
    libraryId: w.other.id,
    title: "Hidden Album",
    albumArtist: "Nobody",
    addedAt: 100,
    tracks: [{ title: "T" }],
  });
  const artistId = [...alb.artistIds.values()][0] as string;
  return { env, w, cookie, outsider, book, book2, secret, alb, hidden, artistId, music };
}

const get = (url: string, cookie: string) => (env as MediaEnv).api.get(url, { cookie });
const put = (cookie: string, l: unknown) =>
  (env as MediaEnv).api.put("/api/home/layout", { layout: l }, { cookie });
const home = async (cookie: string) => HomeResponse.parse((await get("/api/home", cookie)).json());
const pinned = (pins: Pin[], over: Record<string, unknown> = {}) => ({
  id: "p1",
  kind: "pinned",
  pins,
  ...over,
});

describe("layout routes", () => {
  it("serves the default, round-trips PUT/GET and resets with DELETE", async () => {
    const s = await setup();
    const first = HomeLayoutResponse.parse((await get("/api/home/layout", s.cookie)).json());
    expect(first).toEqual({ layout: defaultHomeLayout(), isDefault: true, updatedAt: null });
    const mine = layout([row({ id: "c", kind: "continue_books", limit: 3 }), pinned([])]);
    const saved = await put(s.cookie, mine);
    expect(saved.statusCode, saved.body).toBe(200);
    const back = HomeLayoutResponse.parse((await get("/api/home/layout", s.cookie)).json());
    expect(back.layout).toEqual(mine);
    expect(back.isDefault).toBe(false);
    expect(back.updatedAt).toBeTypeOf("number");
    // Per account.
    expect(
      HomeLayoutResponse.parse((await get("/api/home/layout", s.outsider)).json()).isDefault,
    ).toBe(true);
    const del = await s.env.api.delete("/api/home/layout", { cookie: s.cookie });
    expect(del.statusCode).toBe(204);
    expect(
      HomeLayoutResponse.parse((await get("/api/home/layout", s.cookie)).json()).isDefault,
    ).toBe(true);
  });

  it("answers 400 invalid_layout for every bad layout and 401 without a session", async () => {
    const s = await setup();
    for (const body of [
      layout([row({ kind: "nope" })]),
      layout([row(), row()]),
      layout([row({ pins: [] })]),
      layout([row({ limit: 99 })]),
      "not a layout",
    ]) {
      const res = await put(s.cookie, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe("invalid_layout");
    }
    expect((await s.env.api.put("/api/home/layout", { layout: layout([]) }, {})).statusCode).toBe(
      401,
    );
    expect((await s.env.api.get("/api/home/layout")).statusCode).toBe(401);
  });

  it("stores pins to things the member cannot see without resolving them", async () => {
    const s = await setup();
    const res = await put(s.cookie, layout([pinned([{ type: "book", id: "does-not-exist" }])]));
    expect(res.statusCode).toBe(200);
    expect(res.json().layout.rows[0].pins).toHaveLength(1);
  });
});

describe("pin routes", () => {
  const post = (cookie: string, body: unknown) =>
    (env as MediaEnv).api.post("/api/home/pins", body, { cookie });
  const del = (cookie: string, body: unknown) =>
    (env as MediaEnv).api.delete("/api/home/pins", { cookie, body });

  it("adds, is idempotent, creates the row, removes", async () => {
    const s = await setup();
    const pin = { type: "book", id: s.book.itemId };
    const a = await post(s.cookie, { pin });
    expect(a.statusCode, a.body).toBe(200);
    const l = HomeLayoutResponse.parse(a.json());
    expect(l.isDefault).toBe(false);
    expect(l.layout.rows[0]).toMatchObject({ kind: "pinned", title: "Pinned", pins: [pin] });
    expect(l.layout.rows).toHaveLength(5);
    const again = HomeLayoutResponse.parse((await post(s.cookie, { pin })).json());
    expect(again.layout).toEqual(l.layout);
    const second = HomeLayoutResponse.parse(
      (await post(s.cookie, { pin: { type: "liked" } })).json(),
    );
    expect(second.layout.rows[0]?.pins).toEqual([pin, { type: "liked" }]);
    const gone = HomeLayoutResponse.parse((await del(s.cookie, { pin })).json());
    expect(gone.layout.rows[0]?.pins).toEqual([{ type: "liked" }]);
    // Removing something that is not pinned is a no-op.
    expect((await del(s.cookie, { pin })).statusCode).toBe(200);
  });

  it("targets a row, answers 404 for a missing row and 409 row_full", async () => {
    const s = await setup();
    expect(
      (await put(s.cookie, layout([pinned([], { id: "a" }), pinned([], { id: "b" })]))).statusCode,
    ).toBe(200);
    const pin = { type: "book", id: s.book.itemId };
    const b = HomeLayoutResponse.parse((await post(s.cookie, { pin, rowId: "b" })).json());
    expect(b.layout.rows.map((r) => r.pins?.length)).toEqual([0, 1]);
    expect((await post(s.cookie, { pin, rowId: "zzz" })).statusCode).toBe(404);
    expect((await post(s.cookie, { pin: { type: "nope" } })).statusCode).toBe(400);
    const full = Array.from({ length: 30 }, (_, i) => ({ type: "book", id: `b${i}` }));
    await put(s.cookie, layout([pinned(full as Pin[])]));
    const r = await post(s.cookie, { pin });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("row_full");
  });
});

describe("GET /api/home rows", () => {
  it("keeps the existing fields and adds the default rows", async () => {
    const s = await setup();
    await s.env.api.put(
      `/api/progress/books/${s.book.itemId}`,
      {
        positionMs: 5000,
        durationMs: 120_000,
        isFinished: false,
        clientUpdatedAt: s.env.clock.t - 1000,
        deviceId: "d",
      },
      { cookie: s.cookie },
    );
    const h = await home(s.cookie);
    expect(h.continueListening.map((i) => i.title)).toEqual(["Emma"]);
    expect(h.recentlyAdded.map((i) => i.title)).toEqual(["Mort", "Abbey Road", "Emma"]);
    expect((h.rows ?? []).map((r) => r.kind)).toEqual([
      "shortcuts",
      "continue",
      "new_episodes",
      "recently_added",
    ]);
    const cont = (h.rows ?? []).find((r) => r.kind === "continue");
    expect(cont?.title).toBe("Continue listening");
    expect(cont?.items[0]).toMatchObject({
      type: "book",
      id: s.book.itemId,
      title: "Emma",
      subtitle: "Jane Austen",
      kind: "book",
    });
    expect(cont?.items[0]?.progress).toMatchObject({ position: 5000, duration: 120_000 });
    expect(
      (h.rows ?? []).find((r) => r.kind === "recently_added")?.items.map((i) => i.type),
    ).toEqual(["book", "album", "book"]);
  });

  it("applies row limits, titles and hidden rows", async () => {
    const s = await setup();
    await put(
      s.cookie,
      layout([
        row({ id: "a", kind: "recently_added", limit: 2, title: "Fresh" }),
        row({ id: "b", kind: "continue_books", hidden: true }),
        row({ id: "c", kind: "continue_podcasts" }),
      ]),
    );
    const h = await home(s.cookie);
    expect((h.rows ?? []).map((r) => [r.id, r.title, r.items.length])).toEqual([
      ["a", "Fresh", 2],
      ["c", "Continue podcasts", 0],
    ]);
    // Legacy fields still use their own limits.
    expect(h.recentlyAdded).toHaveLength(3);
  });

  it("resolves every pin type in order and drops what is not visible", async () => {
    const s = await setup();
    const r = await s.env.api.post(
      "/api/playlists",
      { name: "Road trip", trackIds: s.alb.trackIds },
      { cookie: s.cookie },
    );
    const playlistId = r.json().id as string;
    const genres = (await get(`/api/music/genres`, s.cookie)).json();
    const genreId = (genres.genres ?? genres)[0].id as string;
    const pins: Pin[] = [
      { type: "playlist", id: playlistId },
      { type: "album", id: s.alb.albumId },
      { type: "book", id: s.book2.itemId },
      { type: "artist", id: s.artistId },
      { type: "genre", id: genreId },
      { type: "library", id: s.w.lib.id },
      { type: "liked" },
      { type: "view", view: "books_in_progress" },
      // Not visible: ungranted book/album/library, unknown id.
      { type: "book", id: s.secret.itemId },
      { type: "album", id: s.hidden.albumId },
      { type: "library", id: s.w.other.id },
      { type: "podcast", id: "nope" },
    ];
    expect((await put(s.cookie, layout([pinned(pins)]))).statusCode).toBe(200);
    const h = await home(s.cookie);
    const items = (h.rows ?? [])[0]?.items ?? [];
    expect(items.map((i) => [i.type, i.id])).toEqual([
      ["playlist", playlistId],
      ["album", s.alb.albumId],
      ["book", s.book2.itemId],
      ["artist", s.artistId],
      ["genre", genreId],
      ["library", s.w.lib.id],
      ["liked", null],
      ["view", null],
    ]);
    expect(items[2]).toMatchObject({ title: "Mort", subtitle: "Terry Pratchett" });
    expect(items[7]).toMatchObject({ view: "books_in_progress" });
    // The stored layout still has all twelve pins.
    const stored = HomeLayoutResponse.parse((await get("/api/home/layout", s.cookie)).json());
    expect(stored.layout.rows[0]?.pins).toHaveLength(12);
    // An outsider (no grants) pinning the same ids sees only the member-independent tiles.
    await put(s.outsider, layout([pinned(pins)]));
    const o = await home(s.outsider);
    expect(((o.rows ?? [])[0]?.items ?? []).map((i) => i.type)).toEqual(["liked", "view"]);
  });

  it("never resolves another member's private Drive library or an ungranted one", async () => {
    const s = await setup();
    // The "other" library becomes the outsider's own private Drive library.
    const outsiderId = s.w.outsider.id;
    s.env.opened.sqlite
      .prepare("UPDATE libraries SET storage_type = 'gdrive', owner_user_id = ? WHERE id = ?")
      .run(outsiderId, s.w.other.id);
    s.env.svc.libraries.setGrant({
      libraryId: s.w.other.id,
      userId: outsiderId,
      role: "library_admin",
    });
    const pins: Pin[] = [
      { type: "book", id: s.secret.itemId },
      { type: "library", id: s.w.other.id },
    ];
    await put(s.cookie, layout([pinned(pins)]));
    expect(((await home(s.cookie)).rows ?? [])[0]?.items).toEqual([]);
    await put(s.outsider, layout([pinned(pins)]));
    expect(((await home(s.outsider)).rows ?? [])[0]?.items.map((i) => i.type)).toEqual([
      "book",
      "library",
    ]);
  });
});

describe("DELETE /api/items/:id/progress", () => {
  const body = (at: number, over: Record<string, unknown> = {}) => ({
    positionMs: 5000,
    durationMs: 120_000,
    isFinished: false,
    clientUpdatedAt: at,
    deviceId: "d",
    ...over,
  });

  it("clears progress, drops Continue, keeps bookmarks and feeds the change feed", async () => {
    const s = await setup();
    const api = s.env.api;
    const t = s.env.clock.t;
    await api.put(`/api/progress/books/${s.book.itemId}`, body(t - 2000), { cookie: s.cookie });
    await api.put(
      "/api/bookmarks/bm1",
      { itemId: s.book.itemId, positionMs: 100, note: "n", clientUpdatedAt: t - 1500 },
      { cookie: s.cookie },
    );
    expect((await home(s.cookie)).continueListening).toHaveLength(1);
    s.env.clock.t += 5000;
    const cutoff = s.env.clock.t - 1;
    const res = await api.delete(`/api/items/${s.book.itemId}/progress`, { cookie: s.cookie });
    expect(res.statusCode).toBe(204);
    const h = await home(s.cookie);
    expect(h.continueListening).toEqual([]);
    expect((h.rows ?? []).find((r) => r.kind === "continue")?.items).toEqual([]);
    // Bookmarks stay.
    expect(
      (await get(`/api/items/${s.book.itemId}/bookmarks`, s.cookie)).json().bookmarks,
    ).toHaveLength(1);
    // The reset row appears in the feed after the cutoff, newer than the old write, and wins LWW.
    const feed = (await get(`/api/progress?updatedSince=${cutoff}`, s.cookie)).json().progress;
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      targetId: s.book.itemId,
      positionMs: 0,
      isFinished: false,
      finishedAt: null,
    });
    expect(feed[0].clientUpdatedAt).toBeGreaterThan(t - 2000);
    expect(feed[0].serverUpdatedAt).toBeGreaterThan(cutoff);
    // A stale offline write from before the reset loses; a later one wins.
    const stale = await api.put(`/api/progress/books/${s.book.itemId}`, body(t - 1000), {
      cookie: s.cookie,
    });
    expect(stale.json().applied).toBe(false);
    const fresh = await api.put(
      `/api/progress/books/${s.book.itemId}`,
      body(s.env.clock.t + 1000),
      { cookie: s.cookie },
    );
    expect(fresh.json().applied).toBe(true);
  });

  it("clears a finished book, is idempotent and scoped", async () => {
    const s = await setup();
    const api = s.env.api;
    await api.put(
      `/api/progress/books/${s.book.itemId}`,
      body(s.env.clock.t - 100, { positionMs: 120_000, isFinished: true }),
      { cookie: s.cookie },
    );
    s.env.clock.t += 10;
    const url = `/api/items/${s.book.itemId}/progress`;
    expect((await api.delete(url, { cookie: s.cookie })).statusCode).toBe(204);
    expect((await api.delete(url, { cookie: s.cookie })).statusCode).toBe(204);
    const p = (await get("/api/progress", s.cookie)).json().progress[0];
    expect(p).toMatchObject({ isFinished: false, positionMs: 0, finishedAt: null });
    // Unstarted books do not need a row.
    expect(
      (await api.delete(`/api/items/${s.book2.itemId}/progress`, { cookie: s.cookie })).statusCode,
    ).toBe(204);
    // 404 for a book the caller cannot see, 401 without a session.
    expect(
      (await api.delete(`/api/items/${s.secret.itemId}/progress`, { cookie: s.cookie })).statusCode,
    ).toBe(404);
    expect((await api.delete(url)).statusCode).toBe(401);
  });
});
