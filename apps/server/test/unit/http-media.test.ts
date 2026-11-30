import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BookmarkPutResponse,
  BookmarkSyncResponse,
  HomeResponse,
  ItemDetail,
  ItemsResponse,
  LibrariesResponse,
  ProgressListResponse,
  ProgressPutResponse,
  StreamResponse,
  SyncResponse,
} from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

const DEVICE = "dev-a";
const progressBody = (over: Record<string, unknown> = {}) => ({
  positionMs: 1000,
  durationMs: 120_000,
  isFinished: false,
  clientUpdatedAt: 1_800_000_000_000 - 1000,
  deviceId: DEVICE,
  ...over,
});

async function setup() {
  env = makeMediaEnv();
  const w = await env.world();
  const adminCookie = await env.cookieFor(w.admin);
  const cookie = await env.cookieFor(w.listener);
  const outsider = await env.cookieFor(w.outsider);
  const a = env.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Austen/Emma/",
    title: "Emma",
    authors: ["Jane Austen"],
    narrators: ["Narr One"],
    files: [
      { key: "books/Austen/Emma/a.mp3", size: 10 },
      { key: "books/Austen/Emma/b.mp3", size: 20 },
    ],
    chapters: [{ startMs: 0, endMs: 120_000, title: "Ch 1" }],
    addedAt: 1000,
  });
  const b = env.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Pratchett/Disc/Mort/",
    title: "Mort",
    authors: ["Terry Pratchett"],
    series: { name: "Discworld", sequence: "4" },
    files: [{ key: "books/Pratchett/Disc/Mort/m.mp3", size: 5 }],
    addedAt: 2000,
  });
  const c = env.seed({
    libraryId: w.other.id,
    sourceKey: "other/Secret/",
    title: "Secret Book",
    authors: ["Hidden"],
    files: [{ key: "other/Secret/s.mp3", size: 5 }],
    addedAt: 3000,
  });
  return { w, adminCookie, cookie, outsider, a, b, c };
}

describe("setup status and libraries", () => {
  it("is public and reflects whether users exist", async () => {
    env = makeMediaEnv();
    const before = await env.api.get("/api/setup/status");
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({ setupRequired: true });
    await env.addUser("first");
    expect((await env.api.get("/api/setup/status")).json()).toEqual({ setupRequired: false });
  });

  it("adds itemCount for everyone and lastScan only for library admins", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const res = await e.api.get("/api/libraries", { cookie: s.cookie });
    const body = LibrariesResponse.parse(res.json());
    expect(body.libraries).toHaveLength(1);
    expect(body.libraries[0]).toMatchObject({ name: "Books", itemCount: 2 });
    expect(body.libraries[0]?.lastScan).toBeUndefined();
    e.svc.libraries.setGrant({
      libraryId: s.w.other.id,
      userId: s.w.listener.id,
      role: "library_admin",
    });
    await e.api.post(`/api/libraries/${s.w.other.id}/scan`, {}, { cookie: s.cookie });
    await e.scans.idle();
    const again = LibrariesResponse.parse(
      (await e.api.get("/api/libraries", { cookie: s.cookie })).json(),
    );
    const other = again.libraries.find((l) => l.id === s.w.other.id);
    expect(other?.lastScan?.status).toBe("ok");
    expect(again.libraries.find((l) => l.id === s.w.lib.id)?.lastScan).toBeUndefined();
  });
});

describe("browse, search and detail", () => {
  it("lists, sorts, filters and never leaks internals", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const list = ItemsResponse.parse((await e.api.get("/api/items", { cookie: s.cookie })).json());
    expect(list.total).toBe(2);
    expect(list.items.map((i) => i.title)).toEqual(["Mort", "Emma"]); // added desc
    const raw = (await e.api.get("/api/items", { cookie: s.cookie })).body;
    for (const word of ["books/", "bucket", "etag", "prefix", "sourceKey", "source_key"]) {
      expect(raw.toLowerCase()).not.toContain(word.toLowerCase());
    }
    const byTitle = ItemsResponse.parse(
      (await e.api.get("/api/items?sort=title&order=asc", { cookie: s.cookie })).json(),
    );
    expect(byTitle.items.map((i) => i.title)).toEqual(["Emma", "Mort"]);
    const byAuthor = ItemsResponse.parse(
      (await e.api.get("/api/items?sort=author", { cookie: s.cookie })).json(),
    );
    expect(byAuthor.items.map((i) => i.title)).toEqual(["Emma", "Mort"]);
    const page = ItemsResponse.parse(
      (await e.api.get("/api/items?limit=1&offset=1", { cookie: s.cookie })).json(),
    );
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(page.items[0]?.series).toEqual([]);
    const mort = list.items[0];
    expect(mort?.series[0]).toMatchObject({ name: "Discworld", sequence: "4" });
  });

  it("searches with prefix matching and rejects unsearchable text", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const hit = ItemsResponse.parse(
      (await e.api.get("/api/items?q=pratch", { cookie: s.cookie })).json(),
    );
    expect(hit.items.map((i) => i.title)).toEqual(["Mort"]);
    const hit2 = ItemsResponse.parse(
      (await e.api.get("/api/items?q=%22emm%22*", { cookie: s.cookie })).json(),
    );
    expect(hit2.items.map((i) => i.title)).toEqual(["Emma"]);
    expect((await e.api.get("/api/items?q=%22*%22", { cookie: s.cookie })).statusCode).toBe(400);
    // The other library's book is not searchable by this user.
    const none = ItemsResponse.parse(
      (await e.api.get("/api/items?q=secret", { cookie: s.cookie })).json(),
    );
    expect(none.total).toBe(0);
  });

  it("filters by status using the caller's own progress", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    await e.api.put(`/api/progress/books/${s.a.itemId}`, progressBody({ positionMs: 5000 }), {
      cookie: s.cookie,
    });
    await e.api.put(
      `/api/progress/books/${s.b.itemId}`,
      progressBody({ positionMs: 120_000, isFinished: true }),
      { cookie: s.cookie },
    );
    const titles = async (q: string, cookie = s.cookie) =>
      ItemsResponse.parse((await e.api.get(`/api/items?${q}`, { cookie })).json()).items.map(
        (i) => i.title,
      );
    expect(await titles("status=inprogress")).toEqual(["Emma"]);
    expect(await titles("status=finished")).toEqual(["Mort"]);
    expect(await titles("status=notstarted")).toEqual([]);
    // Another user's progress does not leak into this user's filters.
    e.svc.libraries.setGrant({ libraryId: s.w.lib.id, userId: s.w.outsider.id, role: "listener" });
    expect(await titles("status=notstarted", s.outsider)).toEqual(["Mort", "Emma"]);
    const byProgress = ItemsResponse.parse(
      (await e.api.get("/api/items?sort=progress", { cookie: s.cookie })).json(),
    );
    expect(byProgress.items[0]?.progress).not.toBeNull();
  });

  it("returns detail with files, chapters, bookmarks and canDownload", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    await e.api.put(
      "/api/bookmarks/bm-1",
      { itemId: s.a.itemId, positionMs: 4000, note: "hi", clientUpdatedAt: 1_800_000_000_000 - 10 },
      { cookie: s.cookie },
    );
    const d = ItemDetail.parse(
      (await e.api.get(`/api/items/${s.a.itemId}`, { cookie: s.cookie })).json(),
    );
    expect(d.files.map((f) => f.idx)).toEqual([0, 1]);
    expect(d.files[0]?.downloadPath).toBe(
      `/api/items/${s.a.itemId}/files/${d.files[0]?.id}/download`,
    );
    expect(d.files[1]?.offsetMs).toBe(60_000);
    expect(d.chapters).toHaveLength(1);
    expect(d.bookmarks.map((b) => b.id)).toEqual(["bm-1"]);
    expect(d.canDownload).toBe(true);
    e.svc.libraries.setGrant({
      libraryId: s.w.lib.id,
      userId: s.w.listener.id,
      role: "listener",
      canDownload: false,
    });
    const d2 = ItemDetail.parse(
      (await e.api.get(`/api/items/${s.a.itemId}`, { cookie: s.cookie })).json(),
    );
    expect(d2.canDownload).toBe(false);
  });

  it("hides items with a missing or failed file everywhere", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const gone = e.seed({
      libraryId: s.w.lib.id,
      sourceKey: "books/Gone/",
      title: "Gone",
      files: [{ key: "books/Gone/g.mp3", size: 1, missing: true }],
    });
    const bad = e.seed({
      libraryId: s.w.lib.id,
      sourceKey: "books/Bad/",
      title: "Bad",
      files: [
        { key: "books/Bad/b.mp3", size: 1 },
        { key: "books/Bad/c.mp3", size: 1, status: "failed" },
      ],
    });
    for (const x of [gone, bad]) {
      expect((await e.api.get(`/api/items/${x.itemId}`, { cookie: s.cookie })).statusCode).toBe(
        404,
      );
      expect(
        (await e.api.get(`/api/items/${x.itemId}/stream`, { cookie: s.cookie })).statusCode,
      ).toBe(404);
      expect(
        (await e.api.put(`/api/progress/books/${x.itemId}`, progressBody(), { cookie: s.cookie }))
          .statusCode,
      ).toBe(404);
    }
    const list = ItemsResponse.parse((await e.api.get("/api/items", { cookie: s.cookie })).json());
    expect(list.items.map((i) => i.title)).not.toContain("Gone");
    expect(list.items.map((i) => i.title)).not.toContain("Bad");
  });

  it("builds home: continue listening and recently added", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    await e.api.put(`/api/progress/books/${s.a.itemId}`, progressBody({ positionMs: 5000 }), {
      cookie: s.cookie,
    });
    const home = HomeResponse.parse((await e.api.get("/api/home", { cookie: s.cookie })).json());
    expect(home.continueListening.map((i) => i.title)).toEqual(["Emma"]);
    expect(home.recentlyAdded.map((i) => i.title)).toEqual(["Mort", "Emma"]);
  });
});

describe("authorization", () => {
  it("answers 404, never 403, for items in libraries the caller cannot see", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const secret = s.c.itemId;
    const fileId = s.c.fileIds[0];
    const calls = [
      e.api.get(`/api/items/${secret}`, { cookie: s.cookie }),
      e.api.get(`/api/items/${secret}/stream`, { cookie: s.cookie }),
      e.api.get(`/api/items/${secret}/files/${fileId}/download`, { cookie: s.cookie }),
      e.api.get(`/api/items/${secret}/cover`, { cookie: s.cookie }),
      e.api.get(`/api/items/${secret}/bookmarks`, { cookie: s.cookie }),
      e.api.put(`/api/progress/books/${secret}`, progressBody(), { cookie: s.cookie }),
      e.api.put(
        "/api/bookmarks/x",
        { itemId: secret, positionMs: 1, clientUpdatedAt: 1_800_000_000_000 },
        { cookie: s.cookie },
      ),
      e.api.get(`/api/items?library=${s.w.other.id}`, { cookie: s.cookie }),
      e.api.get(`/api/items/${s.a.itemId}`, { cookie: s.outsider }),
    ];
    for (const r of await Promise.all(calls)) expect(r.statusCode).toBe(404);
    // Progress listing is scoped too.
    e.svc.libraries.setGrant({
      libraryId: s.w.other.id,
      userId: s.w.listener.id,
      role: "listener",
    });
    await e.api.put(`/api/progress/books/${secret}`, progressBody(), { cookie: s.cookie });
    e.svc.libraries.removeGrant(s.w.other.id, s.w.listener.id);
    const prog = (await e.api.get("/api/progress", { cookie: s.cookie })).json();
    expect(prog.progress).toEqual([]);
  });

  it("scanning: listeners get 403, library admins scan only their own library", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    expect(
      (await e.api.post(`/api/libraries/${s.w.lib.id}/scan`, {}, { cookie: s.cookie })).statusCode,
    ).toBe(403);
    expect(
      (await e.api.get(`/api/libraries/${s.w.lib.id}/scans`, { cookie: s.cookie })).statusCode,
    ).toBe(403);
    expect(
      (await e.api.post(`/api/libraries/${s.w.lib.id}/scan`, {}, { cookie: s.outsider }))
        .statusCode,
    ).toBe(404);
    e.svc.libraries.setGrant({
      libraryId: s.w.lib.id,
      userId: s.w.listener.id,
      role: "library_admin",
    });
    const ok = await e.api.post(
      `/api/libraries/${s.w.lib.id}/scan`,
      { full: true },
      { cookie: s.cookie },
    );
    expect(ok.statusCode).toBe(202);
    expect(ok.json().run.full).toBe(true);
    expect(
      (await e.api.post(`/api/libraries/${s.w.other.id}/scan`, {}, { cookie: s.cookie }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await e.api.post(
          `/api/libraries/${s.w.other.id}/scan`,
          { force: true },
          { cookie: s.adminCookie },
        )
      ).statusCode,
    ).toBe(202);
    await e.scans.idle();
    expect(e.auditActions().filter((a) => a === "library.scan")).toHaveLength(2);
  });

  it("queues a manual scan when an admin creates a library", async () => {
    env = makeMediaEnv();
    const admin = await env.addUser("root", { admin: true });
    const cookie = await env.cookieFor(admin);
    const res = await env.api.post(
      "/api/admin/libraries",
      { name: "New", kind: "book", prefix: "new/" },
      { cookie },
    );
    expect(res.statusCode).toBe(201);
    await env.scans.idle();
    const runs = env.scans.list(res.json().library.id, 5);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: "manual", status: "ok" });
    // Music libraries are not scanned yet.
    const music = await env.api.post(
      "/api/admin/libraries",
      { name: "Tunes", kind: "music", prefix: "tunes/" },
      { cookie },
    );
    expect(env.scans.list(music.json().library.id, 5)).toEqual([]);
  });

  it("two scan requests give the same run while one is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    env = makeMediaEnv({
      scanner: {
        scan: async () => {
          await gate;
          return {
            ok: true as const,
            counts: {
              listed: 0,
              new: 0,
              changed: 0,
              unchanged: 0,
              missing: 0,
              purged: 0,
              probed: 0,
              probeFailed: 0,
              relinked: 0,
              items: 0,
            },
            warnings: [],
          };
        },
      },
    });
    const w = await env.world();
    const cookie = await env.cookieFor(w.admin);
    const first = await env.api.post(`/api/libraries/${w.lib.id}/scan`, {}, { cookie });
    const second = await env.api.post(`/api/libraries/${w.lib.id}/scan`, {}, { cookie });
    expect(first.json().alreadyRunning).toBe(false);
    expect(second.json().alreadyRunning).toBe(true);
    expect(second.json().run.id).toBe(first.json().run.id);
    const polled = await env.api.get(`/api/libraries/${w.lib.id}/scans/${first.json().run.id}`, {
      cookie,
    });
    expect(polled.json().status).toBe("running");
    release();
    await env.scans.idle();
    const done = await env.api.get(`/api/libraries/${w.lib.id}/scans?limit=5`, { cookie });
    expect(done.json().runs).toHaveLength(1);
    expect(done.json().runs[0].status).toBe("ok");
  });

  it("marks a run left running as interrupted on restart", async () => {
    env = makeMediaEnv();
    const w = await env.world();
    env.opened.sqlite
      .prepare(
        "INSERT INTO scan_runs (id, library_id, trigger, full, status, started_at) VALUES ('r1', ?, 'manual', 0, 'running', 1)",
      )
      .run(w.lib.id);
    expect(env.scans.recoverInterrupted()).toBe(1);
    expect(env.scans.get(w.lib.id, "r1")?.status).toBe("interrupted");
  });
});

describe("stream", () => {
  it("issues one presigned URL per file in order without touching the bucket", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    e.svc.libraries.setGrant({
      libraryId: s.w.lib.id,
      userId: s.w.listener.id,
      role: "listener",
      canDownload: false,
    });
    const res = await e.api.get(`/api/items/${s.a.itemId}/stream`, { cookie: s.cookie });
    expect(res.statusCode).toBe(200);
    const body = StreamResponse.parse(res.json());
    expect(body.files.map((f) => f.idx)).toEqual([0, 1]);
    expect(body.files[0]?.url).toContain("X-Amz-Signature=");
    expect(body.expiresAt).toBe(e.clock.t + 21600 * 1000);
    expect(e.store.gets).toEqual([]);
    expect(e.metrics.streamUrlsIssued).toBeDefined();
  });
});

describe("download proxy", () => {
  const payload = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

  async function withFile() {
    const s = await setup();
    const e = env as MediaEnv;
    const f = e.seed({
      libraryId: s.w.lib.id,
      sourceKey: "books/D/",
      title: "D",
      files: [{ key: "books/D/ü file (1).mp3", size: payload.length, etag: "abc123" }],
    });
    e.store.objects.set("books/D/ü file (1).mp3", payload);
    return { s, e, itemId: f.itemId, fileId: f.fileIds[0] as string };
  }

  it("passes the scanned etag as IfMatch, and a 412 is 409 stale_item with no body", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const url = `/api/items/${itemId}/files/${fileId}/download`;
    e.store.etags.set("books/D/ü file (1).mp3", "abc123");
    const ok = await e.api.get(url, { cookie: s.cookie });
    expect(ok.statusCode).toBe(200);
    expect(e.store.gets.at(-1)?.ifMatch).toBe("abc123");

    e.store.etags.set("books/D/ü file (1).mp3", "changed");
    const res = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=0-9" } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("stale_item");
    expect(res.rawPayload.length).toBeLessThan(300);
    expect(res.headers["content-range"]).toBeUndefined();
    // The slot was released: a later download is not refused as too many.
    e.store.etags.set("books/D/ü file (1).mp3", "abc123");
    expect((await e.api.get(url, { cookie: s.cookie })).statusCode).toBe(200);
  });

  it("sends the whole object with the right headers", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const res = await e.api.get(`/api/items/${itemId}/files/${fileId}/download`, {
      cookie: s.cookie,
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(payload)).toBe(true);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers.etag).toBe('"abc123"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(res.headers["content-disposition"]).toBe(
      "attachment; filename*=UTF-8''%C3%BC%20file%20%281%29.mp3",
    );
  });

  it("serves single ranges as 206 and refuses unsatisfiable ones with 416", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const url = `/api/items/${itemId}/files/${fileId}/download`;
    const r1 = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=10-19" } });
    expect(r1.statusCode).toBe(206);
    expect(r1.headers["content-range"]).toBe("bytes 10-19/1000");
    expect(r1.rawPayload.equals(payload.subarray(10, 20))).toBe(true);
    const r2 = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=990-" } });
    expect(r2.rawPayload.equals(payload.subarray(990))).toBe(true);
    const r3 = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=-5" } });
    expect(r3.rawPayload.equals(payload.subarray(995))).toBe(true);
    const r4 = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=5000-" } });
    expect(r4.statusCode).toBe(416);
    expect(r4.headers["content-range"]).toBe("bytes */1000");
    const r5 = await e.api.get(url, { cookie: s.cookie, headers: { range: "bytes=0-1,5-6" } });
    expect(r5.statusCode).toBe(200);
    const r6 = await e.api.get(url, { cookie: s.cookie, headers: { range: "garbage" } });
    expect(r6.statusCode).toBe(200);
  });

  it("honours If-Range", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const url = `/api/items/${itemId}/files/${fileId}/download`;
    const match = await e.api.get(url, {
      cookie: s.cookie,
      headers: { range: "bytes=0-9", "if-range": '"abc123"' },
    });
    expect(match.statusCode).toBe(206);
    const miss = await e.api.get(url, {
      cookie: s.cookie,
      headers: { range: "bytes=0-9", "if-range": '"other"' },
    });
    expect(miss.statusCode).toBe(200);
    expect(miss.rawPayload.length).toBe(1000);
  });

  it("needs can_download, but streaming does not", async () => {
    const { s, e, itemId, fileId } = await withFile();
    e.svc.libraries.setGrant({
      libraryId: s.w.lib.id,
      userId: s.w.listener.id,
      role: "listener",
      canDownload: false,
    });
    const res = await e.api.get(`/api/items/${itemId}/files/${fileId}/download`, {
      cookie: s.cookie,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("download_forbidden");
    expect((await e.api.get(`/api/items/${itemId}/stream`, { cookie: s.cookie })).statusCode).toBe(
      200,
    );
  });

  it("caps concurrent downloads per user, with a separate budget for ?bg=1", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const url = `/api/items/${itemId}/files/${fileId}/download`;
    e.store.hold = { first: 100 };
    const held = [e.api.get(url, { cookie: s.cookie }), e.api.get(url, { cookie: s.cookie })];
    await vi_waitFor(() => e.store.gets.length === 2);
    const third = await e.api.get(url, { cookie: s.cookie });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe("too_many_downloads");
    expect(third.headers["retry-after"]).toBe("5");
    const bg = e.api.get(`${url}?bg=1`, { cookie: s.cookie });
    await vi_waitFor(() => e.store.gets.length === 3);
    e.store.release();
    const all = await Promise.all([...held, bg]);
    expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    // Counters were released: another download works again.
    e.store.hold = null;
    expect((await e.api.get(url, { cookie: s.cookie })).statusCode).toBe(200);
  });

  it("cancels the object read when the client goes away", async () => {
    const { s, e, itemId, fileId } = await withFile();
    e.store.hold = { first: 100 };
    await e.app.listen({ port: 0, host: "127.0.0.1" });
    const addr = e.app.server.address() as { port: number };
    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: `/api/items/${itemId}/files/${fileId}/download`,
          headers: { cookie: s.cookie },
        },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => undefined);
      req.on("error", reject);
      req.end();
    });
    await vi_waitFor(() => e.store.destroyed > 0);
    expect(e.store.destroyed).toBeGreaterThan(0);
  });

  it("authenticates from the session cookie alone (as Background Fetch does)", async () => {
    const { s, e, itemId, fileId } = await withFile();
    const res = await e.app.inject({
      method: "GET",
      url: `/api/items/${itemId}/files/${fileId}/download?bg=1`,
      headers: { cookie: s.cookie },
    });
    expect(res.statusCode).toBe(200);
    const none = await e.app.inject({
      method: "GET",
      url: `/api/items/${itemId}/files/${fileId}/download?bg=1`,
    });
    expect(none.statusCode).toBe(401);
  });
});

async function vi_waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("progress, bookmarks and sync", () => {
  it("last write wins across two devices and a stale write returns the winner", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const t = 1_800_000_000_000;
    const url = `/api/progress/books/${s.a.itemId}`;
    const r1 = await e.api.put(
      url,
      progressBody({ positionMs: 1000, clientUpdatedAt: t - 3000, deviceId: "A" }),
      { cookie: s.cookie },
    );
    expect(ProgressPutResponse.parse(r1.json()).applied).toBe(true);
    const r2 = await e.api.put(
      url,
      progressBody({ positionMs: 9000, clientUpdatedAt: t - 1000, deviceId: "B" }),
      { cookie: s.cookie },
    );
    expect(r2.json().applied).toBe(true);
    const stale = await e.api.put(
      url,
      progressBody({
        positionMs: 2000,
        clientUpdatedAt: t - 2000,
        deviceId: "A",
        listenedMs: 60_000,
      }),
      { cookie: s.cookie },
    );
    expect(stale.statusCode).toBe(200);
    expect(stale.json().applied).toBe(false);
    expect(stale.json().progress.positionMs).toBe(9000);
    const equal = await e.api.put(
      url,
      progressBody({ positionMs: 3000, clientUpdatedAt: t - 1000 }),
      { cookie: s.cookie },
    );
    expect(equal.json().applied).toBe(false);
    // play_history is appended even though the write lost.
    const hist = e.opened.sqlite.prepare("SELECT listened_ms FROM play_history").all() as {
      listened_ms: number;
    }[];
    expect(hist).toEqual([{ listened_ms: 60_000 }]);
    expect(e.metrics.progressWrites).toBeDefined();
  });

  it("validates timestamps and duration", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const url = `/api/progress/books/${s.a.itemId}`;
    expect(
      (await e.api.put(url, progressBody({ clientUpdatedAt: 1000 }), { cookie: s.cookie }))
        .statusCode,
    ).toBe(400);
    expect(
      (await e.api.put(url, progressBody({ durationMs: 0 }), { cookie: s.cookie })).statusCode,
    ).toBe(400);
    const future = await e.api.put(
      url,
      progressBody({ clientUpdatedAt: 1_800_000_000_000 + 3_600_000 }),
      { cookie: s.cookie },
    );
    expect(future.json().progress.clientUpdatedAt).toBe(1_800_000_000_000);
  });

  it("lists progress, optionally since a server time", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    await e.api.put(`/api/progress/books/${s.a.itemId}`, progressBody(), { cookie: s.cookie });
    e.clock.t += 10_000;
    await e.api.put(`/api/progress/books/${s.b.itemId}`, progressBody(), { cookie: s.cookie });
    const all = (await e.api.get("/api/progress", { cookie: s.cookie })).json().progress;
    expect(all).toHaveLength(2);
    const since = (
      await e.api.get(`/api/progress?updatedSince=${1_800_000_000_000 + 5000}`, {
        cookie: s.cookie,
      })
    ).json().progress;
    expect(since.map((p: { targetId: string }) => p.targetId)).toEqual([s.b.itemId]);
  });

  it("bookmarks: upsert, LWW, tombstone and isolation between users", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    e.svc.libraries.setGrant({ libraryId: s.w.lib.id, userId: s.w.outsider.id, role: "listener" });
    const t = 1_800_000_000_000;
    const put = (cookie: string, body: Record<string, unknown>) =>
      e.api.put("/api/bookmarks/same-id", body, { cookie });
    const mine = await put(s.cookie, {
      itemId: s.a.itemId,
      positionMs: 500,
      note: "mine",
      clientUpdatedAt: t - 100,
    });
    expect(BookmarkPutResponse.parse(mine.json()).applied).toBe(true);
    // Another user using the same client id neither sees nor overwrites it.
    const theirs = await put(s.outsider, {
      itemId: s.a.itemId,
      positionMs: 700,
      note: "theirs",
      clientUpdatedAt: t - 50,
    });
    expect(theirs.json().bookmark.note).toBe("theirs");
    const list = (id: string, cookie: string) =>
      e.api.get(`/api/items/${id}/bookmarks`, { cookie });
    expect((await list(s.a.itemId, s.cookie)).json().bookmarks[0].note).toBe("mine");
    const stale = await put(s.cookie, {
      itemId: s.a.itemId,
      positionMs: 600,
      note: "old",
      clientUpdatedAt: t - 200,
    });
    expect(stale.json().applied).toBe(false);
    expect(stale.json().bookmark.note).toBe("mine");
    const long = await put(s.cookie, {
      itemId: s.a.itemId,
      positionMs: 600,
      note: "x".repeat(501),
      clientUpdatedAt: t - 10,
    });
    expect(long.statusCode).toBe(400);
    const del = await e.api.delete(`/api/bookmarks/same-id?clientUpdatedAt=${t - 20}`, {
      cookie: s.cookie,
    });
    expect(del.statusCode).toBe(204);
    expect((await list(s.a.itemId, s.cookie)).json().bookmarks).toEqual([]);
    expect((await list(s.a.itemId, s.outsider)).json().bookmarks).toHaveLength(1);
    expect(
      (await e.api.delete(`/api/bookmarks/nope?clientUpdatedAt=${t}`, { cookie: s.cookie }))
        .statusCode,
    ).toBe(204);
  });

  it("progress rows carry serverUpdatedAt (server time) on PUT, list and sync", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const t = 1_800_000_000_000;
    const put = await e.api.put(
      `/api/progress/books/${s.a.itemId}`,
      progressBody({ clientUpdatedAt: t - 5000 }),
      { cookie: s.cookie },
    );
    const server = e.clock.t;
    expect(ProgressPutResponse.parse(put.json()).progress.serverUpdatedAt).toBe(server);
    const list = ProgressListResponse.parse(
      (await e.api.get("/api/progress", { cookie: s.cookie })).json(),
    );
    expect(list.progress[0]?.serverUpdatedAt).toBe(server);
    e.clock.t += 1000;
    const sync = await e.api.post(
      "/api/sync",
      { progress: [{ itemId: s.b.itemId, ...progressBody() }] },
      { cookie: s.cookie },
    );
    expect(SyncResponse.parse(sync.json()).progress[0]?.progress?.serverUpdatedAt).toBe(e.clock.t);
  });

  it("GET /api/bookmarks: live without a cursor, tombstones with one, visibility and isolation", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    e.svc.libraries.setGrant({ libraryId: s.w.lib.id, userId: s.w.outsider.id, role: "listener" });
    const t = 1_800_000_000_000;
    const body = (itemId: string, note: string, at: number) => ({
      itemId,
      positionMs: 500,
      note,
      clientUpdatedAt: at,
    });
    const get = async (qs: string, cookie = s.cookie) =>
      BookmarkSyncResponse.parse((await e.api.get(`/api/bookmarks${qs}`, { cookie })).json())
        .bookmarks;
    await e.api.put("/api/bookmarks/b1", body(s.a.itemId, "one", t - 300), { cookie: s.cookie });
    const t1 = e.clock.t;
    e.clock.t += 10_000;
    await e.api.put("/api/bookmarks/b2", body(s.b.itemId, "two", t - 200), { cookie: s.cookie });
    await e.api.put("/api/bookmarks/b1", body(s.a.itemId, "theirs", t - 100), {
      cookie: s.outsider,
    });
    const all = await get("");
    expect(all.map((b) => b.id)).toEqual(["b1", "b2"]);
    expect(all[0]).toMatchObject({ note: "one", deletedAt: null, serverUpdatedAt: t1 });
    // Cursor: only rows written to the server after it.
    expect((await get(`?updatedSince=${t1}`)).map((b) => b.id)).toEqual(["b2"]);
    // Tombstone shows up with a cursor and not without one.
    e.clock.t += 10_000;
    const tomb = e.clock.t;
    expect(
      (await e.api.delete(`/api/bookmarks/b1?clientUpdatedAt=${t - 50}`, { cookie: s.cookie }))
        .statusCode,
    ).toBe(204);
    expect((await get("")).map((b) => b.id)).toEqual(["b2"]);
    const pulled = await get(`?updatedSince=${t1 + 10_000}`);
    expect(pulled.map((b) => b.id)).toEqual(["b1"]);
    expect(pulled[0]).toMatchObject({ deletedAt: t - 50, serverUpdatedAt: tomb });
    // A stale delete changes nothing, so it does not move the cursor.
    e.clock.t += 1000;
    await e.api.delete(`/api/bookmarks/b1?clientUpdatedAt=${t - 400}`, { cookie: s.cookie });
    expect(await get(`?updatedSince=${tomb}`)).toEqual([]);
    // Another user's bookmark with the same id is theirs alone.
    const theirs = await get("", s.outsider);
    expect(theirs.map((b) => b.note)).toEqual(["theirs"]);
    // Sync writes move the cursor too.
    e.clock.t += 1000;
    await e.api.post(
      "/api/sync",
      { bookmarks: [{ op: "upsert", id: "b3", ...body(s.a.itemId, "three", t - 10) }] },
      { cookie: s.cookie },
    );
    expect((await get(`?updatedSince=${tomb + 1000}`)).map((b) => b.id)).toEqual(["b3"]);
    // Bookmarks on items the caller cannot see are hidden, tombstones included.
    e.progress.writeBookmark(s.w.listener.id, "hidden", body(s.c.itemId, "x", t), 1000);
    e.progress.deleteBookmark(s.w.listener.id, "hidden", t + 1);
    expect((await get("")).map((b) => b.id)).toEqual(["b2", "b3"]);
    expect((await get("?updatedSince=0")).map((b) => b.id)).not.toContain("hidden");
    expect(
      (await e.api.get("/api/bookmarks?updatedSince=abc", { cookie: s.cookie })).statusCode,
    ).toBe(400);
    expect((await e.api.get("/api/bookmarks")).statusCode).toBe(401);
  });

  it("sync is per-entry, idempotent and replay-safe", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const t = 1_800_000_000_000;
    const body = {
      progress: [
        {
          itemId: s.a.itemId,
          ...progressBody({ positionMs: 4000, clientUpdatedAt: t - 100, listenedMs: 5000 }),
        },
        { itemId: s.c.itemId, ...progressBody() },
        { itemId: s.b.itemId, ...progressBody({ clientUpdatedAt: 5 }) },
        { itemId: s.b.itemId, ...progressBody({ durationMs: 0 }) },
      ],
      bookmarks: [
        {
          op: "upsert",
          id: "b1",
          itemId: s.a.itemId,
          positionMs: 100,
          note: "n",
          clientUpdatedAt: t - 100,
        },
        {
          op: "upsert",
          id: "b2",
          itemId: s.c.itemId,
          positionMs: 100,
          note: "n",
          clientUpdatedAt: t - 100,
        },
        { op: "delete", id: "b1", clientUpdatedAt: t - 50 },
        { op: "delete", id: "unknown", clientUpdatedAt: t - 50 },
      ],
    };
    const first = await e.api.post("/api/sync", body, { cookie: s.cookie });
    expect(first.statusCode).toBe(200);
    const parsed = SyncResponse.parse(first.json());
    expect(parsed.progress.map((p) => p.error?.code ?? "ok")).toEqual([
      "ok",
      "not_found",
      "timestamp_too_old",
      "invalid_duration",
    ]);
    expect(parsed.progress[0]?.applied).toBe(true);
    expect(parsed.bookmarks.map((b) => b.error?.code ?? (b.applied ? "applied" : "noop"))).toEqual([
      "applied",
      "not_found",
      "applied",
      "noop",
    ]);
    // Replaying the same body is safe: nothing applies twice.
    const second = SyncResponse.parse(
      (await e.api.post("/api/sync", body, { cookie: s.cookie })).json(),
    );
    expect(second.progress[0]?.applied).toBe(false);
    expect(second.progress[0]?.progress?.positionMs).toBe(4000);
    expect(second.bookmarks[0]?.applied).toBe(false);
    expect(
      (await e.api.get(`/api/items/${s.a.itemId}/bookmarks`, { cookie: s.cookie })).json()
        .bookmarks,
    ).toEqual([]);
    const tooMany = {
      progress: Array.from({ length: 201 }, () => ({ itemId: s.a.itemId, ...progressBody() })),
    };
    expect((await e.api.post("/api/sync", tooMany, { cookie: s.cookie })).statusCode).toBe(400);
  });

  it("limits writes to 120 a minute per session", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const url = `/api/progress/books/${s.a.itemId}`;
    let last = 0;
    for (let i = 0; i < 121; i++) {
      last = (
        await e.api.put(url, progressBody({ clientUpdatedAt: 1_800_000_000_000 - 1000 + i }), {
          cookie: s.cookie,
        })
      ).statusCode;
    }
    expect(last).toBe(429);
  });
});

describe("cover route and caching", () => {
  it("serves covers immutably with ETag and 304, and every other /api route is no-store", async () => {
    const s = await setup();
    const e = env as MediaEnv;
    const hash = "ab".repeat(32);
    mkdirSync(join(e.artDir, hash.slice(0, 2)), { recursive: true });
    writeFileSync(
      join(e.artDir, hash.slice(0, 2), `${hash}-thumb.jpg`),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    e.opened.sqlite
      .prepare(
        "INSERT INTO art (id, hash, source, width, height, created_at) VALUES ('art1', ?, 'folder', 1, 1, 1)",
      )
      .run(hash);
    e.opened.sqlite.prepare("UPDATE items SET cover_art_id = 'art1' WHERE id = ?").run(s.a.itemId);

    const cover = await e.api.get(`/api/items/${s.a.itemId}/cover?size=thumb&v=${hash}`, {
      cookie: s.cookie,
    });
    expect(cover.statusCode).toBe(200);
    expect(cover.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(cover.headers["content-type"]).toBe("image/jpeg");
    const etag = cover.headers.etag as string;
    expect(etag).toContain(hash);
    const again = await e.api.get(`/api/items/${s.a.itemId}/cover?size=thumb`, {
      cookie: s.cookie,
      headers: { "if-none-match": etag },
    });
    expect(again.statusCode).toBe(304);
    // No cover, or the file is gone: 404, and a 404 is still no-store.
    const none = await e.api.get(`/api/items/${s.b.itemId}/cover`, { cookie: s.cookie });
    expect(none.statusCode).toBe(404);
    expect(none.headers["cache-control"]).toBe("no-store");
    const full = await e.api.get(`/api/items/${s.a.itemId}/cover?size=full`, { cookie: s.cookie });
    expect(full.statusCode).toBe(404);
    // Detail exposes the hash.
    expect(
      ItemDetail.parse((await e.api.get(`/api/items/${s.a.itemId}`, { cookie: s.cookie })).json())
        .coverHash,
    ).toBe(hash);

    for (const r of e.app.routeTable) {
      if (!r.url.startsWith("/api/") || r.url === "/api/items/:id/cover") continue;
      if (r.method === "POST" && r.url === "/api/auth/logout") continue;
      const url = r.url.replace(/:[A-Za-z]+/g, "x");
      const method = r.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      const res = await e.api[method.toLowerCase() as "get"](url, {
        cookie: s.adminCookie,
      } as never).catch(() => null);
      if (!res) continue;
      expect(res.headers["cache-control"], `${r.method} ${r.url}`).toBe("no-store");
    }
  });
});

describe("serving the PWA", () => {
  function webDir() {
    const dir = mkdtempSync(join(tmpdir(), "sb-web-"));
    mkdirSync(join(dir, "_app", "immutable"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>SB</title>");
    writeFileSync(join(dir, "service-worker.js"), "//sw");
    writeFileSync(join(dir, "manifest.webmanifest"), "{}");
    writeFileSync(join(dir, "version.json"), "{}");
    writeFileSync(join(dir, "_app", "immutable", "app.abc.js"), "//js");
    writeFileSync(join(dir, "logo.png"), "png");
    return dir;
  }

  it("serves the shell with cache rules, a SPA fallback and the CSP", async () => {
    env = makeMediaEnv({ web: { webDir: webDir(), mediaOrigin: "https://s3.example.test" } });
    const e = env;
    const idx = await e.app.inject({ method: "GET", url: "/index.html" });
    expect(idx.statusCode).toBe(200);
    expect(idx.headers["cache-control"]).toBe("no-cache");
    expect(idx.headers["x-content-type-options"]).toBe("nosniff");
    expect(idx.headers["content-security-policy"]).toContain("media-src 'self' blob: https:");
    expect(idx.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(idx.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(idx.headers["x-frame-options"]).toBe("DENY");
    const consent = await e.app.inject({ method: "GET", url: "/connect/authorize?request=r1" });
    expect(consent.headers["x-frame-options"]).toBe("DENY");
    expect(consent.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    for (const f of ["service-worker.js", "manifest.webmanifest", "version.json"]) {
      expect((await e.app.inject({ method: "GET", url: `/${f}` })).headers["cache-control"]).toBe(
        "no-cache",
      );
    }
    const asset = await e.app.inject({ method: "GET", url: "/_app/immutable/app.abc.js" });
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await e.app.inject({ method: "GET", url: "/logo.png" })).headers["cache-control"]).toBe(
      "public, max-age=3600",
    );

    for (const path of ["/", "/books/abc", "/library/downloads?x=1"]) {
      const r = await e.app.inject({ method: "GET", url: path });
      expect(r.statusCode, path).toBe(200);
      expect(r.body).toContain("<title>SB</title>");
      expect(r.headers["cache-control"]).toBe("no-cache");
    }
    const head = await e.app.inject({ method: "HEAD", url: "/books/abc" });
    expect(head.statusCode).toBe(200);
    const api404 = await e.app.inject({ method: "GET", url: "/api/unknown" });
    expect(api404.statusCode).toBe(404);
    expect(api404.json().error.code).toBe("not_found");
    expect(api404.headers["cache-control"]).toBe("no-store");
    expect((await e.app.inject({ method: "GET", url: "/missing.js" })).statusCode).toBe(404);
    expect((await e.app.inject({ method: "POST", url: "/books/abc" })).statusCode).toBe(404);
    expect((await e.app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({
      status: "ok",
    });
  });

  it("dev no-cache: no-store everywhere, new files served without a restart", async () => {
    const dir = webDir();
    env = makeMediaEnv({ web: { webDir: dir, devNoCache: true } });
    const e = env;
    for (const url of [
      "/",
      "/library/",
      "/index.html",
      "/service-worker.js",
      "/_app/immutable/app.abc.js",
      "/logo.png",
      "/books/abc",
    ]) {
      const r = await e.app.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers["cache-control"], url).toBe("no-store");
    }
    expect((await e.app.inject({ method: "GET", url: "/_app/immutable/new.js" })).statusCode).toBe(
      404,
    );
    writeFileSync(join(dir, "_app", "immutable", "new.js"), "//new");
    const added = await e.app.inject({ method: "GET", url: "/_app/immutable/new.js" });
    expect(added.statusCode).toBe(200);
    expect(added.body).toBe("//new");
    expect(added.headers["cache-control"]).toBe("no-store");
  });

  it("GET /api/web-config is public, no-store and reflects the setting", async () => {
    env = makeMediaEnv({ web: { webDir: webDir() } });
    const off = await env.app.inject({ method: "GET", url: "/api/web-config" });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ devNoCache: false });
    expect(off.headers["cache-control"]).toBe("no-store");
    await env.cleanup();
    env = makeMediaEnv({ web: { webDir: webDir(), devNoCache: true } });
    expect((await env.app.inject({ method: "GET", url: "/api/web-config" })).json()).toEqual({
      devNoCache: true,
    });
  });

  it("builds the CSP from an http media origin", async () => {
    env = makeMediaEnv({ web: { webDir: webDir(), mediaOrigin: "http://127.0.0.1:9000" } });
    const r = await env.app.inject({ method: "GET", url: "/index.html" });
    // Phase 4: direct podcast playback needs https: whatever the bucket origin is.
    expect(r.headers["content-security-policy"]).toContain(
      "media-src 'self' blob: https: http://127.0.0.1:9000",
    );
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("runs API-only when the web dir is missing", async () => {
    env = makeMediaEnv({ web: { webDir: join(tmpdir(), "definitely-missing-web-dir") } });
    const r = await env.app.inject({ method: "GET", url: "/books/abc" });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("not_found");
    expect((await env.app.inject({ method: "GET", url: "/api/version" })).statusCode).toBe(200);
  });
});
