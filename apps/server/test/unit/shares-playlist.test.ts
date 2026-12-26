import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AdminSharesResponse, ShareOut, SharesResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuildFn, ClipFades, ClipSource } from "../../src/shares/clip.js";
import { PLAYLIST_SCRIPT } from "../../src/shares/page.js";
import { type MediaEnv, type MediaEnvOptions, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

const DAY = 86_400_000;
const CLIP = Buffer.alloc(20_000, 7);
const COVER = "cd".repeat(32);
const HOSTILE = `<script>alert(1)</script> "q" </title> & 'x'`;

let env: MediaEnv | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Built {
  source: ClipSource;
  startMs: number;
  endMs: number;
  out: string;
  fades: ClipFades | undefined;
}

function fakeBuilder() {
  const built: Built[] = [];
  const state: { hold: Promise<void> | null } = { hold: null };
  const build: BuildFn = async (source, startMs, endMs, out, _tools, fades) => {
    built.push({ source, startMs, endMs, out, fades });
    if (state.hold) await state.hold;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, CLIP);
    return { ok: true, bytes: CLIP.length };
  };
  return { build, built, state };
}

async function setup(opts: MediaEnvOptions = {}) {
  const fb = fakeBuilder();
  env = makeMediaEnv({ ...opts, shares: { build: fb.build, waitMs: 80, ...opts.shares } });
  const x = env;
  dirs.push(x.shares.config.dir);
  const admin = await x.addUser("admin", { admin: true });
  const m1 = x.svc.libraries.create({ name: "Zebra Library", kind: "music", prefix: "music/" });
  const m2 = x.svc.libraries.create({ name: "Other Music", kind: "music", prefix: "tunes/" });
  const m3 = x.svc.libraries.create({ name: "Closed Music", kind: "music", prefix: "closed/" });
  const sharer = await x.addUser("sharer-zed");
  const friend = await x.addUser("friend");
  for (const lib of [m1, m2]) {
    x.svc.libraries.setGrant({ libraryId: lib.id, userId: sharer.id, role: "listener" });
  }
  x.svc.libraries.setGrant({ libraryId: m1.id, userId: friend.id, role: "listener" });
  const a1 = seedAlbum(x, {
    libraryId: m1.id,
    title: "First",
    albumArtist: "The Band",
    coverHash: COVER,
    tracks: [
      { title: HOSTILE, durationMs: 180_000, artists: ["Alpha", "Beta"] },
      { title: "Thirty", durationMs: 30_000 },
      { title: "Tiny", durationMs: 3000 },
      { title: "Ninety", durationMs: 90_000 },
    ],
  });
  const a2 = seedAlbum(x, {
    libraryId: m2.id,
    title: "Second",
    albumArtist: "Other",
    tracks: [{ title: "Elsewhere", durationMs: 120_000 }],
  });
  const a3 = seedAlbum(x, {
    libraryId: m3.id,
    title: "Closed",
    albumArtist: "Nobody",
    tracks: [{ title: "Secret", durationMs: 120_000 }],
  });
  const cookies = {
    admin: await x.cookieFor(admin),
    sharer: await x.cookieFor(sharer),
    friend: await x.cookieFor(friend),
  };
  const playlist = async (name: string, trackIds: string[], cookie = cookies.sharer) => {
    const r = await x.api.post("/api/playlists", { name, trackIds }, { cookie });
    expect(r.statusCode, r.body).toBe(201);
    return r.json() as { id: string };
  };
  const create = (body: object, cookie = cookies.sharer) =>
    x.api.post("/api/shares", body, { cookie });
  const share = async (id: string, cookie = cookies.sharer) => {
    const r = await create({ kind: "playlist", id }, cookie);
    expect(r.statusCode, r.body).toBe(201);
    return ShareOut.parse(r.json());
  };
  const t1 = a1.trackIds;
  const mixed = await playlist("Road trip", [
    t1[0] as string,
    t1[1] as string,
    t1[2] as string,
    a2.trackIds[0] as string,
  ]);
  return {
    x,
    fb,
    admin,
    sharer,
    friend,
    m1,
    m2,
    m3,
    a1,
    a2,
    a3,
    cookies,
    playlist,
    create,
    share,
    mixed,
  };
}

type W = Awaited<ReturnType<typeof setup>>;
const err = (r: { json: () => { error: Record<string, unknown> } }) => r.json().error;
const sha = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
const clipFile = (w: W, id: string, idx: number) => join(w.x.shares.config.dir, `${id}.${idx}.m4a`);

describe("creating a playlist link", () => {
  it("snapshots a manual playlist and cuts nothing yet", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    expect(s).toMatchObject({
      kind: "playlist",
      targetId: w.mixed.id,
      title: "Road trip",
      subtitle: "4 songs",
      trackCount: 4,
      startMs: 0,
      // 60 s (capped) + 30 s + 3 s (shorter than the 5 s minimum, shared whole) + 60 s (capped)
      endMs: 153_000,
      state: "ready",
      failure: null,
      playCount: 0,
    });
    expect(s.path).toMatch(/^\/s\/[A-Za-z0-9_-]{22}$/);
    expect(w.fb.built).toHaveLength(0);
    const rows = w.x.shares.tracksOf(s.id);
    expect(rows.map((r) => [r.idx, r.trackId, r.title, r.subtitle, r.durationMs, r.endMs])).toEqual(
      [
        [0, w.a1.trackIds[0], HOSTILE, "Alpha, Beta", 180_000, 60_000],
        [1, w.a1.trackIds[1], "Thirty", "The Band", 30_000, 30_000],
        [2, w.a1.trackIds[2], "Tiny", "The Band", 3000, 3000],
        [3, w.a2.trackIds[0], "Elsewhere", "Other", 120_000, 60_000],
      ],
    );
    expect(rows.map((r) => r.libraryId)).toEqual([w.m1.id, w.m1.id, w.m1.id, w.m2.id]);
    const metrics = await w.x.metrics.registry.metrics();
    expect(metrics).toMatch(/^sb_shares_created_total 1$/m);
  });

  it("is listed for the member and the admin, next to clip links, and audited", async () => {
    const w = await setup();
    const clip = await w.create({ kind: "track", id: w.a1.trackIds[1], startMs: 0, endMs: 20_000 });
    expect(clip.statusCode).toBe(201);
    w.x.clock.t += 1000;
    const s = await w.share(w.mixed.id);
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.limits.maxPlaylistTracks).toBe(200);
    expect(list.shares.map((x) => [x.kind, x.trackCount])).toEqual([
      ["playlist", 4],
      ["track", null],
    ]);
    const one = ShareOut.parse(
      (await w.x.api.get(`/api/shares/${s.id}`, { cookie: w.cookies.sharer })).json(),
    );
    expect(one.trackCount).toBe(4);
    const admin = AdminSharesResponse.parse(
      (await w.x.api.get("/api/admin/shares", { cookie: w.cookies.admin })).json(),
    );
    expect(admin.shares.find((x) => x.id === s.id)).toMatchObject({
      kind: "playlist",
      trackCount: 4,
      username: "sharer-zed",
    });
    const audit = w.x.opened.sqlite
      .prepare("SELECT details_json FROM audit_events WHERE action = 'share.create' ORDER BY id")
      .all() as { details_json: string }[];
    expect(JSON.parse(audit[1]?.details_json as string)).toMatchObject({
      shareId: s.id,
      kind: "playlist",
      trackCount: 4,
      targetId: w.mixed.id,
    });
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
    const revoke = w.x.opened.sqlite
      .prepare("SELECT details_json FROM audit_events WHERE action = 'share.revoke'")
      .get() as { details_json: string };
    expect(JSON.parse(revoke.details_json)).toMatchObject({ kind: "playlist", trackCount: 4 });
  });

  it("shares Liked Songs and a smart playlist", async () => {
    const w = await setup();
    const likes = await w.x.api.post(
      "/api/likes",
      { trackIds: [w.a1.trackIds[1], w.a1.trackIds[3]], liked: true },
      { cookie: w.cookies.sharer },
    );
    expect(likes.statusCode, likes.body).toBe(200);
    const liked = await w.share("liked");
    expect(liked).toMatchObject({
      targetId: "liked",
      title: "Liked Songs",
      trackCount: 2,
      endMs: 90_000,
    });
    const smart = await w.x.api.post(
      "/api/playlists",
      {
        name: "Long ones",
        rules: {
          match: "all",
          rules: [{ field: "durationSec", op: "gt", value: 60 }],
          sort: { field: "title", order: "asc" },
          limit: 10,
        },
      },
      { cookie: w.cookies.sharer },
    );
    expect(smart.statusCode, smart.body).toBe(201);
    const s = await w.share((smart.json() as { id: string }).id);
    expect(s).toMatchObject({ title: "Long ones", trackCount: 3 });
    expect(w.x.shares.tracksOf(s.id).map((r) => r.title)).toEqual([HOSTILE, "Elsewhere", "Ninety"]);
  });

  it("answers 404 for someone else's or an unknown playlist, and for a signed-out caller", async () => {
    const w = await setup();
    const theirs = await w.playlist("Mine", [w.a1.trackIds[0] as string], w.cookies.friend);
    expect((await w.create({ kind: "playlist", id: theirs.id })).statusCode).toBe(404);
    expect((await w.create({ kind: "playlist", id: "nope" })).statusCode).toBe(404);
    expect(
      (await w.x.api.post("/api/shares", { kind: "playlist", id: w.mixed.id })).statusCode,
    ).toBe(401);
  });

  it("rejects a range for a playlist, and a clip without one", async () => {
    const w = await setup();
    for (const extra of [{ startMs: 0 }, { endMs: 30_000 }, { startMs: 0, endMs: 30_000 }]) {
      const r = await w.create({ kind: "playlist", id: w.mixed.id, ...extra });
      expect(r.statusCode).toBe(400);
      expect(err(r).code).toBe("invalid_request");
    }
    const r = await w.create({ kind: "track", id: w.a1.trackIds[1] });
    expect(r.statusCode).toBe(400);
    expect(err(r).code).toBe("invalid_request");
  });

  it("skips songs the member cannot reach, and refuses an empty result", async () => {
    const w = await setup();
    // a song of a library the member has no grant on is dropped when the playlist is made, so put it
    // in through the database as an old grant might have left it
    const p = await w.playlist("Odd", [w.a1.trackIds[1] as string, w.a1.trackIds[3] as string]);
    w.x.opened.sqlite
      .prepare(
        "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, 2, 1)",
      )
      .run(p.id, w.a3.trackIds[0]);
    // and a song whose file is gone
    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a1.keys[3]);
    const s = await w.share(p.id);
    expect(s.trackCount).toBe(1);
    expect(s.subtitle).toBe("1 song");
    expect(w.x.shares.tracksOf(s.id).map((r) => r.title)).toEqual(["Thirty"]);

    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a1.keys[1]);
    const empty = await w.create({ kind: "playlist", id: p.id });
    expect(empty.statusCode).toBe(400);
    expect(err(empty).code).toBe("empty_playlist");
    const none = await w.playlist("None", []);
    expect(err(await w.create({ kind: "playlist", id: none.id })).code).toBe("empty_playlist");
    // nothing was created by the failures
    expect(w.x.shares.listActive(w.sharer.id)).toHaveLength(1);
  });

  it("refuses a playlist over the limit with the limit in the details, never cutting it short", async () => {
    const w = await setup({ shares: { config: { maxPlaylistTracks: 3 } } });
    const r = await w.create({ kind: "playlist", id: w.mixed.id });
    expect(r.statusCode).toBe(400);
    expect(err(r)).toMatchObject({ code: "playlist_too_long", maxTracks: 3 });
    // exactly at the limit is fine
    const three = await w.playlist("Three", w.a1.trackIds.slice(0, 3) as string[]);
    expect((await w.share(three.id)).trackCount).toBe(3);
    // Liked Songs over the limit is too long as well
    await w.x.api.post(
      "/api/likes",
      { trackIds: w.a1.trackIds, liked: true },
      { cookie: w.cookies.sharer },
    );
    const liked = await w.create({ kind: "playlist", id: "liked" });
    expect(err(liked)).toMatchObject({ code: "playlist_too_long", maxTracks: 3 });
  });

  it("is off when the limit is 0, while clip sharing stays on", async () => {
    const w = await setup({ shares: { config: { maxPlaylistTracks: 0 } } });
    const r = await w.create({ kind: "playlist", id: w.mixed.id });
    expect(r.statusCode).toBe(403);
    expect(err(r).code).toBe("playlist_sharing_disabled");
    const list = SharesResponse.parse(
      (await w.x.api.get("/api/shares", { cookie: w.cookies.sharer })).json(),
    );
    expect(list.limits).toMatchObject({ enabled: true, maxPlaylistTracks: 0 });
    const clip = await w.create({ kind: "track", id: w.a1.trackIds[1], startMs: 0, endMs: 20_000 });
    expect(clip.statusCode).toBe(201);
  });

  it("counts as one link toward the active cap and the hourly create limit", async () => {
    const w = await setup({ shares: { config: { maxActivePerUser: 2 } } });
    const a = await w.share(w.mixed.id);
    await w.share(w.mixed.id);
    const third = await w.create({ kind: "playlist", id: w.mixed.id });
    expect(third.statusCode).toBe(409);
    expect(err(third).code).toBe("too_many_shares");
    await w.x.api.delete(`/api/shares/${a.id}`, { cookie: w.cookies.sharer });
    expect((await w.create({ kind: "playlist", id: w.mixed.id })).statusCode).toBe(201);

    const v = await setup();
    for (let i = 0; i < 20; i++) await v.share(v.mixed.id);
    const over = await v.create({ kind: "playlist", id: v.mixed.id });
    expect(over.statusCode).toBe(429);
  });
});

describe("the public playlist page", () => {
  it("lists every song with its own player, escaped, and works without JavaScript", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const r = await w.x.api.get(s.path);
    expect(r.statusCode).toBe(200);
    const html = r.body;
    const tok = s.path.slice(3);
    expect(html).toContain("<h1>Road trip</h1>");
    expect(html).toContain("4 songs · 3 min");
    expect(html).toContain("Playlist");
    for (let i = 0; i < 4; i++) {
      expect(html).toContain(`<audio controls preload="none" src="./${tok}/audio/${i}">`);
    }
    expect(html.match(/<audio /g)).toHaveLength(4);
    expect(html).toContain('<span class="n">1</span>');
    expect(html).toContain("<i>Alpha, Beta</i>");
    expect(html).toContain('<span class="d">1:00</span>');
    expect(html).toContain('<span class="d">0:03</span>');
    // hostile text is text
    expect(html).toContain(
      "&#60;script&#62;alert(1)&#60;/script&#62; &#34;q&#34; &#60;/title&#62; &#38; &#39;x&#39;",
    );
    expect(html).not.toContain(HOSTILE);
    expect(html).not.toContain("alert(1)</script>");
    expect(html.match(/<\/title>/g)).toHaveLength(1);
    // og tags: a playlist, no audio
    expect(html).toContain('<meta property="og:type" content="music.playlist">');
    expect(html).toContain('<meta property="og:title" content="Road trip">');
    expect(html).toContain('<meta property="og:description" content="4 songs">');
    expect(html).not.toContain("og:audio");
    expect(html).toContain("og:image");
    // nothing about who shared it or the libraries
    for (const word of ["sharer-zed", "Zebra Library", "Other Music", "Closed", "Nobody"]) {
      expect(html).not.toContain(word);
    }
    expect(html).not.toMatch(/<a\s/i);
    // no audio request was made by rendering the page
    expect(w.fb.built).toHaveLength(0);
  });

  it("allows exactly one script, by its hash, and no unsafe-inline", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const r = await w.x.api.get(s.path);
    const scripts = [...r.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toEqual([PLAYLIST_SCRIPT]);
    expect(r.body.match(/<script/g)).toHaveLength(1);
    const style = /<style>([\s\S]*?)<\/style>/.exec(r.body)?.[1] as string;
    expect(r.headers["content-security-policy"]).toBe(
      `default-src 'none'; img-src 'self'; media-src 'self'; style-src ${sha(style)}; script-src ${sha(PLAYLIST_SCRIPT)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    expect(r.headers["content-security-policy"]).not.toContain("unsafe");
    expect(r.headers["x-robots-tag"]).toBe("noindex");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["cache-control"]).toBe("no-store");
    // the script has no network, no storage and no library text, and no inline handlers or styles
    expect(PLAYLIST_SCRIPT).not.toMatch(
      /fetch|XMLHttp|localStorage|sessionStorage|cookie|eval|Function\(|innerHTML|import|WebSocket|sendBeacon/,
    );
    expect(r.body).not.toMatch(/\son[a-z]+=/i);
    expect(r.body).not.toMatch(/\sstyle=/i);
    expect(PLAYLIST_SCRIPT).not.toContain("Road trip");
    // a started song that fails to load is retried once after 5 seconds
    expect(PLAYLIST_SCRIPT).toContain('addEventListener("error"');
    expect(PLAYLIST_SCRIPT).toContain("},5000)");
    // while a started song waits for sound, its row says so
    expect(PLAYLIST_SCRIPT).toContain('addEventListener("waiting"');
    expect(r.body).toContain('<p class="ld" role="status">Getting the audio ready…</p>');
    // a clip link carries the same one script and nothing else
    const clip = await w.x.api.post(
      "/api/shares",
      { kind: "track", id: w.a1.trackIds[1], startMs: 0, endMs: 20_000 },
      { cookie: w.cookies.sharer },
    );
    const page = await w.x.api.get(ShareOut.parse(clip.json()).path);
    expect(page.headers["content-security-policy"]).toBe(r.headers["content-security-policy"]);
    expect(page.body.match(/<script/g)).toHaveLength(1);
  });

  it("shows an unavailable song without a player, while the rest keep working", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a1.keys[1]);
    // the sharer loses the second library
    w.x.opened.sqlite
      .prepare("DELETE FROM library_grants WHERE library_id = ? AND user_id = ?")
      .run(w.m2.id, w.sharer.id);
    const r = await w.x.api.get(s.path);
    expect(r.statusCode).toBe(200);
    expect(r.body.match(/<audio /g)).toHaveLength(2);
    expect(r.body.match(/<li class="gone">/g)).toHaveLength(2);
    expect(r.body.match(/Unavailable song/g)).toHaveLength(2);
    expect(r.body).not.toContain("<i>Unavailable</i>");
    expect(r.body).toContain("4 songs"); // the count is the snapshot's
    const tok = s.path.slice(3);
    expect(r.body).toContain(`src="./${tok}/audio/0"`);
    expect(r.body).not.toContain(`src="./${tok}/audio/1"`);
    expect(r.body).toContain(`src="./${tok}/audio/2"`);
    expect(r.body).not.toContain(`src="./${tok}/audio/3"`);
  });

  it("ends like a clip link: 404 unknown, 410 revoked, expired, disabled sharer, playlist sharing off", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const ended = async (why: string, link = s) => {
      for (const path of [link.path, `${link.path}/cover`, `${link.path}/audio/0`]) {
        const r = await w.x.api.get(path);
        expect(r.statusCode, `${why} ${path}`).toBe(410);
      }
      const page = await w.x.api.get(link.path);
      expect(page.body).toContain("This link has ended");
      expect(page.body).not.toContain("Road trip");
      expect(page.body).not.toContain("<audio");
    };
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);
    expect((await w.x.api.get(`/s/${"A".repeat(22)}`)).statusCode).toBe(404);

    const other = await w.share(w.mixed.id);
    await w.x.api.delete(`/api/shares/${other.id}`, { cookie: w.cookies.sharer });
    await ended("revoked", other);

    w.x.svc.users.disable(w.sharer.id);
    await ended("sharer disabled");
    w.x.opened.sqlite.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(w.sharer.id);
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    w.x.shares.config.maxPlaylistTracks = 0;
    await ended("playlist sharing off");
    w.x.shares.config.maxPlaylistTracks = 200;
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);

    w.x.shares.config.enabled = false;
    await ended("sharing off");
    w.x.shares.config.enabled = true;

    w.x.clock.t += 31 * DAY;
    await ended("expired");
  });

  it("does not end when some songs go away, only when none is left", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const k of [w.a1.keys[0], w.a1.keys[1], w.a1.keys[2]]) {
      w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(k);
    }
    expect((await w.x.api.get(s.path)).statusCode).toBe(200);
    expect((await w.x.api.get(`${s.path}/audio/3`)).statusCode).toBe(200);
    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a2.keys[0]);
    expect((await w.x.api.get(s.path)).statusCode).toBe(410);
  });

  it("serves the cover of the first song that has art, or the placeholder", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const ph = await w.x.api.get(`${s.path}/cover`);
    expect(ph.headers["content-type"]).toContain("image/svg+xml");
    const artDir = join(w.x.artDir, COVER.slice(0, 2));
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, `${COVER}-thumb.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const art = await w.x.api.get(`${s.path}/cover`);
    expect(art.headers["content-type"]).toBe("image/jpeg");
    expect(art.headers["cache-control"]).toBe("private, max-age=300");
    expect(art.headers["x-robots-tag"]).toBe("noindex");
    expect((await w.x.api.get(`${s.path}/cover/0`)).statusCode).toBe(404);
  });
});

describe("the public song clips", () => {
  it("cuts a song on its first request into <id>.<idx>.m4a, and serves it with ranges", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const url = `${s.path}/audio/0`;
    const full = await w.x.api.get(url);
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("audio/mp4");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-disposition"]).toMatch(/^inline;/);
    expect(full.headers["cache-control"]).toBe("private, no-store");
    expect(full.headers["x-robots-tag"]).toBe("noindex");
    expect(full.rawPayload).toEqual(CLIP);
    expect(existsSync(clipFile(w, s.id, 0))).toBe(true);
    expect(existsSync(clipFile(w, s.id, 1))).toBe(false);
    expect(w.fb.built).toHaveLength(1);
    const b = w.fb.built[0] as Built;
    expect([b.startMs, b.endMs]).toEqual([0, 60_000]);
    expect(b.out).toBe(clipFile(w, s.id, 0));
    expect(b.source.kind === "store" ? b.source.key : null).toBe(w.a1.keys[0]);

    const part = await w.x.api.get(url, { headers: { range: "bytes=100-199" } });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 100-199/${CLIP.length}`);
    expect((await w.x.api.get(url, { headers: { range: "bytes=-50" } })).rawPayload.length).toBe(
      50,
    );
    expect(
      (await w.x.api.get(url, { headers: { range: `bytes=${CLIP.length}-` } })).statusCode,
    ).toBe(416);
    const head = await w.x.app.inject({ method: "HEAD", url });
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload.length).toBe(0);
    // served from the cache: still one build
    expect(w.fb.built).toHaveLength(1);
    // each song is read from its own library, from its own start
    expect((await w.x.api.get(`${s.path}/audio/3`)).statusCode).toBe(200);
    const last = w.fb.built[1] as Built;
    expect([last.startMs, last.endMs]).toEqual([0, 60_000]);
    expect(last.source.kind === "store" ? last.source.key : null).toBe(w.a2.keys[0]);
    expect(last.out).toBe(clipFile(w, s.id, 3));
  });

  it("fades out a song cut short, and leaves a whole song unfaded", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const i of [0, 1, 2])
      expect((await w.x.api.get(`${s.path}/audio/${i}`)).statusCode).toBe(200);
    // 180 s cut at 60 s: no fade in at the start of the song, a fade out at the cut
    expect(w.fb.built[0]?.fades).toEqual({ fadeIn: false, fadeOut: true });
    // 30 s and 3 s are whole songs: no fades at all
    expect(w.fb.built[1]?.fades).toEqual({ fadeIn: false, fadeOut: false });
    expect(w.fb.built[2]?.fades).toEqual({ fadeIn: false, fadeOut: false });
    expect(w.fb.built[1]?.endMs).toBe(30_000);
    expect(w.fb.built[2]?.endMs).toBe(3000);
  });

  it("builds a whole song when the cap is raised before the link is made", async () => {
    const w = await setup({ shares: { config: { maxMusicSeconds: 600 } } });
    const s = await w.share(w.mixed.id);
    expect(s.endMs).toBe(180_000 + 30_000 + 3000 + 120_000);
    await w.x.api.get(`${s.path}/audio/0`);
    expect(w.fb.built[0]).toMatchObject({ startMs: 0, endMs: 180_000 });
    expect(w.fb.built[0]?.fades).toEqual({ fadeIn: false, fadeOut: false });
  });

  it("runs one build per (share, song), however many listeners ask", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const asks = await Promise.all([
      w.x.api.get(`${s.path}/audio/0`),
      w.x.api.get(`${s.path}/audio/0`),
      w.x.api.get(`${s.path}/audio/0`, { ip: "10.0.0.9" }),
    ]);
    for (const r of asks) {
      expect(r.statusCode).toBe(503);
      expect(err(r).code).toBe("share_preparing");
      expect(r.headers["retry-after"]).toBe("5");
    }
    expect(w.fb.built).toHaveLength(1);
    // another song of the same link is its own build
    const other = w.x.api.get(`${s.path}/audio/1`);
    release();
    await other;
    await w.x.shares.idle();
    expect(w.fb.built).toHaveLength(2);
    expect((await w.x.api.get(`${s.path}/audio/0`)).statusCode).toBe(200);
    expect(w.fb.built).toHaveLength(2);
    // a second link of the same playlist builds its own
    const s2 = await w.share(w.mixed.id);
    await w.x.api.get(`${s2.path}/audio/0`);
    expect(w.fb.built).toHaveLength(3);
  });

  it("rebuilds a missing file on demand", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    await w.x.api.get(`${s.path}/audio/1`);
    rmSync(clipFile(w, s.id, 1));
    const again = await w.x.api.get(`${s.path}/audio/1`);
    expect(again.statusCode).toBe(200);
    expect(w.fb.built).toHaveLength(2);
  });

  it("answers 404 for an index outside the snapshot, a bad index, and the single-clip path", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const path of [
      "audio/4",
      "audio/99",
      "audio/-1",
      "audio/01x",
      "audio/1.5",
      "audio/99999",
      "audio",
    ]) {
      const r = await w.x.api.get(`${s.path}/${path}`);
      expect(r.statusCode, path).toBe(404);
    }
    expect(w.fb.built).toHaveLength(0);
    // an index path on a clip link is a 404 too
    const clip = ShareOut.parse(
      (await w.create({ kind: "track", id: w.a1.trackIds[1], startMs: 0, endMs: 20_000 })).json(),
    );
    expect((await w.x.api.get(`${clip.path}/audio/0`)).statusCode).toBe(404);
    expect((await w.x.api.get(`${clip.path}/audio`)).statusCode).toBe(200);
  });

  it("answers 404 track_unavailable for a song that went away, and the rest still play", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a1.keys[1]);
    const gone = await w.x.api.get(`${s.path}/audio/1`);
    expect(gone.statusCode).toBe(404);
    expect(err(gone).code).toBe("track_unavailable");
    expect((await w.x.api.get(`${s.path}/audio/0`)).statusCode).toBe(200);
    // the sharer loses access to the second library: that song is unavailable, not the link
    w.x.opened.sqlite
      .prepare("DELETE FROM library_grants WHERE library_id = ? AND user_id = ?")
      .run(w.m2.id, w.sharer.id);
    expect(err(await w.x.api.get(`${s.path}/audio/3`)).code).toBe("track_unavailable");
    expect((await w.x.api.get(`${s.path}/audio/2`)).statusCode).toBe(200);
    // a song deleted outright
    w.x.opened.sqlite
      .prepare("DELETE FROM playlist_tracks WHERE track_id = ?")
      .run(w.a1.trackIds[0]);
    w.x.opened.sqlite.prepare("DELETE FROM tracks WHERE id = ?").run(w.a1.trackIds[0]);
    expect(err(await w.x.api.get(`${s.path}/audio/0`)).code).toBe("track_unavailable");
  });

  it("counts a play on the first request from byte 0 of any song, once per address per 10 minutes", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const plays = () => w.x.shares.byId(s.id)?.playCount;
    await w.x.api.get(`${s.path}/audio/0`, { ip: "10.0.0.1" });
    expect(plays()).toBe(1);
    await w.x.api.get(`${s.path}/audio/1`, { ip: "10.0.0.1" }); // the next song: the same listening
    await w.x.api.get(`${s.path}/audio/0`, { ip: "10.0.0.1", headers: { range: "bytes=0-9" } });
    expect(plays()).toBe(1);
    await w.x.api.get(`${s.path}/audio/1`, { ip: "10.0.0.2", headers: { range: "bytes=500-" } });
    await w.x.app.inject({ method: "HEAD", url: `${s.path}/audio/1`, remoteAddress: "10.0.0.3" });
    expect(plays()).toBe(1);
    await w.x.api.get(`${s.path}/audio/1`, { ip: "10.0.0.2" });
    expect(plays()).toBe(2);
    w.x.clock.t += 10 * 60_000 + 1;
    await w.x.api.get(`${s.path}/audio/2`, { ip: "10.0.0.1" });
    expect(plays()).toBe(3);
    // the page itself is not a play
    await w.x.api.get(s.path, { ip: "10.0.0.7" });
    expect(plays()).toBe(3);
  });

  it("does not serve a listener who was waiting for a build when the link got revoked", async () => {
    const w = await setup({ shares: { waitMs: 2000 } });
    const s = await w.share(w.mixed.id);
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    setTimeout(async () => {
      await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
      release();
    }, 30);
    const r = await w.x.api.get(`${s.path}/audio/0`);
    expect(r.statusCode).toBe(410);
    await w.x.shares.idle();
    expect(existsSync(clipFile(w, s.id, 0))).toBe(false);
  });
});

describe("a playlist link is a snapshot", () => {
  it("ignores renaming, editing and deleting the playlist", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const before = (await w.x.api.get(s.path)).body;
    const patch = await w.x.api.patch(
      `/api/playlists/${w.mixed.id}`,
      { name: "Renamed" },
      { cookie: w.cookies.sharer },
    );
    expect(patch.statusCode, patch.body).toBe(200);
    const add = await w.x.api.post(
      `/api/playlists/${w.mixed.id}/tracks`,
      { trackIds: [w.a1.trackIds[3]] },
      { cookie: w.cookies.sharer },
    );
    expect(add.statusCode, add.body).toBe(200);
    await w.x.api.delete(`/api/playlists/${w.mixed.id}/tracks/${w.a1.trackIds[0]}`, {
      cookie: w.cookies.sharer,
    });
    expect((await w.x.api.get(s.path)).body).toBe(before);
    expect(w.x.shares.tracksOf(s.id)).toHaveLength(4);
    const del = await w.x.api.delete(`/api/playlists/${w.mixed.id}`, { cookie: w.cookies.sharer });
    expect(del.statusCode).toBe(204);
    expect((await w.x.api.get(s.path)).body).toBe(before);
    expect((await w.x.api.get(`${s.path}/audio/0`)).statusCode).toBe(200);
    const one = ShareOut.parse(
      (await w.x.api.get(`/api/shares/${s.id}`, { cookie: w.cookies.sharer })).json(),
    );
    expect(one).toMatchObject({ title: "Road trip", trackCount: 4 });
  });
});

describe("playlist link housekeeping", () => {
  const touch = (path: string) => writeFileSync(path, Buffer.alloc(10));

  it("keeps the song files of a live link, removes those of ended links and orphans", async () => {
    const w = await setup();
    w.x.clock.t = Date.now();
    const live = await w.share(w.mixed.id);
    const revoked = await w.share(w.mixed.id);
    const expired = await w.share(w.mixed.id);
    mkdirSync(w.x.shares.config.dir, { recursive: true });
    for (const s of [live, revoked, expired]) for (const i of [0, 1]) touch(clipFile(w, s.id, i));
    // revoking removes the files at once
    await w.x.api.delete(`/api/shares/${revoked.id}`, { cookie: w.cookies.sharer });
    expect(existsSync(clipFile(w, revoked.id, 0))).toBe(false);
    expect(existsSync(clipFile(w, revoked.id, 1))).toBe(false);
    touch(clipFile(w, revoked.id, 1)); // a straggler
    w.x.opened.sqlite
      .prepare("UPDATE shares SET expires_at = ? WHERE id = ?")
      .run(w.x.clock.t - 1, expired.id);
    const orphan = join(w.x.shares.config.dir, `11111111-2222-3333-4444-555555555555.2.m4a`);
    const oldTmp = join(w.x.shares.config.dir, `${live.id}.0.m4a.abc.tmp`);
    touch(orphan);
    touch(oldTmp);
    const old = new Date(w.x.clock.t - 2 * 3_600_000);
    utimesSync(oldTmp, old, old);
    const r = await w.x.shares.purge();
    expect(existsSync(clipFile(w, live.id, 0))).toBe(true);
    expect(existsSync(clipFile(w, live.id, 1))).toBe(true);
    for (const f of [
      clipFile(w, revoked.id, 1),
      clipFile(w, expired.id, 0),
      clipFile(w, expired.id, 1),
      orphan,
      oldTmp,
    ]) {
      expect(existsSync(f), f).toBe(false);
    }
    expect(r.files).toBe(5);
    expect(readdirSync(w.x.shares.config.dir).sort()).toEqual(
      [`${live.id}.0.m4a`, `${live.id}.1.m4a`].sort(),
    );
  });

  it("removes a song cut for a link revoked meanwhile", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const asking = w.x.api.get(`${s.path}/audio/0`);
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
    release();
    await asking;
    await w.x.shares.idle();
    expect(existsSync(clipFile(w, s.id, 0))).toBe(false);
  });

  it("drops the snapshot rows with the link row, 30 days after it ended", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const n = () =>
      (
        w.x.opened.sqlite
          .prepare("SELECT count(*) AS n FROM share_tracks WHERE share_id = ?")
          .get(s.id) as { n: number }
      ).n;
    expect(n()).toBe(4);
    await w.x.api.delete(`/api/shares/${s.id}`, { cookie: w.cookies.sharer });
    await w.x.shares.purge();
    expect(n()).toBe(4); // rows stay for 30 days
    w.x.clock.t += 31 * DAY;
    expect((await w.x.shares.purge()).rows).toBe(1);
    expect(n()).toBe(0);
  });

  it("marks a song built when it is first cut", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    await w.x.api.get(`${s.path}/audio/1`);
    expect(w.x.shares.tracksOf(s.id).map((r) => r.builtAt !== null)).toEqual([
      false,
      true,
      false,
      false,
    ]);
    // the link row itself is never marked failed or built by song builds
    expect(w.x.shares.byId(s.id)).toMatchObject({
      builtAt: null,
      buildError: null,
      libraryId: null,
    });
  });
});

describe("unavailable songs reveal nothing", () => {
  it("shows a generic row, with no title, artist or length, in the page, the tags and the totals", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    // the first song is deleted outright; the last one's library grant is removed
    w.x.opened.sqlite.prepare("DELETE FROM tracks WHERE id = ?").run(w.a1.trackIds[0]);
    w.x.opened.sqlite
      .prepare("DELETE FROM library_grants WHERE library_id = ? AND user_id = ?")
      .run(w.m2.id, w.sharer.id);
    const r = await w.x.api.get(s.path);
    expect(r.statusCode).toBe(200);
    const html = r.body;
    expect(html.match(/Unavailable song/g)).toHaveLength(2);
    expect(html.match(/<li class="gone">/g)).toHaveLength(2);
    // numbering is stable
    expect(html).toContain('<span class="n">1</span>');
    expect(html).toContain('<span class="n">4</span>');
    for (const secret of ["Alpha", "Beta", "Elsewhere", "alert(1)", "&#60;script&#62;"]) {
      expect(html, secret).not.toContain(secret);
    }
    // the 1:00 lengths of the two unavailable songs are not shown, nor in the total
    expect(html).not.toContain("1:00");
    expect(html).toContain("4 songs · 33 sec");
    expect(html).toContain('<span class="d">0:30</span>');
    expect(html).toContain('og:description" content="4 songs"');
  });
});

describe("access is checked even when the clip is already cached", () => {
  it("answers 404 track_unavailable after the sharer loses the grant", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    expect((await w.x.api.get(`${s.path}/audio/3`)).statusCode).toBe(200);
    expect(existsSync(clipFile(w, s.id, 3))).toBe(true);
    w.x.opened.sqlite
      .prepare("DELETE FROM library_grants WHERE library_id = ? AND user_id = ?")
      .run(w.m2.id, w.sharer.id);
    const r = await w.x.api.get(`${s.path}/audio/3`);
    expect(r.statusCode).toBe(404);
    expect(err(r).code).toBe("track_unavailable");
    expect(existsSync(clipFile(w, s.id, 3))).toBe(true); // still on disk, still not served
  });

  it("answers 404 track_unavailable after the song moves to another library", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    expect((await w.x.api.get(`${s.path}/audio/1`)).statusCode).toBe(200);
    expect(existsSync(clipFile(w, s.id, 1))).toBe(true);
    w.x.opened.sqlite
      .prepare("UPDATE tracks SET library_id = ? WHERE id = ?")
      .run(w.m2.id, w.a1.trackIds[1]);
    const r = await w.x.api.get(`${s.path}/audio/1`);
    expect(r.statusCode).toBe(404);
    expect(err(r).code).toBe("track_unavailable");
  });
});

describe("the build queue is not for anonymous visitors to fill", () => {
  it("lets 22 simultaneous song requests on one link through, and another member's create still works", async () => {
    const w = await setup();
    const big = seedAlbum(w.x, {
      libraryId: w.m1.id,
      title: "Big",
      albumArtist: "Many",
      tracks: Array.from({ length: 22 }, (_, i) => ({ title: `S${i}`, durationMs: 60_000 })),
    });
    const pl = await w.playlist("Big", big.trackIds as string[]);
    const s = await w.share(pl.id);
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const rs = await Promise.all(
      Array.from({ length: 22 }, (_, i) => w.x.api.get(`${s.path}/audio/${i}`, { ip: "10.9.9.9" })),
    );
    for (const r of rs) {
      expect(r.statusCode).toBe(503);
      expect(err(r).code).toBe("share_preparing"); // never share_busy
      expect(r.headers["retry-after"]).toBe("5");
    }
    expect(w.fb.built).toHaveLength(2); // at most 2 songs of one link in flight
    const clip = await w.create(
      { kind: "track", id: w.a1.trackIds[1], startMs: 0, endMs: 20_000 },
      w.cookies.friend,
    );
    expect(clip.statusCode, clip.body).toBe(201);
    release();
    await w.x.shares.idle();
  });

  it("caps the songs in flight over all links, well under the queue size", async () => {
    const w = await setup();
    let release = () => {};
    w.fb.state.hold = new Promise<void>((r) => {
      release = r;
    });
    const links: ShareOut[] = [];
    for (let i = 0; i < 5; i++) links.push(await w.share(w.mixed.id));
    const codes: number[] = [];
    for (const l of links) {
      for (const i of [0, 1]) codes.push((await w.x.api.get(`${l.path}/audio/${i}`)).statusCode);
    }
    expect(codes.every((c) => c === 503)).toBe(true);
    expect(w.x.shares.builder.queue.size).toBeLessThanOrEqual(6);
    // a member's clip rebuild or create still has room
    expect(w.x.shares.builder.accepts("new-clip")).toBe(true);
    release();
    await w.x.shares.idle();
  });
});

describe("the clip cache budget", () => {
  const fileAt = (w: W, id: string, idx: number, size: number, ageMs: number) => {
    const f = clipFile(w, id, idx);
    mkdirSync(w.x.shares.config.dir, { recursive: true });
    writeFileSync(f, Buffer.alloc(size, 1));
    const t = new Date(Date.now() - ageMs);
    utimesSync(f, t, t);
    return f;
  };

  it("evicts the least recently used files first, down to the budget", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const hour = 3_600_000;
    const f = [0, 1, 2, 3].map((i) => fileAt(w, s.id, i, 400, (i + 1) * hour));
    // idx 3 is the oldest, then 2, 1, 0. Room for 1100 of the 1600 bytes: the two oldest go.
    w.x.shares.config.cacheMaxMb = 1100 / 1048576;
    await w.x.shares.purge();
    expect(f.map((x) => existsSync(x))).toEqual([true, true, false, false]);
    w.x.shares.config.cacheMaxMb = 400 / 1048576;
    await w.x.shares.purge();
    expect(f.map((x) => existsSync(x))).toEqual([true, false, false, false]);
  });

  it("keeps a file used in the last minutes, and a fitting folder alone", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const old = fileAt(w, s.id, 0, 400, 3_600_000);
    const fresh = fileAt(w, s.id, 1, 400, 1000);
    w.x.shares.config.cacheMaxMb = 1 / 1048576; // far under: only what may be evicted goes
    await w.x.shares.purge();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    w.x.shares.config.cacheMaxMb = 4096;
    const again = fileAt(w, s.id, 0, 400, 3_600_000);
    await w.x.shares.purge();
    expect(existsSync(again)).toBe(true);
  });

  it("deletes a clip nobody has played for the idle days, even with room to spare", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const day = 86_400_000;
    const stale = fileAt(w, s.id, 0, 400, 8 * day);
    const recent = fileAt(w, s.id, 1, 400, 6 * day);
    await w.x.shares.purge();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    // a longer rule keeps an 8-day-old clip; 0 turns the rule off
    w.x.shares.config.cacheIdleDays = 30;
    const kept = fileAt(w, s.id, 0, 400, 8 * day);
    await w.x.shares.purge();
    expect(existsSync(kept)).toBe(true);
    w.x.shares.config.cacheIdleDays = 0;
    const old = fileAt(w, s.id, 2, 400, 300 * day);
    await w.x.shares.purge();
    expect(existsSync(old)).toBe(true);
  });

  it("makes room before a build, and the new clip is there for the request that waited", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const a = fileAt(w, s.id, 1, 400, 2 * 3_600_000);
    const b = fileAt(w, s.id, 2, 400, 3_600_000);
    w.x.shares.config.cacheMaxMb = 1000 / 1048576; // the new clip (estimated 1 MB) cannot fit with them
    const r = await w.x.api.get(`${s.path}/audio/0`);
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload).toEqual(CLIP);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(clipFile(w, s.id, 0))).toBe(true);
  });

  it("marks a file as used when it is served, without changing its mtime", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const f = fileAt(w, s.id, 1, 20_000, 3_600_000);
    const before = statSync(f);
    expect((await w.x.api.get(`${s.path}/audio/1`)).statusCode).toBe(200);
    const after = statSync(f);
    expect(Date.now() - after.atimeMs).toBeLessThan(10_000);
    expect(Math.abs(after.mtimeMs - before.mtimeMs)).toBeLessThan(1);
  });
});

describe("the hourly purge drops song files that are no longer wanted", () => {
  const touch = (w: W, id: string, i: number) => {
    mkdirSync(w.x.shares.config.dir, { recursive: true });
    writeFileSync(clipFile(w, id, i), Buffer.alloc(10));
  };

  it("deletes files of songs that became unavailable and keeps the others", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const i of [0, 1, 2, 3]) touch(w, s.id, i);
    w.x.opened.sqlite.prepare("UPDATE files SET missing_since = 1 WHERE key = ?").run(w.a1.keys[1]);
    w.x.opened.sqlite
      .prepare("DELETE FROM library_grants WHERE library_id = ? AND user_id = ?")
      .run(w.m2.id, w.sharer.id);
    await w.x.shares.purge();
    expect([0, 1, 2, 3].map((i) => existsSync(clipFile(w, s.id, i)))).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it("deletes every song file when the sharer is disabled", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const i of [0, 2]) touch(w, s.id, i);
    w.x.svc.users.disable(w.sharer.id);
    await w.x.shares.purge();
    expect(readdirSync(w.x.shares.config.dir)).toEqual([]);
  });

  it("deletes every song file when playlist sharing is off", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    for (const i of [0, 2]) touch(w, s.id, i);
    w.x.shares.config.maxPlaylistTracks = 0;
    await w.x.shares.purge();
    expect(readdirSync(w.x.shares.config.dir)).toEqual([]);
  });
});

describe("song requests look up one song, not the whole playlist", () => {
  it("serves a song and its Range requests without resolving every track", async () => {
    const w = await setup();
    const s = await w.share(w.mixed.id);
    const spy = vi.spyOn(w.x.shares, "publicTracks");
    const first = await w.x.api.get(`${s.path}/audio/1`);
    expect(first.statusCode).toBe(200);
    const ranged = await w.x.api.get(`${s.path}/audio/1`, { headers: { range: "bytes=0-9" } });
    expect(ranged.statusCode).toBe(206);
    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) expect(call[1]).toHaveLength(1);
    spy.mockRestore();
  });
});
