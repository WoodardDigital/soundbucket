import { randomUUID } from "node:crypto";
import { RadioResponse, type TrackSummary } from "@soundbucket/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRadioService,
  decodeSession,
  encodeSession,
  jaccard,
  ownCoPlaySql,
  pickDiverse,
  profileOf,
  RADIO_WEIGHTS,
  type Scored,
  type Signals,
  scoreOf,
  serverCoPlaySql,
  type TrackMeta,
} from "../../src/music/radio.js";
import { mulberry32 } from "../../src/music/rng.js";
import { createMusicService } from "../../src/music/service.js";
import {
  album,
  DAY,
  like,
  MIN,
  type PersonalWorld,
  personalWorld,
  play,
  scopeOf,
} from "../helpers/personal-world.js";

// Radio scoring draws a jitter value per candidate and breaks ties by id. Random UUIDs made a
// "this track is not boosted" check depend on which ids a run happened to get, so give every row a
// predictable id: the same seeds then always give the same radio.
vi.mock("node:crypto", async (orig) => {
  const real = await orig<typeof import("node:crypto")>();
  let n = 0;
  return {
    ...real,
    randomUUID: () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`,
  };
});

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

const tracksOf = (n: number, genre: string, prefix: string, extra: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => ({ title: `${prefix}${i}`, genres: [genre], ...extra }));

async function setup(opts: Parameters<typeof personalWorld>[0] = {}) {
  w = await personalWorld(opts);
  const { env, lib, other } = w;
  const rock = ["A", "B", "C"].map((x, i) =>
    album(env, {
      libraryId: lib.id,
      title: `Rock ${x}`,
      albumArtist: `Rocker ${x}`,
      year: 1990 + i,
      tracks: tracksOf(6, "Rock", `${x.toLowerCase()}r`),
    }),
  );
  const jazz = [1, 2].map((i) =>
    album(env, {
      libraryId: lib.id,
      title: `Jazz ${i}`,
      albumArtist: `Jazzer ${i}`,
      year: 1960 + i,
      tracks: tracksOf(6, "Jazz", `j${i}t`),
    }),
  );
  const pop = album(env, {
    libraryId: lib.id,
    title: "Pop",
    albumArtist: "Popper",
    year: 2015,
    tracks: Array.from({ length: 30 }, (_, i) => ({
      title: `p${i}`,
      genres: ["Pop"],
      artists: [`Pop Artist ${i % 10}`],
    })),
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret Rock",
    albumArtist: "Rocker A", // same artist name as in the main library
    prefix: "tunes/",
    year: 1991,
    tracks: tracksOf(6, "Rock", "secret"),
  });
  const ghost = album(env, {
    libraryId: lib.id,
    title: "Ghost",
    albumArtist: "Rocker A",
    tracks: [{ title: "ghost", genres: ["Rock"], missing: true }],
  });
  const t0 = env.clock.t;
  const api = env.api;
  const radio = (body: unknown, cookie = w?.u("a").cookie) =>
    api.post("/api/music/radio", body, { cookie });
  const ok = async (body: unknown, cookie = w?.u("a").cookie) => {
    const res = await radio(body, cookie);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    return RadioResponse.parse(res.json());
  };
  const genreId = (name: string, libraryId = lib.id) =>
    (
      env.opened.sqlite
        .prepare("SELECT id FROM genres WHERE library_id = ? AND norm_name = ?")
        .get(libraryId, name.toLowerCase()) as { id: string }
    ).id;
  const artistId = (name: string, libraryId = lib.id) =>
    (
      env.opened.sqlite
        .prepare("SELECT id FROM artists WHERE library_id = ? AND norm_name = ?")
        .get(libraryId, name.toLowerCase()) as { id: string }
    ).id;
  const titleOf = (ids: string[]) =>
    ids.map(
      (i) =>
        (
          env.opened.sqlite.prepare("SELECT title FROM tracks WHERE id = ?").get(i) as {
            title: string;
          }
        ).title,
    );
  const service = (seed: number, userScope = scopeOf(lib.id)) => {
    const music = createMusicService({ db: env.opened.db });
    return {
      scope: userScope,
      svc: createRadioService({
        db: env.opened.db,
        music,
        now: () => env.clock.t,
        rng: mulberry32(seed),
      }),
    };
  };
  return {
    ...w,
    rock,
    jazz,
    pop,
    secret,
    ghost,
    t0,
    radio,
    ok,
    genreId,
    artistId,
    titleOf,
    service,
  };
}

const ids = (r: RadioResponse) => r.tracks.map((t) => t.id);

describe("radio scoring (pure)", () => {
  const meta = (id: string, over: Partial<TrackMeta> = {}): TrackMeta => ({
    id,
    albumId: `alb-${id}`,
    artists: [`art-${id}`],
    primary: `art-${id}`,
    genres: [],
    year: null,
    ...over,
  });
  const none: Signals = {
    ownSessions: new Map(),
    serverMembers: new Map(),
    liked: new Set(),
    recent: new Set(),
  };

  it("weights each signal as documented", () => {
    const seed = profileOf([meta("s", { artists: ["x"], genres: ["rock", "pop"], year: 1990 })]);
    expect(jaccard(new Set(["rock"]), new Set(["rock", "pop"]))).toBe(0.5);
    expect(jaccard(new Set(), new Set())).toBe(0);
    const s = (c: TrackMeta, sig = none, jitter = 0) => scoreOf(c, seed, sig, jitter);
    expect(s(meta("c"))).toBe(0);
    expect(s(meta("c", { artists: ["x"] }))).toBe(RADIO_WEIGHTS.sameArtist);
    expect(s(meta("c", { genres: ["rock", "pop"] }))).toBe(RADIO_WEIGHTS.genreJaccard);
    expect(s(meta("c", { genres: ["rock"] }))).toBe(RADIO_WEIGHTS.genreJaccard * 0.5);
    expect(s(meta("c", { year: 1995 }))).toBe(RADIO_WEIGHTS.yearNear);
    expect(s(meta("c", { year: 1996 }))).toBe(0);
    expect(s(meta("c", { year: 1985 }))).toBe(RADIO_WEIGHTS.yearNear);
    expect(s(meta("c"), { ...none, ownSessions: new Map([["c", 1]]) })).toBe(2);
    expect(s(meta("c"), { ...none, ownSessions: new Map([["c", 9]]) })).toBe(6); // capped
    expect(s(meta("c"), { ...none, serverMembers: new Map([["c", 3]]) })).toBe(3);
    expect(s(meta("c"), { ...none, serverMembers: new Map([["c", 40]]) })).toBe(4); // capped
    expect(s(meta("c"), { ...none, liked: new Set(["c"]) })).toBe(1.5);
    expect(s(meta("c"), { ...none, recent: new Set(["c"]) })).toBe(-3);
    expect(s(meta("c"), none, 0.75)).toBe(0.75);
    expect(
      profileOf([meta("a", { year: 2000 }), meta("b", { year: 1990 }), meta("c", { year: 1980 })])
        .medianYear,
    ).toBe(1990);
  });

  it("picks greedily with at most 2 per artist in any 10 and never the same album twice in a row", () => {
    const pool: Scored[] = [];
    for (let i = 0; i < 30; i++)
      pool.push({
        meta: meta(`big${i}`, { primary: "big", albumId: `bigalb${i % 2}` }),
        score: 100 - i,
      });
    for (let i = 0; i < 30; i++)
      pool.push({ meta: meta(`o${i}`, { primary: `other${i}` }), score: 10 - i * 0.1 });
    const out = pickDiverse(pool, 20);
    expect(out).toHaveLength(20);
    for (let i = 0; i + 10 <= out.length; i++) {
      const win = out.slice(i, i + 10).filter((p) => p.meta.primary === "big").length;
      expect(win).toBeLessThanOrEqual(2);
    }
    for (let i = 1; i < out.length; i++)
      expect(out[i]?.meta.albumId).not.toBe(out[i - 1]?.meta.albumId);
    expect(out[0]?.meta.id).toBe("big0"); // best score first
    // History spans batches
    const next = pickDiverse(
      pool.filter((p) => !out.includes(p)),
      5,
      out.map((o) => o.meta),
    );
    const all = [...out, ...next];
    for (let i = 0; i + 10 <= all.length; i++)
      expect(
        all.slice(i, i + 10).filter((p) => p.meta.primary === "big").length,
      ).toBeLessThanOrEqual(2);
  });

  it("round-trips the session token and ignores garbage", () => {
    expect(decodeSession(encodeSession({ seed: 42, batch: 3 }))).toEqual({ seed: 42, batch: 3 });
    for (const bad of [
      undefined,
      "",
      "!!!",
      "e30",
      Buffer.from("[1]").toString("base64url"),
      Buffer.from('["a",1]').toString("base64url"),
      Buffer.from("[-1,1]").toString("base64url"),
    ])
      expect(decodeSession(bad)).toBeNull();
  });
});

describe("radio", () => {
  it("is deterministic under a seeded RNG, for each seed type", async () => {
    const s = await setup();
    const rockTrack = s.rock[0]?.trackIds[0] as string;
    const seeds = [
      { type: "track", id: rockTrack },
      { type: "album", id: s.jazz[0]?.albumId },
      { type: "artist", id: s.artistId("Rocker B") },
      { type: "genre", id: s.genreId("Pop") },
      { type: "liked" },
      { type: "tracks", ids: [rockTrack, s.jazz[1]?.trackIds[0] as string] },
    ] as const;
    like(s.env, s.u("a").id, rockTrack, 1);
    for (const seed of seeds) {
      const a = s.service(11);
      const b = s.service(11);
      const c = s.service(12);
      const body = { seed: seed as never, limit: 15 };
      const r1 = a.svc.next(s.u("a").id, a.scope, body);
      const r2 = b.svc.next(s.u("a").id, b.scope, body);
      const r3 = c.svc.next(s.u("a").id, c.scope, body);
      expect(r2, seed.type).toEqual(r1);
      expect(r1.tracks.length, seed.type).toBeGreaterThan(0);
      expect(r3.session).not.toBe(r1.session);
    }
    // The session token pins the mix: the same token gives the same batch whatever the RNG.
    const x = s.service(1);
    const y = s.service(99);
    const first = x.svc.next(s.u("a").id, x.scope, {
      seed: { type: "track", id: rockTrack },
      limit: 10,
    });
    const again1 = x.svc.next(s.u("a").id, x.scope, {
      seed: { type: "track", id: rockTrack },
      limit: 10,
      session: first.session,
    });
    const again2 = y.svc.next(s.u("a").id, y.scope, {
      seed: { type: "track", id: rockTrack },
      limit: 10,
      session: first.session,
    });
    expect(again2).toEqual(again1);
    expect(again1.session).not.toBe(first.session);
  });

  it("seeds from a track, album, artist, genre, liked songs and a list of tracks", async () => {
    const s = await setup();
    const a = s.u("a").id;
    const rockTrack = s.rock[0]?.trackIds[0] as string;
    const rockSet = new Set(s.rock.flatMap((r) => r.trackIds));
    const jazzSet = new Set(s.jazz.flatMap((r) => r.trackIds));
    // track: never the seed, same-genre music first
    const t = await s.ok({ seed: { type: "track", id: rockTrack }, limit: 12 });
    expect(t.seedTitle).toBe("ar0");
    expect(ids(t)).not.toContain(rockTrack);
    expect(t.tracks).toHaveLength(12);
    expect(ids(t).filter((i) => rockSet.has(i)).length).toBeGreaterThanOrEqual(6); // 3 artists x 2 per window of 10
    // album: none of the album's own tracks, similar genre
    const al = await s.ok({ seed: { type: "album", id: s.jazz[0]?.albumId }, limit: 6 });
    expect(al.seedTitle).toBe("Jazz 1");
    for (const i of s.jazz[0]?.trackIds ?? []) expect(ids(al)).not.toContain(i);
    expect(jazzSet.has(ids(al)[0] as string)).toBe(true);
    expect(ids(al).filter((i) => jazzSet.has(i)).length).toBeGreaterThanOrEqual(2);
    // artist: seed tracks are the artist's (top by plays), results lean to the artist's genre
    play(s.env, a, s.rock[1]?.trackIds[2] as string, s.t0 - 10 * DAY);
    const ar = await s.ok({ seed: { type: "artist", id: s.artistId("Rocker B") }, limit: 8 });
    expect(ar.seedTitle).toBe("Rocker B");
    expect(ids(ar).filter((i) => rockSet.has(i)).length).toBeGreaterThanOrEqual(4);
    // genre
    const ge = await s.ok({ seed: { type: "genre", id: s.genreId("Jazz") }, limit: 8 });
    expect(ge.seedTitle).toBe("Jazz");
    expect(ids(ge).filter((i) => jazzSet.has(i)).length).toBeGreaterThanOrEqual(4);
    // liked: leans to the genre of what is liked; with nothing liked it still plays something
    expect((await s.ok({ seed: { type: "liked" }, limit: 5 })).tracks).toHaveLength(5);
    for (const i of s.jazz[1]?.trackIds.slice(0, 3) ?? []) like(s.env, a, i, 5);
    const li = await s.ok({ seed: { type: "liked" }, limit: 6 });
    expect(li.seedTitle).toBe("Liked Songs");
    expect(ids(li).filter((i) => jazzSet.has(i)).length).toBeGreaterThanOrEqual(3);
    // tracks
    const tr = await s.ok({
      seed: { type: "tracks", ids: [rockTrack, s.rock[1]?.trackIds[0], "nope"] },
      limit: 5,
    });
    expect(ids(tr).filter((i) => rockSet.has(i)).length).toBeGreaterThanOrEqual(4);
    expect(ids(tr)).not.toContain(rockTrack);
    // errors
    const bad = async (seed: unknown, status: number, cookie?: string) =>
      expect((await s.radio({ seed }, cookie)).statusCode, JSON.stringify(seed)).toBe(status);
    await bad({ type: "track", id: "nope" }, 404);
    await bad({ type: "track" }, 400);
    await bad({ type: "album", id: "nope" }, 404);
    await bad({ type: "artist", id: "nope" }, 404);
    await bad({ type: "genre", id: "nope" }, 404);
    await bad({ type: "tracks", ids: ["nope"] }, 404);
    await bad({ type: "tracks", ids: Array(11).fill("x") }, 400);
    await bad({ type: "mood" }, 400);
    await bad({ type: "track", id: s.ghost.trackIds[0] }, 404); // missing file
    await bad({ type: "track", id: s.secret.trackIds[0] }, 404); // other library
    await bad({ type: "genre", id: s.genreId("Rock", s.other.id) }, 404);
    await bad({ type: "artist", id: s.artistId("Rocker A", s.other.id) }, 404);
    expect((await s.radio({ seed: { type: "liked" } }, "")).statusCode).toBe(401);
  });

  it("validates limit, exclude and session; the session token continues the mix", async () => {
    const s = await setup();
    const seed = { type: "track", id: s.rock[0]?.trackIds[0] };
    expect((await s.radio({ seed, limit: 0 })).statusCode).toBe(400);
    expect((await s.radio({ seed, limit: 51 })).statusCode).toBe(400);
    expect((await s.radio({ seed, exclude: Array(1001).fill("x") })).statusCode).toBe(400);
    expect((await s.radio({ seed, limit: 50 })).statusCode).toBe(200);
    expect((await s.ok({ seed })).tracks).toHaveLength(25); // default limit
    const first = await s.ok({ seed, limit: 6 });
    const next = await s.ok({ seed, limit: 6, session: first.session, exclude: ids(first) });
    expect(next.session).not.toBe(first.session);
    expect(ids(next).filter((i) => ids(first).includes(i))).toEqual([]);
    expect((await s.ok({ seed, limit: 6, session: "not-a-token" })).tracks).toHaveLength(6);
    // the token carries nothing but two numbers
    expect(JSON.parse(Buffer.from(first.session, "base64url").toString())).toHaveLength(2);
  });

  it("honours exclude, and starts over rather than going silent", async () => {
    const s = await setup();
    const seed = { type: "track", id: s.rock[0]?.trackIds[0] };
    const first = await s.ok({ seed, limit: 10 });
    const ex = ids(first);
    const second = await s.ok({ seed, limit: 10, exclude: ex });
    expect(ids(second).filter((i) => ex.includes(i))).toEqual([]);
    expect(second.tracks).toHaveLength(10);
    // Excluding every other reachable track leaves nothing new: the exclusion is dropped.
    const all = s.env.opened.sqlite
      .prepare(
        "SELECT t.id FROM tracks t JOIN files f ON f.id = t.file_id WHERE t.library_id = ? AND f.missing_since IS NULL",
      )
      .all(s.lib.id) as { id: string }[];
    const everything = all.map((r) => r.id).filter((i) => i !== seed.id);
    const over = await s.ok({ seed, limit: 5, exclude: everything.slice(0, 1000) });
    expect(over.tracks.length).toBeGreaterThan(0);
    expect(ids(over)).not.toContain(seed.id);
  });

  it("keeps variety: at most 2 per artist in any 10, no same album back to back", async () => {
    const s = await setup();
    // One artist with a lot of near-identical tracks must not take over.
    album(s.env, {
      libraryId: s.lib.id,
      title: "Rock Prolific",
      albumArtist: "Rocker A",
      year: 1990,
      tracks: tracksOf(25, "Rock", "prolific"),
    });
    const r = await s.ok({ seed: { type: "track", id: s.rock[0]?.trackIds[0] }, limit: 40 });
    const tracks = r.tracks;
    const primary = (t: TrackSummary) => t.artists[0]?.id;
    for (let i = 0; i + 10 <= tracks.length; i++) {
      const win = tracks.slice(i, i + 10);
      const counts = new Map<string | undefined, number>();
      for (const t of win) counts.set(primary(t), (counts.get(primary(t)) ?? 0) + 1);
      for (const [, n] of counts) expect(n).toBeLessThanOrEqual(2);
    }
    for (let i = 1; i < tracks.length; i++)
      expect(tracks[i]?.albumId).not.toBe(tracks[i - 1]?.albumId);
    expect(new Set(ids(r)).size).toBe(ids(r).length);
  });

  it("penalises music played in the last 24 h and favours liked songs", async () => {
    const s = await setup();
    const seed = { type: "tracks", ids: [s.rock[0]?.trackIds[0]] };
    const rockOther = s.rock[1]?.trackIds ?? [];
    for (const i of rockOther.slice(0, 5)) play(s.env, s.u("a").id, i, s.t0 - 2 * 3600_000);
    for (const i of s.rock[2]?.trackIds.slice(0, 5) ?? []) like(s.env, s.u("a").id, i, 5);
    const r = await s.ok({ seed, limit: 6 });
    const got = ids(r);
    expect(got.filter((i) => s.rock[2]?.trackIds.includes(i)).length).toBeGreaterThanOrEqual(2);
    expect(got.filter((i) => rockOther.slice(0, 5).includes(i)).length).toBeLessThanOrEqual(1);
  });

  it("falls back to genre, then the whole library, so a tiny library still plays (and never the seed)", async () => {
    const s = await setup();
    // 12 jazz tracks only: a batch of 25 is filled from the rest of the scoped library.
    const r = await s.ok({ seed: { type: "album", id: s.jazz[0]?.albumId }, limit: 25 });
    expect(r.tracks).toHaveLength(25);
    expect(new Set(ids(r)).size).toBe(25);
    for (const i of s.jazz[0]?.trackIds ?? []) expect(ids(r)).not.toContain(i);
    // A library of three tracks.
    await w?.env.cleanup();
    const t = await personalWorld();
    w = t;
    const mini = album(t.env, {
      libraryId: t.lib.id,
      title: "Mini",
      albumArtist: "Solo",
      tracks: [{ title: "m1" }, { title: "m2" }, { title: "m3" }],
    });
    const call = (id: string) =>
      t.env.api.post(
        "/api/music/radio",
        { seed: { type: "track", id } },
        { cookie: t.u("a").cookie },
      );
    const res = RadioResponse.parse((await call(mini.trackIds[0] as string)).json());
    expect(ids(res).sort()).toEqual([mini.trackIds[1], mini.trackIds[2]].sort());
    // One track: nothing else to play, still a clean answer.
    const one = album(t.env, {
      libraryId: t.other.id,
      title: "One",
      albumArtist: "One",
      prefix: "tunes/",
      tracks: [{ title: "only" }],
    });
    t.env.svc.libraries.setGrant({ libraryId: t.other.id, userId: t.u("e").id, role: "listener" });
    t.env.svc.libraries.removeGrant(t.lib.id, t.u("e").id);
    const solo = await t.env.api.post(
      "/api/music/radio",
      { seed: { type: "track", id: one.trackIds[0] } },
      { cookie: t.u("e").cookie },
    );
    expect(solo.statusCode).toBe(200);
    expect(RadioResponse.parse(solo.json()).tracks).toEqual([]);
  });

  describe("co-listening", () => {
    // Seed S (jazz) and an otherwise unrelated pop track C played together by `n` members.
    async function scenario(members: number) {
      const s = await setup();
      const S = s.jazz[0]?.trackIds[0] as string;
      const C = s.pop.trackIds[7] as string;
      const names = ["a", "b", "c", "d", "e"].slice(0, members);
      let at = s.t0 - 30 * DAY;
      for (const n of names) {
        play(s.env, s.u(n).id, S, at);
        play(s.env, s.u(n).id, C, at + 10 * MIN);
        at += 3 * DAY;
      }
      return { ...s, S, C };
    }
    const since = (t0: number) => t0 - 365 * DAY;

    it("counts a server-wide pair only when at least 3 different members played both in one session", async () => {
      for (const [members, expected] of [
        [2, 0],
        [3, 1],
        [5, 1],
      ] as const) {
        const s = await scenario(members);
        const rows = s.env.opened.db.all<{ id: string; m: number }>(
          serverCoPlaySql([s.S], since(s.t0)),
        );
        expect(rows.length, `${members} members`).toBe(expected);
        if (expected) expect(rows[0]).toMatchObject({ id: s.C, m: members });
        await s.env.cleanup();
        w = undefined;
      }
    });

    it("ignores pairs played more than 30 minutes apart, and plays older than a year", async () => {
      const s = await setup();
      const S = s.jazz[0]?.trackIds[0] as string;
      const C = s.pop.trackIds[1] as string;
      const D = s.pop.trackIds[2] as string;
      for (const n of ["a", "b", "c"]) {
        play(s.env, s.u(n).id, S, s.t0 - 10 * DAY);
        play(s.env, s.u(n).id, C, s.t0 - 10 * DAY + 31 * MIN); // too far apart
        play(s.env, s.u(n).id, S, s.t0 - 400 * DAY);
        play(s.env, s.u(n).id, D, s.t0 - 400 * DAY + MIN); // too old
      }
      expect(s.env.opened.db.all(serverCoPlaySql([S], since(s.t0)))).toEqual([]);
    });

    it("lets 3 members move a pair up the radio but not 2", async () => {
      // A radio can pull an unrelated track in as filler, so "C is absent" cannot tell "not boosted"
      // from "not picked". Instead compare with a server where nobody played the pair: with 2 members
      // the list must be exactly the same for every seed (the pair changes nothing), with 3 it must
      // differ and carry C. Titles are compared because ids differ between the servers.
      const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
      const runs = async (members: number) => {
        const s = await scenario(members);
        const out = SEEDS.map((seed) => {
          const svc = s.service(seed);
          // Member `e` took part in none of these cases, so only the aggregate counts.
          const r = svc.svc.next(s.u("e").id, svc.scope, {
            seed: { type: "track", id: s.S },
            limit: 8,
          });
          return { titles: r.tracks.map((t) => t.title), hasC: ids({ ...r }).includes(s.C) };
        });
        await s.env.cleanup();
        w = undefined;
        return { out };
      };
      const none = await runs(0);
      const two = await runs(2);
      const three = await runs(3);
      SEEDS.forEach((seed, i) => {
        expect(two.out[i]?.titles, `2 members, rng ${seed}`).toEqual(none.out[i]?.titles);
        expect(three.out[i]?.hasC, `3 members, rng ${seed}`).toBe(true);
        expect(three.out[i]?.titles, `3 members, rng ${seed}`).not.toEqual(none.out[i]?.titles);
      });
    });

    it("a member's own sessions count for that member only (+2 per session), chained by 30-minute gaps", async () => {
      const s = await setup();
      const S = s.jazz[0]?.trackIds[0] as string;
      const [C, X, D] = [s.pop.trackIds[3], s.pop.trackIds[4], s.pop.trackIds[5]] as [
        string,
        string,
        string,
      ];
      const a = s.u("a").id;
      play(s.env, a, S, s.t0 - 5 * DAY);
      play(s.env, a, X, s.t0 - 5 * DAY + 20 * MIN);
      play(s.env, a, C, s.t0 - 5 * DAY + 45 * MIN); // chained through X (gaps 20 and 25 minutes)
      play(s.env, a, D, s.t0 - 5 * DAY + 200 * MIN); // a new session
      const rows = s.env.opened.db.all<{ id: string; n: number }>(
        ownCoPlaySql(a, [S], since(s.t0)),
      );
      expect(rows.map((r) => r.id).sort()).toEqual([C, X].sort());
      expect(rows.every((r) => r.n === 1)).toBe(true);
      // Only member a's own history feeds a's radio.
      for (const seedNo of [1, 2, 3]) {
        const svc = s.service(seedNo);
        const forA = svc.svc.next(a, svc.scope, { seed: { type: "track", id: S }, limit: 8 });
        const forB = svc.svc.next(s.u("b").id, svc.scope, {
          seed: { type: "track", id: S },
          limit: 8,
        });
        expect(ids({ ...forA })).toEqual(expect.arrayContaining([C, X]));
        expect(ids({ ...forB }).includes(C) && ids({ ...forB }).includes(X)).toBe(false);
      }
    });
  });

  it("never returns anything from a library the member cannot reach, co-play included (HARD RULE 1)", async () => {
    const s = await setup();
    const S = s.rock[0]?.trackIds[0] as string;
    // Three members played the in-library seed together with every secret track, and liked them.
    for (const [i, n] of ["a", "b", "c"].entries()) {
      for (const sec of s.secret.trackIds) {
        play(s.env, s.u(n).id, S, s.t0 - (20 + i) * DAY);
        play(s.env, s.u(n).id, sec, s.t0 - (20 + i) * DAY + MIN);
      }
    }
    for (const sec of s.secret.trackIds) like(s.env, s.u("a").id, sec, 7);
    const secretIds = new Set(s.secret.trackIds);
    for (const seed of [
      { type: "track", id: S },
      { type: "liked" },
      { type: "genre", id: s.genreId("Rock") },
      { type: "artist", id: s.artistId("Rocker A") },
      { type: "album", id: s.rock[0]?.albumId },
    ]) {
      for (const limit of [5, 50]) {
        const res = await s.radio({ seed, limit });
        expect(res.statusCode).toBe(200);
        const text = JSON.stringify(res.json());
        for (const id of secretIds) expect(text).not.toContain(id);
        expect(text).not.toContain("Secret Rock");
        expect(text).not.toContain("secret0");
        for (const t of res.json().tracks) expect(t.libraryId).toBe(s.lib.id);
      }
    }
    // The aggregate itself does not see through scope either: the pair exists in SQL but is dropped at load.
    const out = await s.env.api.post(
      "/api/music/radio",
      { seed: { type: "track", id: s.secret.trackIds[0] } },
      { cookie: s.outsider.cookie },
    );
    expect(out.statusCode).toBe(200);
    const outText = JSON.stringify(out.json());
    expect(outText).not.toContain(s.lib.id);
    for (const id of s.rock.flatMap((r) => r.trackIds)) expect(outText).not.toContain(id);
    // and a seed in a library the member lost is a 404
    expect((await s.radio({ seed: { type: "track", id: s.secret.trackIds[0] } })).statusCode).toBe(
      404,
    );
  });

  it("is rate limited to 30 per member per minute", async () => {
    const s = await setup();
    const seed = { type: "track", id: s.rock[0]?.trackIds[0] };
    for (let i = 0; i < 30; i++) {
      const r = await s.radio({ seed, limit: 1 });
      expect(r.statusCode, `request ${i + 1}`).toBe(200);
    }
    const blocked = await s.radio({ seed, limit: 1 });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
    // Another member has their own budget.
    expect((await s.radio({ seed, limit: 1 }, s.u("b").cookie)).statusCode).toBe(200);
    s.env.clock.t += 61_000;
    expect((await s.radio({ seed, limit: 1 })).statusCode).toBe(200);
  });

  it("counts requests and candidates in its metrics", async () => {
    const s = await setup();
    await s.ok({ seed: { type: "track", id: s.rock[0]?.trackIds[0] } });
    await s.ok({ seed: { type: "liked" } });
    const text = await s.env.metrics.registry.metrics();
    expect(text).toContain('sb_radio_requests_total{seed="track"} 1');
    expect(text).toContain('sb_radio_requests_total{seed="liked"} 1');
    expect(text).toMatch(/sb_radio_seconds_count 2/);
    expect(text).toMatch(/sb_radio_candidates_count 2/);
    void randomUUID;
  });
});
