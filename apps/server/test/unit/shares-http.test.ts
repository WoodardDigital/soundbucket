import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AdminSharesResponse, type ShareFailure, ShareOut, SharesResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuildFn, ClipSource } from "../../src/shares/clip.js";
import { PLAYLIST_SCRIPT } from "../../src/shares/page.js";
import { TOKEN_PATTERN } from "../../src/shares/service.js";
import { PUBLIC_URL } from "../helpers/http-env.js";
import { type MediaEnv, type MediaEnvOptions, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

let env: MediaEnv | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const CLIP = Buffer.alloc(20_000, 7);
const COVER = "ab".repeat(32);

interface Built {
  source: ClipSource;
  startMs: number;
  endMs: number;
  out: string;
}

/** A stand-in for ffmpeg: records what it was asked to cut and writes a fake clip. */
function fakeBuilder() {
  const built: Built[] = [];
  const state: { hold: Promise<void> | null; fail: ShareFailure | null } = {
    hold: null,
    fail: null,
  };
  const build: BuildFn = async (source, startMs, endMs, out) => {
    built.push({ source, startMs, endMs, out });
    if (state.hold) await state.hold;
    if (state.fail) return { ok: false, failure: state.fail };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, CLIP);
    return { ok: true, bytes: CLIP.length };
  };
  return { build, built, state };
}

async function setup(opts: MediaEnvOptions = {}) {
  const fb = fakeBuilder();
  env = makeMediaEnv({
    ...opts,
    shares: { build: fb.build, waitMs: 80, ...opts.shares },
  });
  const x = env;
  dirs.push(x.shares.config.dir);
  const admin = await x.addUser("admin", { admin: true });
  const m1 = x.svc.libraries.create({ name: "Zebra Library", kind: "music", prefix: "music/" });
  const m2 = x.svc.libraries.create({ name: "Other Music", kind: "music", prefix: "tunes/" });
  const b1 = x.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
  const s1 = x.svc.libraries.create({ name: "Sermons", kind: "sermon", prefix: "sermons/" });
  const sharer = await x.addUser("sharer-zed");
  const friend = await x.addUser("friend");
  const outsider = await x.addUser("outsider");
  for (const lib of [m1, b1, s1]) {
    x.svc.libraries.setGrant({ libraryId: lib.id, userId: sharer.id, role: "listener" });
  }
  x.svc.libraries.setGrant({ libraryId: m1.id, userId: friend.id, role: "listener" });

  const album = seedAlbum(x, {
    libraryId: m1.id,
    title: "Abbey Road",
    albumArtist: "The Beatles",
    coverHash: COVER,
    tracks: [
      { title: "Come Together", durationMs: 180_000, artists: ["The Beatles", "Guest"] },
      { title: `<script>alert(1)</script> "q" </title> & 'x'`, durationMs: 180_000 },
    ],
  });
  const hidden = seedAlbum(x, {
    libraryId: m2.id,
    title: "Hidden",
    albumArtist: "Nobody",
    tracks: [{ title: "Secret", durationMs: 180_000 }],
  });
  const book = x.seed({
    libraryId: b1.id,
    sourceKey: "books/moby/",
    title: "Moby Dick",
    authors: ["Melville"],
    files: [
      { key: "books/moby/1.mp3", size: 1000, durationMs: 600_000 },
      { key: "books/moby/2.mp3", size: 1000, durationMs: 600_000 },
    ],
  });
  const sermon = x.seed({
    libraryId: s1.id,
    sourceKey: "sermons/one/",
    title: "On Grace",
    authors: ["Pastor Pat"],
    files: [{ key: "sermons/one/a.mp3", size: 1000, durationMs: 1_800_000 }],
  });
  const cookies = {
    admin: await x.cookieFor(admin),
    sharer: await x.cookieFor(sharer),
    friend: await x.cookieFor(friend),
    outsider: await x.cookieFor(outsider),
  };
  const create = (cookie: string, body: object) => x.api.post("/api/shares", body, { cookie });
  const share = async (body: object, cookie = cookies.sharer) => {
    const r = await create(cookie, body);
    expect(r.statusCode, r.body).toBe(201);
    return ShareOut.parse(r.json());
  };
  const track = (i: number, startMs = 10_000, endMs = 40_000) => ({
    kind: "track",
    id: album.trackIds[i],
    startMs,
    endMs,
  });
  return {
    x,
    fb,
    admin,
    sharer,
    friend,
    outsider,
    m1,
    m2,
    b1,
    s1,
    album,
    hidden,
    book,
    sermon,
    cookies,
    create,
    share,
    track,
  };
}

describe("creating a share", () => {
  it("makes a link for a song, an audiobook and a sermon", async () => {
    const w = await setup();
    const song = await w.share(w.track(0));
    expect(song).toMatchObject({
      kind: "track",
      targetId: w.album.trackIds[0],
      title: "Come Together",
      subtitle: "The Beatles, Guest",
      startMs: 10_000,
      endMs: 40_000,
      state: "ready",
      failure: null,
      playCount: 0,
      lastPlayedAt: null,
    });
    expect(song.path).toMatch(/^\/s\/[A-Za-z0-9_-]{22}$/);
    expect(song.url).toBe(`${PUBLIC_URL}${song.path}`);
    expect(TOKEN_PATTERN.test(song.path.slice(3))).toBe(true);
    expect(song.expiresAt - song.createdAt).toBe(30 * 86_400_000);

    const book = await w.share({ kind: "book", id: w.book.itemId, startMs: 5000, endMs: 65_000 });
    expect(book).toMatchObject({ kind: "book", title: "Moby Dick", subtitle: "Melville" });
    const sermon = await w.share({
      kind: "sermon",
      id: w.sermon.itemId,
      startMs: 120_000,
      endMs: 300_000,
    });
    expect(sermon).toMatchObject({ kind: "sermon", title: "On Grace", subtitle: "Pastor Pat" });

    // each clip was cut from the right object, with file-relative times
    expect(w.fb.built.map((b) => [b.startMs, b.endMs])).toEqual([
      [10_000, 40_000],
      [5000, 65_000],
      [120_000, 300_000],
    ]);
    expect(w.fb.built.map((b) => (b.source.kind === "store" ? b.source.key : null))).toEqual([
      w.album.keys[0],
      "books/moby/1.mp3",
      "sermons/one/a.mp3",
    ]);
    expect(w.x.auditActions().filter((a) => a === "share.create")).toHaveLength(3);
    const metrics = await w.x.metrics.registry.metrics();
    expect(metrics).toMatch(/^sb_shares_created_total 3$/m);
    expect(metrics).toMatch(/^sb_share_clip_builds_total\{result="ok"\} 3$/m);
    const clipFile = join(w.x.shares.config.dir, `${song.id}.m4a`);
    expect(existsSync(clipFile)).toBe(true);
    // every token is different
    expect(new Set([song.path, book.path, sermon.path]).size).toBe(3);
  });

  it("answers 404 when the kind does not match the target", async () => {
    const w = await setup();
    const at = (kind: string, id: string) =>
      w.create(w.cookies.sharer, { kind, id, startMs: 0, endMs: 30_000 });
    expect((await at("sermon", w.book.itemId)).statusCode).toBe(404);
    expect((await at("book", w.sermon.itemId)).statusCode).toBe(404);
    expect((await at("book", w.album.trackIds[0] as string)).statusCode).toBe(404);
    expect((await at("track", w.book.itemId)).statusCode).toBe(404);
    expect((await at("episode", w.book.itemId)).statusCode).toBe(404);
    expect((await at("track", "nope")).statusCode).toBe(404);
  });

  it("hides targets the member cannot reach: 404, never 403", async () => {
    const w = await setup();
    const body = w.track(0);
    expect((await w.create(w.cookies.outsider, body)).statusCode).toBe(404);
    // another music library the sharer has no grant on
    const other = { ...body, id: w.hidden.trackIds[0] };
    expect((await w.create(w.cookies.sharer, other)).statusCode).toBe(404);
    // a library the friend has no grant on
    const bk = { kind: "book", id: w.book.itemId, startMs: 0, endMs: 30_000 };
    expect((await w.create(w.cookies.friend, bk)).statusCode).toBe(404);
    // a missing file hides the track
    w.x.opened.sqlite
      .prepare("UPDATE files SET missing_since = 1 WHERE key = ?")
      .run(w.album.keys[1]);
    expect((await w.create(w.cookies.sharer, w.track(1))).statusCode).toBe(404);
    // signed out
    expect((await w.x.api.post("/api/shares", body)).statusCode).toBe(401);
    expect(w.fb.built).toHaveLength(0);
  });

  it("checks the range and the caps", async () => {
    const w = await setup();
    const bad = async (startMs: unknown, endMs: unknown, i = 0) => {
      const r = await w.create(w.cookies.sharer, { ...w.track(i), startMs, endMs });
      expect(r.statusCode, `${startMs}-${endMs}`).toBe(400);
      expect(r.json().error.code).toBe("invalid_range");
      return r.json().error;
    };
    await bad(30_000, 30_000);
    await bad(40_000, 10_000);
    await bad(-1, 30_000);
    await bad(1000.5, 30_000);
    await bad(0, 4999); // shorter than 5 s
    const tooLong = await bad(0, 61_000); // music cap 60 s
    expect(tooLong.maxMs).toBe(60_000);
    await bad(180_000, 200_000); // starts at the end
    await bad(176_000, 200_000); // clamped to 4 s
    // a non-number is a malformed request
    const r = await w.create(w.cookies.sharer, { ...w.track(0), startMs: "0" });
    expect(r.json().error.code).toBe("invalid_request");
    // exactly at both limits is fine, and the end is clamped to the duration
    expect((await w.share(w.track(0, 0, 60_000))).endMs).toBe(60_000);
    expect((await w.share(w.track(0, 5000, 10_000))).endMs).toBe(10_000);
    const clamped = await w.share(w.track(0, 170_000, 200_000));
    expect([clamped.startMs, clamped.endMs]).toEqual([170_000, 180_000]);
    // spoken clips go up to 5 minutes
    const sermon = { kind: "sermon", id: w.sermon.itemId };
    expect(
      (await w.create(w.cookies.sharer, { ...sermon, startMs: 0, endMs: 301_000 })).statusCode,
    ).toBe(400);
    expect((await w.share({ ...sermon, startMs: 0, endMs: 300_000 })).endMs).toBe(300_000);
  });

  it("cuts a book range at the end of its file, and refuses when under 5 s are left", async () => {
    const w = await setup();
    const at = (startMs: number, endMs: number) =>
      w.create(w.cookies.sharer, { kind: "book", id: w.book.itemId, startMs, endMs });
    // file 1 is 0-600 s, file 2 is 600-1200 s
    const crossing = await at(560_000, 620_000);
    expect(crossing.statusCode).toBe(201);
    const out = ShareOut.parse(crossing.json());
    expect([out.startMs, out.endMs]).toEqual([560_000, 600_000]);
    expect(w.fb.built[0]).toMatchObject({ startMs: 560_000, endMs: 600_000 });
    const short = await at(597_000, 640_000);
    expect(short.statusCode).toBe(400);
    expect(short.json().error.code).toBe("range_too_short");
    // a range that starts in the second file is cut from that file
    const second = ShareOut.parse((await at(610_000, 650_000)).json());
    expect([second.startMs, second.endMs]).toEqual([610_000, 650_000]);
    expect(w.fb.built[1]).toMatchObject({ startMs: 10_000, endMs: 50_000 });
    expect(w.fb.built[1]?.source).toMatchObject({ kind: "store", key: "books/moby/2.mp3" });
  });

  it("limits active links per member, and a failed one does not count", async () => {
    const w = await setup({ shares: { config: { maxActivePerUser: 2 } } });
    const a = await w.share(w.track(0));
    await w.share(w.track(0, 50_000, 80_000));
    const third = await w.create(w.cookies.sharer, w.track(0, 90_000, 120_000));
    expect(third.statusCode).toBe(409);
    expect(third.json().error.code).toBe("too_many_shares");
    // other members have their own count
    expect((await w.create(w.cookies.friend, w.track(0))).statusCode).toBe(201);
    // revoking frees a place
    expect(
      (await w.x.api.delete(`/api/shares/${a.id}`, { cookie: w.cookies.sharer })).statusCode,
    ).toBe(204);
    expect((await w.create(w.cookies.sharer, w.track(0, 90_000, 120_000))).statusCode).toBe(201);
    // expired links free a place too
    w.x.clock.t += 31 * 86_400_000;
    const later = await w.x.cookieFor(w.sharer);
    expect((await w.create(later, w.track(0, 20_000, 50_000))).statusCode).toBe(201);
  });

  it("does not count a failed build against the limit", async () => {
    const w = await setup({ shares: { config: { maxActivePerUser: 1 } } });
    w.fb.state.fail = "unsupported_audio";
    const failed = ShareOut.parse((await w.create(w.cookies.sharer, w.track(0))).json());
    expect(failed).toMatchObject({ state: "failed", failure: "unsupported_audio" });
    w.fb.state.fail = null;
    expect((await w.create(w.cookies.sharer, w.track(0))).statusCode).toBe(201);
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.shares).toHaveLength(1);
    // the failed one can still be read by id
    const one = await w.x.api.get(`/api/shares/${failed.id}`, { cookie: w.cookies.sharer });
    expect(ShareOut.parse(one.json())).toMatchObject({ state: "failed" });
  });

  it("allows 20 creates an hour per member", async () => {
    const w = await setup();
    for (let i = 0; i < 20; i++) {
      expect(
        (await w.create(w.cookies.sharer, w.track(0, i * 1000, i * 1000 + 6000))).statusCode,
      ).toBe(201);
    }
    const r = await w.create(w.cookies.sharer, w.track(0));
    expect(r.statusCode).toBe(429);
    expect(r.headers["retry-after"]).toBeDefined();
    // someone else is not affected
    expect((await w.create(w.cookies.friend, w.track(0))).statusCode).toBe(201);
  });

  it("refuses when sharing is off, and shows it in the limits", async () => {
    const w = await setup({ shares: { config: { enabled: false } } });
    const r = await w.create(w.cookies.sharer, w.track(0));
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe("sharing_disabled");
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.limits.enabled).toBe(false);
    expect(list.shares).toEqual([]);
  });

  it("answers preparing while the clip is being cut, and ready after", async () => {
    const w = await setup();
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const r = await w.create(w.cookies.sharer, w.track(0));
    expect(r.statusCode).toBe(201);
    const out = ShareOut.parse(r.json());
    expect(out.state).toBe("preparing");
    const poll = async () =>
      ShareOut.parse(
        (await w.x.api.get(`/api/shares/${out.id}`, { cookie: w.cookies.sharer })).json(),
      );
    expect((await poll()).state).toBe("preparing");
    // the public page answers at once; a listener of the clip waits for it and gets it
    expect((await w.x.api.get(out.path)).statusCode).toBe(200);
    setTimeout(release, 15);
    const audio = await w.x.api.get(`${out.path}/audio`);
    expect(audio.statusCode).toBe(200);
    expect(audio.rawPayload).toEqual(CLIP);
    await w.x.shares.idle();
    expect((await poll()).state).toBe("ready");
  });

  it("answers 503 share_busy when 2 clips are being cut and 20 wait", async () => {
    const w = await setup();
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const target = w.x.shares.targets.resolve("track", w.album.trackIds[0] as string, [w.m1.id]);
    if (!target) throw new Error("target");
    // 22 real shares fill the queue: two run (held), twenty wait
    const filler = [];
    for (let i = 0; i < 22; i++) {
      const row = w.x.shares.create({ userId: w.friend.id, target, startMs: 0, endMs: 10_000 });
      filler.push(w.x.shares.ensure(row));
    }
    const r = await w.create(w.cookies.sharer, w.track(0));
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("share_busy");
    expect(r.headers["retry-after"]).toBe("5");
    expect(w.x.shares.listActive(w.sharer.id)).toHaveLength(0);
    // only two ever cut at once (each checks free space first, so give them a moment to start)
    await vi.waitFor(() => expect(w.fb.built).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(w.fb.built).toHaveLength(2);
    expect(await w.x.metrics.registry.metrics()).toMatch(
      /^sb_share_clip_builds_total\{result="busy"\} 1$/m,
    );
    release();
    await Promise.all(filler);
    expect(w.fb.built).toHaveLength(22);
  });

  it("lists the member's links newest first, with the limits", async () => {
    const w = await setup();
    const a = await w.share(w.track(0));
    w.x.clock.t += 1000;
    const b = await w.share(w.track(0, 50_000, 80_000));
    await w.share(w.track(0), w.cookies.friend);
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.shares.map((s) => s.id)).toEqual([b.id, a.id]);
    expect(list.limits).toEqual({
      enabled: true,
      minMs: 5000,
      maxMusicMs: 60_000,
      maxSpokenMs: 300_000,
      ttlDays: 30,
      maxActive: 100,
      maxPlaylistTracks: 200,
    });
    // others' links are 404 by id
    expect(
      (await w.x.api.get(`/api/shares/${a.id}`, { cookie: w.cookies.friend })).statusCode,
    ).toBe(404);
    expect((await w.x.api.get(`/api/shares/${a.id}`, { cookie: w.cookies.admin })).statusCode).toBe(
      404,
    );
    expect((await w.x.api.get("/api/shares")).statusCode).toBe(401);
  });
});

describe("revoking and the admin list", () => {
  it("revokes by the owner or an admin, deletes the clip, and writes audit rows", async () => {
    const w = await setup();
    const a = await w.share(w.track(0));
    const b = await w.share(w.track(0, 50_000, 80_000));
    const file = (s: { id: string }) => join(w.x.shares.config.dir, `${s.id}.m4a`);
    expect(
      (await w.x.api.delete(`/api/shares/${a.id}`, { cookie: w.cookies.friend })).statusCode,
    ).toBe(404);
    expect(existsSync(file(a))).toBe(true);
    expect(
      (await w.x.api.delete(`/api/shares/${a.id}`, { cookie: w.cookies.sharer })).statusCode,
    ).toBe(204);
    expect(existsSync(file(a))).toBe(false);
    expect(
      (await w.x.api.delete(`/api/shares/${b.id}`, { cookie: w.cookies.admin })).statusCode,
    ).toBe(204);
    expect(existsSync(file(b))).toBe(false);
    // revoking twice is harmless; an unknown id is 404
    expect(
      (await w.x.api.delete(`/api/shares/${a.id}`, { cookie: w.cookies.sharer })).statusCode,
    ).toBe(204);
    expect(
      (await w.x.api.delete(`/api/shares/${randomUUID()}`, { cookie: w.cookies.sharer }))
        .statusCode,
    ).toBe(404);
    expect(w.x.auditActions().filter((x) => x === "share.revoke")).toHaveLength(2);
    const rows = w.x.opened.sqlite
      .prepare("SELECT details_json FROM audit_events WHERE action = 'share.revoke' ORDER BY id")
      .all() as { details_json: string }[];
    expect(rows.map((r) => JSON.parse(r.details_json).by)).toEqual(["owner", "admin"]);
    expect(
      SharesResponse.parse((await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json())
        .shares,
    ).toEqual([]);
    // and the public link has ended
    expect((await w.x.api.get(a.path)).statusCode).toBe(410);
  });

  it("lists everyone's active links for an admin only, with a cursor", async () => {
    const w = await setup();
    const made: string[] = [];
    for (let i = 0; i < 3; i++) {
      w.x.clock.t += 1000;
      made.unshift((await w.share(w.track(0, i * 1000, i * 1000 + 6000))).id);
    }
    w.x.clock.t += 1000;
    const friends = await w.share(w.track(0), w.cookies.friend);
    expect((await w.x.api.get("/api/admin/shares", { cookie: w.cookies.sharer })).statusCode).toBe(
      403,
    );
    const first = AdminSharesResponse.parse(
      (await w.x.api.get("/api/admin/shares?limit=2", { cookie: w.cookies.admin })).json(),
    );
    expect(first.shares.map((s) => s.id)).toEqual([friends.id, made[0]]);
    expect(first.shares[0]).toMatchObject({ userId: w.friend.id, username: "friend" });
    expect(first.nextCursor).not.toBeNull();
    const second = AdminSharesResponse.parse(
      (
        await w.x.api.get(`/api/admin/shares?limit=2&cursor=${first.nextCursor}`, {
          cookie: w.cookies.admin,
        })
      ).json(),
    );
    expect(second.shares.map((s) => s.id)).toEqual([made[1], made[2]]);
    expect(second.nextCursor).toBeNull();
    const mine = AdminSharesResponse.parse(
      (
        await w.x.api.get(`/api/admin/shares?userId=${w.sharer.id}`, { cookie: w.cookies.admin })
      ).json(),
    );
    expect(mine.shares).toHaveLength(3);
    expect(
      (await w.x.api.get("/api/admin/shares?cursor=garbage", { cookie: w.cookies.admin }))
        .statusCode,
    ).toBe(400);
  });
});

describe("the public page", () => {
  const sha = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

  it("shows the clip and escapes everything from the library", async () => {
    const w = await setup();
    const s = await w.share(w.track(1, 0, 45_000));
    const r = await w.x.api.get(s.path);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("text/html; charset=utf-8");
    const html = r.body;
    // the hostile title is text, never markup
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain('"q"');
    expect(html.match(/<\/title>/g)).toHaveLength(1);
    expect(html).toContain(
      "&#60;script&#62;alert(1)&#60;/script&#62; &#34;q&#34; &#60;/title&#62;",
    );
    expect(html).toContain("A 45-second clip");
    expect(html).toContain("Song");
    expect(html).toContain("Shared with SoundBucket");
    expect(html).toContain(`<audio controls preload="metadata" src="./${s.path.slice(3)}/audio">`);
    // og tags with absolute URLs
    expect(html).toContain(`<meta property="og:audio" content="${PUBLIC_URL}${s.path}/audio">`);
    expect(html).toContain(`<meta property="og:image" content="${PUBLIC_URL}${s.path}/cover">`);
    expect(html).toContain('<meta property="og:audio:type" content="audio/mp4">');
    expect(html).toContain('<meta property="og:type" content="music.song">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(html).toContain('name="viewport"');
    // nothing about who shared it or what else the server holds
    for (const word of ["sharer-zed", "Zebra Library", "Other Music", "Hidden", "Nobody"]) {
      expect(html).not.toContain(word);
    }
    expect(html).not.toMatch(/<a\s/i);
    // the one script is the fixed player script (waiting indicator): nothing from the library is in it
    expect([...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])).toEqual([
      PLAYLIST_SCRIPT,
    ]);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('<p class="ld" role="status">Getting the audio ready…</p>');
  });

  it("sends a strict CSP (hashes of the one style and the one script) and no-index headers", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const live = await w.x.api.get(s.path);
    const ended = await w.x.api.get(`/s/${"A".repeat(22)}`);
    for (const res of [live, ended]) {
      const style = /<style>([\s\S]*?)<\/style>/.exec(res.body)?.[1] as string;
      // only the page with a player carries the script; the error page has none
      const script = res === live ? ` script-src ${sha(PLAYLIST_SCRIPT)};` : "";
      expect(res.headers["content-security-policy"]).toBe(
        `default-src 'none'; img-src 'self'; media-src 'self'; style-src ${sha(style)};${script} base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      expect(res.headers["content-security-policy"]).not.toContain("unsafe");
      expect(res.headers["x-robots-tag"]).toBe("noindex");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(ended.body).not.toMatch(/<script/i);
  });

  it("is never the web shell: its CSP hook and the SPA fallback leave /s/ alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-share-web-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title><div id=app></div>");
    const w = await setup({ web: { webDir: dir } });
    const s = await w.share(w.track(0));
    const page = await w.x.api.get(s.path);
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain("<div id=app>");
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(page.headers["content-security-policy"]).not.toContain("'self' blob:");
    // unmatched /s/... paths are plain 404s, not the app
    for (const path of ["/s", "/s/", `${s.path}/nope`, `${s.path}/`]) {
      const r = await w.x.api.get(path);
      expect(r.statusCode, path).toBe(404);
      expect(r.body, path).not.toContain("<div id=app>");
    }
    // while an app route still gets the shell and its own CSP
    const spa = await w.x.api.get("/library/anything");
    expect(spa.statusCode).toBe(200);
    expect(spa.body).toContain("<div id=app>");
    expect(spa.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("answers the same ended page with 404 (unknown) or 410 (known and ended)", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const unknown = await w.x.api.get(`/s/${"B".repeat(22)}`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.body).toContain("This link has ended");
    const expectEnded = async (label: string) => {
      const r = await w.x.api.get(s.path);
      expect(r.statusCode, label).toBe(410);
      expect(r.body, label).toBe(unknown.body);
      expect((await w.x.api.get(`${s.path}/audio`)).statusCode, label).toBe(410);
      expect((await w.x.api.get(`${s.path}/cover`)).statusCode, label).toBe(410);
    };
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    // expired
    w.x.clock.t = s.expiresAt;
    await expectEnded("expired");
    w.x.clock.t = s.createdAt;
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    // sharer disabled
    w.x.svc.users.disable(w.sharer.id);
    await expectEnded("sharer disabled");
    w.x.opened.sqlite.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(w.sharer.id);
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    // the sharer lost the grant
    w.x.svc.libraries.removeGrant(w.m1.id, w.sharer.id);
    await expectEnded("grant removed");
    w.x.svc.libraries.setGrant({ libraryId: w.m1.id, userId: w.sharer.id, role: "listener" });
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    // the track is gone
    w.x.opened.sqlite
      .prepare("UPDATE files SET missing_since = 1 WHERE key = ?")
      .run(w.album.keys[0]);
    await expectEnded("target missing");
    w.x.opened.sqlite
      .prepare("UPDATE files SET missing_since = NULL WHERE key = ?")
      .run(w.album.keys[0]);
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    // sharing switched off
    w.x.shares.config.enabled = false;
    await expectEnded("sharing off");
    w.x.shares.config.enabled = true;

    // revoked
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.admin });
    await expectEnded("revoked");
  });

  it("answers 404 for a malformed token without touching the database", async () => {
    const w = await setup();
    const spy = vi.spyOn(w.x.opened.sqlite, "prepare");
    for (const t of [
      "short",
      "A".repeat(21),
      "A".repeat(23),
      `${"A".repeat(21)}!`,
      `${"A".repeat(21)}.`,
    ]) {
      for (const suffix of ["", "/audio", "/cover"]) {
        const r = await w.x.api.get(`/s/${t}${suffix}`);
        expect(r.statusCode, t + suffix).toBe(404);
      }
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("serves the cover or a placeholder", async () => {
    const w = await setup();
    const withArt = await w.share(w.track(0));
    const noArt = await w.share({ kind: "book", id: w.book.itemId, startMs: 0, endMs: 30_000 });
    const ph = await w.x.api.get(`${noArt.path}/cover`);
    expect(ph.statusCode).toBe(200);
    expect(ph.headers["content-type"]).toContain("image/svg+xml");
    expect(ph.headers["cache-control"]).toBe("private, max-age=300");
    // art row exists but the file is missing: still the placeholder
    expect((await w.x.api.get(`${withArt.path}/cover`)).headers["content-type"]).toContain("svg");
    const artDir = join(w.x.artDir, COVER.slice(0, 2));
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, `${COVER}-thumb.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const art = await w.x.api.get(`${withArt.path}/cover`);
    expect(art.headers["content-type"]).toBe("image/jpeg");
    expect(art.headers["cache-control"]).toBe("private, max-age=300");
    expect(art.rawPayload).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    expect(art.headers["x-robots-tag"]).toBe("noindex");
  });
});

describe("the public clip", () => {
  it("serves audio/mp4 with ranges, If-Range and inline disposition", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const url = `${s.path}/audio`;
    const full = await w.x.api.get(url);
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("audio/mp4");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-disposition"]).toMatch(/^inline;/);
    expect(full.headers["cache-control"]).toBe("private, no-store");
    expect(full.headers["x-robots-tag"]).toBe("noindex");
    expect(full.headers["content-length"]).toBe(String(CLIP.length));
    expect(full.rawPayload).toEqual(CLIP);
    const etag = full.headers.etag as string;

    const part = await w.x.api.get(url, { headers: { range: "bytes=100-199" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 100-199/${CLIP.length}`);
    expect(part.rawPayload.length).toBe(100);
    const tail = await w.x.api.get(url, { headers: { range: "bytes=-50" } });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.length).toBe(50);
    // If-Range with the matching ETag keeps the range; a stale one sends everything
    const same = await w.x.api.get(url, { headers: { range: "bytes=0-9", "if-range": etag } });
    expect(same.statusCode).toBe(206);
    const stale = await w.x.api.get(url, { headers: { range: "bytes=0-9", "if-range": '"old"' } });
    expect(stale.statusCode).toBe(200);
    const beyond = await w.x.api.get(url, { headers: { range: `bytes=${CLIP.length + 5}-` } });
    expect(beyond.statusCode).toBe(416);
    const head = await w.x.app.inject({ method: "HEAD", url });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-type"]).toBe("audio/mp4");
    expect(head.rawPayload.length).toBe(0);
  });

  it("counts a play when a request starts at byte 0, once per token and address per 10 minutes", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const url = `${s.path}/audio`;
    const plays = () => w.x.shares.byId(s.id)?.playCount;
    await w.x.api.get(url, { ip: "10.0.0.1" });
    expect(plays()).toBe(1);
    await w.x.api.get(url, { ip: "10.0.0.1" });
    await w.x.api.get(url, { ip: "10.0.0.1", headers: { range: "bytes=0-99" } });
    expect(plays()).toBe(1);
    await w.x.api.get(url, { ip: "10.0.0.2", headers: { range: "bytes=500-" } }); // not from the start
    await w.x.app.inject({ method: "HEAD", url, remoteAddress: "10.0.0.3" });
    expect(plays()).toBe(1);
    await w.x.api.get(url, { ip: "10.0.0.2", headers: { range: "bytes=0-" } });
    expect(plays()).toBe(2);
    w.x.clock.t += 10 * 60_000 + 1;
    await w.x.api.get(url, { ip: "10.0.0.1" });
    expect(plays()).toBe(3);
    expect(w.x.shares.byId(s.id)?.lastPlayedAt).toBe(w.x.clock.t);
    // the list shows it
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.shares[0]).toMatchObject({ playCount: 3, lastPlayedAt: w.x.clock.t });
  });

  it("rebuilds a missing clip on demand", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const file = join(w.x.shares.config.dir, `${s.id}.m4a`);
    rmSync(file);
    const r = await w.x.api.get(`${s.path}/audio`);
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload).toEqual(CLIP);
    expect(w.fb.built).toHaveLength(2);
    expect(existsSync(file)).toBe(true);
    // the member's view of it goes preparing -> ready the same way
    rmSync(file);
    const state = ShareOut.parse(
      (await w.x.api.get(`/api/shares/${s.id}`, { cookie: w.cookies.sharer })).json(),
    );
    expect(state.state).toBe("preparing");
  });

  it("answers 503 with Retry-After while the rebuild is slow, and backs off after a failure", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const file = join(w.x.shares.config.dir, `${s.id}.m4a`);
    rmSync(file);
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const slow = await w.x.api.get(`${s.path}/audio`);
    expect(slow.statusCode).toBe(503);
    expect(slow.headers["retry-after"]).toBe("5");
    // two waiting listeners share one build
    await w.x.api.get(`${s.path}/audio`);
    expect(w.fb.built).toHaveLength(2);
    w.fb.state.fail = "source_unavailable";
    release();
    await w.x.shares.idle();
    const failed = await w.x.api.get(`${s.path}/audio`);
    expect(failed.statusCode).toBe(503);
    // within a minute of a failure nothing new is started
    const before = w.fb.built.length;
    expect((await w.x.api.get(`${s.path}/audio`)).statusCode).toBe(503);
    expect(w.fb.built).toHaveLength(before);
    // later it is tried again, and works
    w.x.clock.t += 61_000;
    w.fb.state.fail = null;
    w.fb.state.hold = null;
    expect((await w.x.api.get(`${s.path}/audio`)).statusCode).toBe(200);
    const metrics = await w.x.metrics.registry.metrics();
    expect(metrics).toMatch(/^sb_share_clip_builds_total\{result="source_unavailable"\} 1$/m);
    expect(metrics).toMatch(/^sb_share_clip_builds_total\{result="ok"\} 2$/m); // create, then the retry
  });

  it("limits public requests per address, apart from the invite limiter", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    for (let i = 0; i < 120; i++) {
      expect((await w.x.api.get(`${s.path}/cover`, { ip: "10.9.9.9" })).statusCode).toBe(200);
    }
    const r = await w.x.api.get(s.path, { ip: "10.9.9.9" });
    expect(r.statusCode).toBe(429);
    expect(r.headers["retry-after"]).toBeDefined();
    expect((await w.x.api.get(s.path, { ip: "10.9.9.8" })).statusCode).toBe(200);
    // the invite/setup limit of that address was never used
    expect((await w.x.api.get("/api/setup/status", { ip: "10.9.9.9" })).statusCode).toBe(200);
  });

  it("builds absolute links from the request origin when no public URL is set", async () => {
    const w = await setup({ publicUrl: null });
    const r = await w.x.api.post("/api/shares", w.track(0), {
      cookie: w.cookies.sharer,
      headers: { host: "sb.local:8080" },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(ShareOut.parse(r.json()).url).toMatch(/^http:\/\/sb\.local:8080\/s\/[A-Za-z0-9_-]{22}$/);
    const hostile = await w.x.api.post("/api/shares", w.track(0, 50_000, 80_000), {
      cookie: w.cookies.sharer,
      headers: { host: "evil.example/<x>" },
    });
    expect(ShareOut.parse(hostile.json()).url).toMatch(/^\/s\//);
  });
});

describe("link lifecycle", () => {
  const listed = async (w: Awaited<ReturnType<typeof setup>>) =>
    SharesResponse.parse((await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json())
      .shares;

  it("a failed rebuild does not kill a healthy link: still listed, revocable, kept by the purge", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const file = join(w.x.shares.config.dir, `${s.id}.m4a`);
    expect(w.x.shares.byId(s.id)?.builtAt).toBe(w.x.clock.t);
    // the clip file vanishes (it is a cache) and the first rebuild fails
    rmSync(file);
    w.fb.state.fail = "source_unavailable";
    expect((await w.x.api.get(`${s.path}/audio`)).statusCode).toBe(503);
    expect(w.x.shares.byId(s.id)?.buildError).toBeNull(); // nothing stored
    expect((await listed(w)).map((x) => x.id)).toEqual([s.id]);
    const admin = AdminSharesResponse.parse(
      (await w.x.api.get("/api/admin/shares", { cookie: w.cookies.admin })).json(),
    );
    expect(admin.shares.map((x) => x.id)).toEqual([s.id]);
    expect((await w.x.api.get(s.path)).statusCode).toBe(200); // the page still answers
    // days pass (the row is old), the purge leaves it alone
    w.x.opened.sqlite
      .prepare("UPDATE shares SET created_at = ? WHERE id = ?")
      .run(w.x.clock.t - 10 * 86_400_000, s.id);
    await w.x.shares.purge();
    expect(w.x.shares.byId(s.id)).not.toBeNull();
    // the next try works
    w.x.clock.t += 61_000;
    w.fb.state.fail = null;
    const ok = await w.x.api.get(`${s.path}/audio`);
    expect(ok.statusCode).toBe(200);
    expect(
      ShareOut.parse(
        (await w.x.api.get(`/api/shares/${s.id}`, { cookie: w.cookies.sharer })).json(),
      ).state,
    ).toBe("ready");
    // and it is still revocable, also while failing
    rmSync(file);
    w.fb.state.fail = "build_failed";
    w.x.clock.t += 3_700_000;
    expect((await w.x.api.get(`${s.path}/audio`)).statusCode).toBe(503);
    expect(
      (await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer })).statusCode,
    ).toBe(204);
    expect((await w.x.api.get(s.path)).statusCode).toBe(410);
  });

  it("a link whose first build failed is hidden and purged after a day, but a rebuild that works revives it", async () => {
    const w = await setup();
    w.fb.state.fail = "build_failed";
    const failed = ShareOut.parse((await w.create(w.cookies.sharer, w.track(0))).json());
    expect(failed.state).toBe("failed");
    expect(await listed(w)).toEqual([]);
    w.fb.state.fail = null;
    w.x.clock.t += 61_000;
    expect((await w.x.api.get(`${failed.path}/audio`)).statusCode).toBe(200);
    expect((await listed(w)).map((x) => x.id)).toEqual([failed.id]);
    const row = w.x.shares.byId(failed.id);
    expect(row?.buildError).toBeNull();
    expect(row?.builtAt).not.toBeNull();
  });

  it("removes the clip of a link revoked while it was being cut", async () => {
    const w = await setup();
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const s = ShareOut.parse((await w.create(w.cookies.sharer, w.track(0))).json());
    expect(s.state).toBe("preparing");
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
    release();
    await w.x.shares.idle();
    expect(existsSync(join(w.x.shares.config.dir, `${s.id}.m4a`))).toBe(false);
    expect((await w.x.api.get(`${s.path}/audio`)).statusCode).toBe(410);
  });

  it("does not serve a listener who was waiting for a rebuild when the link got revoked", async () => {
    const w = await setup({ shares: { waitMs: 2000 } });
    const s = await w.share(w.track(0));
    rmSync(join(w.x.shares.config.dir, `${s.id}.m4a`));
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    setTimeout(async () => {
      await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
      release();
    }, 30);
    const r = await w.x.api.get(`${s.path}/audio`);
    expect(r.statusCode).toBe(410);
    await w.x.shares.idle();
    expect(existsSync(join(w.x.shares.config.dir, `${s.id}.m4a`))).toBe(false);
  });

  it("never retries a deterministic failure from the public path, and backs off the others", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const file = join(w.x.shares.config.dir, `${s.id}.m4a`);
    const get = async () => (await w.x.api.get(`${s.path}/audio`)).statusCode;

    rmSync(file);
    w.fb.state.fail = "unsupported_audio";
    expect(await get()).toBe(503);
    const n = w.fb.built.length;
    w.x.clock.t += 10 * 3_600_000;
    expect(await get()).toBe(503);
    expect(w.fb.built).toHaveLength(n); // not even hours later

    // another share: transient failures back off 1 min, 2 min, 4 min ...
    w.fb.state.fail = null;
    const t = await w.share(w.track(0, 50_000, 80_000));
    rmSync(join(w.x.shares.config.dir, `${t.id}.m4a`));
    w.fb.state.fail = "build_failed";
    const tget = async () => (await w.x.api.get(`${t.path}/audio`)).statusCode;
    const before = w.fb.built.length;
    expect(await tget()).toBe(503); // failure 1
    expect(w.fb.built).toHaveLength(before + 1);
    w.x.clock.t += 59_000;
    await tget();
    expect(w.fb.built).toHaveLength(before + 1);
    w.x.clock.t += 2000; // 61 s: second try
    await tget();
    expect(w.fb.built).toHaveLength(before + 2);
    w.x.clock.t += 61_000; // the wait is now 2 min
    await tget();
    expect(w.fb.built).toHaveLength(before + 2);
    w.x.clock.t += 60_000;
    await tget();
    expect(w.fb.built).toHaveLength(before + 3);
  });

  it("marks every /s/ response private and not indexed, errors included", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    const token = s.path.slice(3);
    const ended = `/s/${"C".repeat(22)}`;
    const responses = [
      await w.x.api.get(`${ended}/audio`), // 404 JSON
      await w.x.api.get(`${ended}/cover`),
      await w.x.api.get(`/s/${"short"}`),
      await w.x.api.get(`${s.path}/nope`), // unmatched
      await w.x.api.get("/s"),
    ];
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
    responses.push(await w.x.api.get(`${s.path}/audio`)); // 410 JSON
    responses.push(await w.x.api.get(`${s.path}/cover`));
    for (let i = 0; i < 120; i++) await w.x.api.get(`/s/${token}/cover`, { ip: "10.8.8.8" });
    responses.push(await w.x.api.get(`/s/${token}/cover`, { ip: "10.8.8.8" })); // 429
    expect(responses.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 410, 410, 429]);
    for (const r of responses) {
      expect(r.headers["cache-control"], r.body).toBe("no-store");
      expect(r.headers["x-robots-tag"]).toBe("noindex");
      expect(r.headers["referrer-policy"]).toBe("no-referrer");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
    }
    // a 503 while the clip is not ready
    const t = await w.share(w.track(0, 50_000, 80_000));
    rmSync(join(w.x.shares.config.dir, `${t.id}.m4a`));
    w.fb.state.fail = "build_failed";
    const busy = await w.x.api.get(`${t.path}/audio`);
    expect(busy.statusCode).toBe(503);
    expect(busy.headers["cache-control"]).toBe("no-store");
    expect(busy.headers["x-robots-tag"]).toBe("noindex");
    // while the successful ones keep their own cache rules
    w.fb.state.fail = null;
    const w2 = await w.share(w.track(0, 90_000, 120_000));
    expect((await w.x.api.get(`${w2.path}/audio`)).headers["cache-control"]).toBe(
      "private, no-store",
    );
    expect((await w.x.api.get(`${w2.path}/cover`)).headers["cache-control"]).toBe(
      "private, max-age=300",
    );
  });

  it("counts plays and failures in the metrics", async () => {
    const w = await setup();
    const s = await w.share(w.track(0));
    await w.x.api.get(`${s.path}/audio`, { ip: "10.1.1.1" });
    await w.x.api.get(`${s.path}/audio`, { ip: "10.1.1.2" });
    await w.x.api.get(`${s.path}/audio`, { ip: "10.1.1.2" });
    w.fb.state.fail = "unsupported_audio";
    await w.create(w.cookies.sharer, w.track(0, 50_000, 80_000));
    const m = await w.x.metrics.registry.metrics();
    expect(m).toMatch(/^sb_share_plays_total 2$/m);
    expect(m).toMatch(/^sb_shares_created_total 2$/m);
    expect(m).toMatch(/^sb_share_clip_builds_total\{result="unsupported_audio"\} 1$/m);
  });
});

describe("long clips", () => {
  it("allows a two-hour clip of a sermon when the spoken cap is two hours", async () => {
    const w = await setup({ shares: { config: { maxSpokenSeconds: 7200, maxMusicSeconds: 600 } } });
    const long = w.x.seed({
      libraryId: w.s1.id,
      sourceKey: "sermons/long/",
      title: "A Long One",
      authors: ["Pastor Pat"],
      files: [{ key: "sermons/long/a.mp3", size: 1000, durationMs: 9_000_000 }],
    });
    const s = await w.share({ kind: "sermon", id: long.itemId, startMs: 0, endMs: 7_200_000 });
    expect(s).toMatchObject({ state: "ready", startMs: 0, endMs: 7_200_000 });
    const over = await w.create(w.cookies.sharer, {
      kind: "sermon",
      id: long.itemId,
      startMs: 0,
      endMs: 7_201_000,
    });
    expect(over.statusCode).toBe(400);
    expect(over.json()).toMatchObject({ error: { code: "invalid_range" } });
    // A whole ten-minute song.
    const whole = await w.share(w.track(0, 0, 180_000));
    expect(whole).toMatchObject({ state: "ready", startMs: 0, endMs: 180_000 });
  });

  it("does not cut a clip into the last of the disk", async () => {
    const w = await setup({ shares: { headroomBytes: 1e18 } });
    const s = await w.share(w.track(0));
    expect(s).toMatchObject({ state: "failed", failure: "build_failed" });
    expect(w.fb.built).toHaveLength(0);
    expect(existsSync(join(w.x.shares.config.dir, `${s.id}.m4a`))).toBe(false);
  });
});
