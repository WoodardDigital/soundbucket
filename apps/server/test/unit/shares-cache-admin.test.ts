import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AdminSharesResponse,
  SHARE_CACHE_LINK_LIMIT,
  ShareCacheClearResponse,
  ShareCacheSummary,
} from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import type { BuildFn } from "../../src/shares/clip.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

const MB = 1024 * 1024;
const OLD = Date.now() / 1000 - 3600;
let env: MediaEnv | undefined;
let scratch = "";
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(config: { cacheMaxMb?: number; cacheIdleDays?: number } = {}) {
  scratch = mkdtempSync(join(tmpdir(), "sb-share-cache-"));
  const dir = join(scratch, "clips");
  const built: string[] = [];
  const build: BuildFn = async (_s, _a, _b, out) => {
    built.push(out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.alloc(300, 1));
    return { ok: true, bytes: 300 };
  };
  env = makeMediaEnv({ shares: { config: { dir, ...config }, build, waitMs: 500 } });
  const x = env;
  const admin = await x.addUser("admin", { admin: true });
  const lib = x.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  const ann = await x.addUser("ann");
  x.svc.libraries.setGrant({ libraryId: lib.id, userId: ann.id, role: "listener" });
  const album = seedAlbum(x, {
    libraryId: lib.id,
    title: "A",
    albumArtist: "B",
    tracks: [
      { title: "One", durationMs: 60_000 },
      { title: "Two", durationMs: 60_000 },
    ],
  });
  const target = x.shares.targets.resolve("track", album.trackIds[0] as string, [lib.id]);
  if (!target) throw new Error("target");
  const cookies = { admin: await x.cookieFor(admin), ann: await x.cookieFor(ann) };
  mkdirSync(dir, { recursive: true });
  /** A clip link and its cached file of `size` bytes, last used an hour ago unless `fresh`. */
  const clip = (size: number, fresh = false) => {
    const row = x.shares.create({ userId: ann.id, target, startMs: 0, endMs: 10_000 });
    const f = x.shares.clipFile(row);
    writeFileSync(f, Buffer.alloc(size));
    if (!fresh) utimesSync(f, OLD, OLD);
    return { row, file: f };
  };
  const get = (url: string, cookie = cookies.admin) => x.api.get(url, { cookie });
  const post = (url: string, body: object, cookie = cookies.admin) =>
    x.api.post(url, body, { cookie });
  const audits = (action: string) =>
    (
      x.opened.sqlite
        .prepare("SELECT details_json FROM audit_events WHERE action = ? ORDER BY id")
        .all(action) as { details_json: string }[]
    ).map((r) => JSON.parse(r.details_json) as Record<string, unknown>);
  return { x, dir, admin, ann, lib, album, target, cookies, clip, get, post, audits, built };
}

describe("GET /api/admin/shares/cache", () => {
  it("is for admins only", async () => {
    const w = await setup();
    expect((await w.get("/api/admin/shares/cache", w.cookies.ann)).statusCode).toBe(403);
    expect((await w.post("/api/admin/shares/cache/clear", {}, w.cookies.ann)).statusCode).toBe(403);
  });

  it("sums the real files per link, largest first, with the owner and whether the link is live", async () => {
    const w = await setup({ cacheMaxMb: 256, cacheIdleDays: 3 });
    const small = w.clip(1000);
    const big = w.clip(5000);
    // a playlist-style link: two song files under one id
    const song = w.x.shares.create({
      userId: w.ann.id,
      target: w.target,
      startMs: 0,
      endMs: 10_000,
    });
    for (const [i, n] of [3000, 3000].entries()) {
      const f = w.x.shares.trackClipFile(song, i);
      writeFileSync(f, Buffer.alloc(n));
      utimesSync(f, OLD - 100, OLD - 100);
    }
    // a revoked link with a straggler file, a file with no row, and a build in progress
    const gone = w.clip(700);
    await w.x.shares.revoke(gone.row);
    writeFileSync(gone.file, Buffer.alloc(700));
    const orphanId = "00000000-0000-4000-8000-000000000001";
    writeFileSync(join(w.dir, `${orphanId}.m4a`), Buffer.alloc(400));
    writeFileSync(join(w.dir, `${big.row.id}.m4a.123.tmp`), Buffer.alloc(9999));
    writeFileSync(join(w.dir, "notes.txt"), "x");

    const r = ShareCacheSummary.parse((await w.get("/api/admin/shares/cache")).json());
    expect(r).toMatchObject({
      totalBytes: 1000 + 5000 + 6000 + 700 + 400,
      fileCount: 6,
      budgetBytes: 256 * MB,
      idleDays: 3,
      linkCount: 5,
      truncated: false,
    });
    expect(r.links.map((l) => [l.shareId, l.bytes, l.fileCount])).toEqual([
      [song.id, 6000, 2],
      [big.row.id, 5000, 1],
      [small.row.id, 1000, 1],
      [gone.row.id, 700, 1],
      [orphanId, 400, 1],
    ]);
    expect(r.links[1]).toMatchObject({
      title: "One",
      kind: "track",
      userId: w.ann.id,
      username: "ann",
      active: true,
    });
    expect(r.links[1]?.lastUsedAt).toBeCloseTo(OLD * 1000, -3);
    // a revoked link is no longer active but still named
    expect(r.links[3]).toMatchObject({ username: "ann", active: false });
    expect(r.links[4]).toEqual({
      shareId: orphanId,
      bytes: 400,
      fileCount: 1,
      lastUsedAt: expect.any(Number),
      title: null,
      kind: null,
      userId: null,
      username: null,
      active: false,
    });
  });

  it("is empty with no folder, and says when the list was cut", async () => {
    const w = await setup();
    rmSync(w.dir, { recursive: true, force: true });
    expect(ShareCacheSummary.parse((await w.get("/api/admin/shares/cache")).json())).toMatchObject({
      totalBytes: 0,
      fileCount: 0,
      links: [],
      linkCount: 0,
      truncated: false,
    });
    mkdirSync(w.dir, { recursive: true });
    for (let i = 0; i < SHARE_CACHE_LINK_LIMIT + 2; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      writeFileSync(join(w.dir, `${id}.m4a`), Buffer.alloc(i + 1));
    }
    const r = ShareCacheSummary.parse((await w.get("/api/admin/shares/cache")).json());
    expect(r.links).toHaveLength(SHARE_CACHE_LINK_LIMIT);
    expect(r).toMatchObject({ linkCount: SHARE_CACHE_LINK_LIMIT + 2, truncated: true });
    expect(r.links[0]?.bytes).toBe(SHARE_CACHE_LINK_LIMIT + 2);
  });
});

describe("POST /api/admin/shares/cache/clear", () => {
  it("clears one link without touching the link or the others, and the clip is cut again on play", async () => {
    const w = await setup();
    const a = w.clip(1000);
    const b = w.clip(2000);
    const tmp = join(w.dir, `${a.row.id}.m4a.999.tmp`);
    writeFileSync(tmp, Buffer.alloc(50));
    const before = w.x.opened.sqlite.prepare("SELECT * FROM shares ORDER BY id").all();

    const res = await w.post("/api/admin/shares/cache/clear", { shareId: a.row.id });
    expect(res.statusCode).toBe(200);
    expect(ShareCacheClearResponse.parse(res.json())).toEqual({
      files: 1,
      bytes: 1000,
      skipped: 0,
    });
    expect(existsSync(a.file)).toBe(false);
    expect(existsSync(b.file)).toBe(true);
    expect(existsSync(tmp)).toBe(true);
    expect(w.x.opened.sqlite.prepare("SELECT * FROM shares ORDER BY id").all()).toEqual(before);

    // the link still works: a play cuts the audio again
    const token = a.row.token;
    expect((await w.x.api.get(`/s/${token}`)).statusCode).toBe(200);
    const audio = await w.x.api.get(`/s/${token}/audio`);
    expect(audio.statusCode).toBe(200);
    expect(w.built).toEqual([a.file]);
    expect(existsSync(a.file)).toBe(true);

    // clearing twice is harmless
    expect(
      ShareCacheClearResponse.parse(
        (await w.post("/api/admin/shares/cache/clear", { shareId: a.row.id })).json(),
      ),
    ).toMatchObject({ skipped: 1 }); // just rebuilt, inside the grace
  });

  it("clears every link, including song files and files of ended links, but not temporary files", async () => {
    const w = await setup();
    const a = w.clip(1000);
    const b = w.clip(2000);
    const f = w.x.shares.trackClipFile(a.row, 3);
    writeFileSync(f, Buffer.alloc(30));
    utimesSync(f, OLD, OLD);
    const orphan = join(w.dir, "00000000-0000-4000-8000-000000000002.m4a");
    writeFileSync(orphan, Buffer.alloc(40));
    utimesSync(orphan, OLD, OLD);
    const tmp = join(w.dir, `${b.row.id}.m4a.1.tmp`);
    writeFileSync(tmp, Buffer.alloc(60));
    utimesSync(tmp, OLD, OLD);
    const res = ShareCacheClearResponse.parse(
      (await w.post("/api/admin/shares/cache/clear", {})).json(),
    );
    expect(res).toEqual({ files: 4, bytes: 1000 + 2000 + 30 + 40, skipped: 0 });
    expect(existsSync(tmp)).toBe(true);
    expect(statSync(tmp).size).toBe(60);
    for (const p of [a.file, b.file, f, orphan]) expect(existsSync(p)).toBe(false);
    // the links themselves are all still there
    expect(w.x.shares.byId(a.row.id)?.revokedAt).toBeNull();
    expect(w.x.shares.byId(b.row.id)?.revokedAt).toBeNull();
    // and an empty body works the same as no shareId
    expect((await w.post("/api/admin/shares/cache/clear", {})).json()).toEqual({
      files: 0,
      bytes: 0,
      skipped: 0,
    });
  });

  it("leaves a file used in the last five minutes alone and says so", async () => {
    const w = await setup();
    const stale = w.clip(1000);
    const fresh = w.clip(2000, true);
    const res = ShareCacheClearResponse.parse(
      (await w.post("/api/admin/shares/cache/clear", {})).json(),
    );
    expect(res).toEqual({ files: 1, bytes: 1000, skipped: 1 });
    expect(existsSync(stale.file)).toBe(false);
    expect(existsSync(fresh.file)).toBe(true);
    // naming the fresh link: nothing deleted, one skipped, not an error
    expect(
      (await w.post("/api/admin/shares/cache/clear", { shareId: fresh.row.id })).json(),
    ).toEqual({ files: 0, bytes: 0, skipped: 1 });
  });

  it("answers 404 for an id with no link and no files, 200 for a link with nothing cached", async () => {
    const w = await setup();
    const none = w.clip(10);
    rmSync(none.file);
    expect((await w.post("/api/admin/shares/cache/clear", { shareId: "nope" })).statusCode).toBe(
      404,
    );
    const r = await w.post("/api/admin/shares/cache/clear", { shareId: none.row.id });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ files: 0, bytes: 0, skipped: 0 });
    expect((await w.post("/api/admin/shares/cache/clear", { shareId: 5 })).statusCode).toBe(400);
    expect(
      (await w.post("/api/admin/shares/cache/clear", { extra: 1, shareId: "" })).statusCode,
    ).toBe(400);
  });

  it("writes an audit row for each clear", async () => {
    const w = await setup();
    const a = w.clip(1000);
    w.clip(500);
    await w.post("/api/admin/shares/cache/clear", { shareId: a.row.id });
    await w.post("/api/admin/shares/cache/clear", {});
    expect(w.audits("share.cache_clear")).toEqual([
      { scope: "one", shareId: a.row.id, files: 1, bytes: 1000, skipped: 0 },
      { scope: "all", files: 1, bytes: 500, skipped: 0 },
    ]);
  });
});

describe("cacheBytes on GET /api/admin/shares", () => {
  it("is the size of each link's files, 0 for none, and all of a playlist link's songs", async () => {
    const w = await setup();
    const a = w.clip(1234);
    const b = w.clip(10);
    rmSync(b.file);
    const pl = w.x.shares.createPlaylist({
      userId: w.ann.id,
      playlistId: "p1",
      name: "Mix",
      tracks: [
        {
          trackId: w.album.trackIds[0] as string,
          libraryId: w.lib.id,
          title: "One",
          subtitle: null,
          durationMs: 60_000,
        },
      ],
    });
    writeFileSync(w.x.shares.trackClipFile(pl, 0), Buffer.alloc(77));
    writeFileSync(w.x.shares.trackClipFile(pl, 1), Buffer.alloc(23));
    const r = AdminSharesResponse.parse((await w.get("/api/admin/shares")).json());
    const sizes = Object.fromEntries(r.shares.map((s) => [s.id, s.cacheBytes]));
    expect(sizes).toEqual({ [a.row.id]: 1234, [b.row.id]: 0, [pl.id]: 100 });
  });
});
