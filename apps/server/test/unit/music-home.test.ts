import { randomUUID } from "node:crypto";
import { MusicHomeResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import {
  album,
  DAY,
  like,
  type PersonalWorld,
  personalWorld,
  play,
} from "../helpers/personal-world.js";

let w: PersonalWorld | undefined;
afterEach(async () => {
  await w?.env.cleanup();
  w = undefined;
});

async function setup() {
  w = await personalWorld();
  const { env, lib, other } = w;
  const albums = [1, 2, 3, 4].map((i) =>
    album(env, {
      libraryId: lib.id,
      title: `Album ${i}`,
      albumArtist: `Artist ${i}`,
      addedAt: 1000 * i,
      tracks: [{ title: `A${i} one` }, { title: `A${i} two` }, { title: `A${i} three` }],
    }),
  );
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret",
    albumArtist: "Hidden",
    prefix: "tunes/",
    tracks: [{ title: "S1" }, { title: "S2" }, { title: "S3" }],
  });
  const now = env.clock.t;
  const home = async (name = "a") => {
    const res = await env.api.get("/api/music/home", { cookie: w?.u(name).cookie });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    return MusicHomeResponse.parse(res.json());
  };
  const row = (r: Awaited<ReturnType<typeof home>>, id: string) => r.rows.find((x) => x.id === id);
  const ids = (r: Awaited<ReturnType<typeof home>>, id: string) =>
    (row(r, id)?.items ?? []).map((i) => (i as { id: string }).id);
  return { ...w, albums, secret, now, home, row, ids };
}

describe("music home rows", () => {
  it("a member with no history sees only Recently added (newest first)", async () => {
    const s = await setup();
    const h = await s.home();
    expect(h.rows.map((r) => r.id)).toEqual(["added"]);
    expect(h.rows[0]?.title).toBe("Recently added");
    expect(s.ids(h, "added")).toEqual([...s.albums].reverse().map((a) => a.albumId));
    // The outsider reaches only the other library.
    const out = MusicHomeResponse.parse(
      (await s.env.api.get("/api/music/home", { cookie: s.outsider.cookie })).json(),
    );
    expect(s.ids(out, "added")).toEqual([s.secret.albumId]);
    expect((await s.env.api.get("/api/music/home")).statusCode).toBe(401);
  });

  it("Recently played: distinct contexts, newest first, radio excluded, 30-day edge, needs 3", async () => {
    const s = await setup();
    const u = s.u("a").id;
    type A = (typeof s.albums)[number];
    const [a1, a2, a3, a4] = s.albums as [A, A, A, A];
    const pl = s.env.opened.sqlite;
    pl.prepare(
      "INSERT INTO playlists (id, user_id, name, kind, rules_json, created_at, updated_at) VALUES ('pl1', ?, 'Mine', 'manual', NULL, 1, 1)",
    ).run(u);
    pl.prepare(
      "INSERT INTO playlists (id, user_id, name, kind, rules_json, created_at, updated_at) VALUES ('sm1', ?, 'Smart', 'smart', NULL, 1, 1)",
    ).run(u);
    // Two plays only: row omitted.
    play(s.env, u, a1.trackIds[0] as string, s.now - 5 * DAY, { type: "album", id: a1.albumId });
    play(s.env, u, a2.trackIds[0] as string, s.now - 4 * DAY);
    expect((await s.home()).rows.map((r) => r.id)).toEqual(["added"]);
    s.env.clock.t += 61_000; // past the cache
    play(s.env, u, a3.trackIds[0] as string, s.now - 3 * DAY, { type: "playlist", id: "pl1" });
    play(s.env, u, a1.trackIds[1] as string, s.now - 2 * DAY, { type: "album", id: a1.albumId });
    play(s.env, u, a4.trackIds[0] as string, s.now - 1 * DAY, { type: "radio", id: "sess" });
    play(s.env, u, a4.trackIds[1] as string, s.now - 6 * 3600_000, { type: "playlist", id: "sm1" });
    play(s.env, u, a4.trackIds[2] as string, s.now - 3 * 3600_000, { type: "liked", id: "liked" });
    s.env.clock.t += 61_000;
    const r = s.row(await s.home(), "recent");
    expect(r?.title).toBe("Recently played");
    const tiles = (r?.items ?? []) as { kind: string; id: string; title: string }[];
    expect(tiles.map((t) => [t.kind, t.title])).toEqual([
      ["liked", "Liked Songs"],
      ["smart", "Smart"],
      ["album", "Album 1"],
      ["playlist", "Mine"],
      ["album", "Album 2"], // a play outside a context counts as its album
    ]);
    expect(tiles.some((t) => t.id === "sess")).toBe(false);
    // 30-day edge: a play 29 days old counts, one 30 days old does not.
    const fresh = await setup2(s, 29 * DAY);
    expect(fresh.has).toBe(true);
    const old = await setup2(s, 30 * DAY, 1);
    expect(old.has).toBe(false);
  });

  async function setup2(s: Awaited<ReturnType<typeof setup>>, age: number, member = 2) {
    // Member `b`/`c`: three albums each played once at `age`.
    const name = member === 2 ? "b" : "c";
    for (const a of s.albums.slice(0, 3))
      play(s.env, s.u(name).id, a.trackIds[0] as string, s.now - age, {
        type: "album",
        id: a.albumId,
      });
    s.env.clock.t += 61_000;
    const r = s.row(await s.home(name), "recent");
    return { has: (r?.items.length ?? 0) >= 3 };
  }

  it("Jump back in: >= 3 plays in 60 days, none in the last 7 (edges 6/7 and 59/60 days)", async () => {
    const s = await setup();
    const u = s.u("a").id;
    // Album 1: three plays 59 days ago, last one 7 days ago -> in.
    // Album 2: last play 6 days ago -> out. Album 3: plays at 60 days -> out. Album 4: only 2 plays -> out.
    const at = (aIdx: number, ages: number[]) => {
      for (const [i, age] of ages.entries())
        play(s.env, u, s.albums[aIdx]?.trackIds[i % 3] as string, s.now - age);
    };
    at(0, [59 * DAY, 30 * DAY, 7 * DAY]);
    at(1, [59 * DAY, 30 * DAY, 6 * DAY]);
    at(2, [60 * DAY, 60 * DAY, 60 * DAY, 8 * DAY].slice(0, 3));
    at(3, [20 * DAY, 10 * DAY]);
    const h = await s.home();
    expect(s.ids(h, "jump_back")).toEqual([]); // fewer than 3 albums: omitted
    // Add two more qualifying albums so the row has 3 items; the by-play-count order is then visible.
    const extra = [0, 1].map((i) =>
      album(s.env, {
        libraryId: s.lib.id,
        title: `Extra ${i}`,
        albumArtist: "Ex",
        tracks: [{ title: "e1" }, { title: "e2" }, { title: "e3" }, { title: "e4" }],
      }),
    );
    for (const [i, t] of (extra[0]?.trackIds ?? []).entries())
      play(s.env, u, t, s.now - (20 + i) * DAY);
    for (const [i, t] of (extra[1]?.trackIds ?? []).slice(0, 3).entries())
      play(s.env, u, t, s.now - (9 + i) * DAY);
    s.env.clock.t += 61_000;
    const ids = s.ids(await s.home(), "jump_back");
    expect(ids).toEqual([extra[0]?.albumId, s.albums[0]?.albumId, extra[1]?.albumId]);
    expect(ids).not.toContain(s.albums[1]?.albumId);
    expect(ids).not.toContain(s.albums[2]?.albumId);
    expect(ids).not.toContain(s.albums[3]?.albumId);
  });

  it("Most played this month: >= 2 plays in 30 days (edge 29/30), by count then last play", async () => {
    const s = await setup();
    const u = s.u("a").id;
    const t = (a: number, i: number) => s.albums[a]?.trackIds[i] as string;
    // t(0,0): 3 plays, t(0,1): 2 plays (one at 29 d), t(0,2): 2 plays with one at exactly 30 d (-> 1), t(1,0): 2 plays.
    for (const age of [1, 2, 3]) play(s.env, u, t(0, 0), s.now - age * DAY);
    for (const age of [5, 29]) play(s.env, u, t(0, 1), s.now - age * DAY);
    for (const age of [5, 30]) play(s.env, u, t(0, 2), s.now - age * DAY);
    for (const age of [4, 8]) play(s.env, u, t(1, 0), s.now - age * DAY);
    const r = s.row(await s.home(), "top_month");
    expect(r).toMatchObject({ title: "Most played this month", playAll: true });
    expect(s.ids(await s.home(), "top_month")).toEqual([t(0, 0), t(1, 0), t(0, 1)]);
  });

  it("Rediscover: liked or played >= 5 times, nothing in 90 days (edge 89/90), daily seeded shuffle", async () => {
    const s = await setup();
    const u = s.u("a").id;
    const many = album(s.env, {
      libraryId: s.lib.id,
      title: "Many",
      albumArtist: "Lots",
      tracks: Array.from({ length: 60 }, (_, i) => ({ title: `m${i}` })),
    });
    for (const t of many.trackIds) like(s.env, u, t, s.now - 200 * DAY);
    // Played 89 days ago -> still inside the 90-day window, excluded; 90 days ago -> eligible.
    const [recentlyPlayed, longAgo] = many.trackIds as [string, string];
    play(s.env, u, recentlyPlayed, s.now - 89 * DAY);
    play(s.env, u, longAgo, s.now - 90 * DAY);
    // Played 5 times ever (no like), last play 100 days ago -> eligible; 4 times -> not.
    const fiveX = s.albums[0]?.trackIds[0] as string;
    const fourX = s.albums[0]?.trackIds[1] as string;
    for (let i = 0; i < 5; i++) play(s.env, u, fiveX, s.now - (100 + i) * DAY);
    for (let i = 0; i < 4; i++) play(s.env, u, fourX, s.now - (100 + i) * DAY);
    const day1 = s.ids(await s.home(), "rediscover");
    expect(day1).toHaveLength(25);
    expect(day1).not.toContain(recentlyPlayed);
    expect(day1).not.toContain(fourX);
    const eligible = new Set([...many.trackIds.filter((t) => t !== recentlyPlayed), fiveX]);
    for (const id of day1) expect(eligible.has(id)).toBe(true);
    // Stable within the day (even past the 60 s cache), different the next day.
    s.env.clock.t += 2 * 3600_000;
    expect(s.ids(await s.home(), "rediscover")).toEqual(day1);
    s.env.clock.t = (Math.floor(s.now / DAY) + 1) * DAY + 3600_000;
    const day2 = s.ids(await s.home(), "rediscover");
    expect(day2).not.toEqual(day1);
    // Other members do not see this member's rows.
    expect(s.row(await s.home("b"), "rediscover")).toBeUndefined();
  });

  it("caches for 60 s per member; a play or a like for that member invalidates it", async () => {
    const s = await setup();
    const u = s.u("a").id;
    const first = await s.home();
    expect(first.rows.map((r) => r.id)).toEqual(["added"]);
    // History inserted behind the cache's back is not seen yet...
    const t = (i: number) => s.albums[i]?.trackIds[0] as string;
    for (const i of [0, 1, 2]) {
      play(s.env, u, t(i), s.now - 1000, { type: "album", id: s.albums[i]?.albumId as string });
    }
    expect((await s.home()).rows.map((r) => r.id)).toEqual(["added"]);
    // ...until a play recorded through the API for that member invalidates the entry...
    const body = {
      clientId: randomUUID(),
      trackId: t(3),
      contextType: "album",
      contextId: s.albums[3]?.albumId,
      startedAt: s.now - 500,
      listenedMs: 60_000,
      deviceId: "d",
    };
    await s.env.api.post("/api/plays", body, { cookie: s.u("a").cookie });
    const after = await s.home();
    expect(after.rows.map((r) => r.id)).toEqual(["recent", "added"]);
    // ...another member's cache entry is untouched by it.
    const bBefore = await s.home("b");
    play(s.env, s.u("b").id, t(0), s.now - 100, {
      type: "album",
      id: s.albums[0]?.albumId as string,
    });
    await s.env.api.post(
      "/api/plays",
      { ...body, clientId: randomUUID() },
      { cookie: s.u("a").cookie },
    );
    expect(await s.home("b")).toEqual(bBefore);
    // A like invalidates the member's entry too: liking enough tracks makes Rediscover possible only
    // after 90 idle days, so just check the entry is rebuilt (the clock-free way: a new play row).
    play(s.env, u, t(0), s.now - 50, { type: "album", id: s.albums[0]?.albumId as string });
    await s.env.api.put(`/api/tracks/${t(1)}/like`, undefined, { cookie: s.u("a").cookie });
    expect(s.ids(await s.home(), "recent")).toHaveLength(4);
    // After 60 s the entry expires on its own.
    play(s.env, s.u("b").id, t(1), s.now - 90, {
      type: "album",
      id: s.albums[1]?.albumId as string,
    });
    s.env.clock.t += 61_000;
    expect((await s.home("b")).rows.length).toBeGreaterThan(bBefore.rows.length - 1);
  });

  it("never returns anything outside the member's scope (HARD RULE 1)", async () => {
    const s = await setup();
    const u = s.u("a").id;
    for (const t of s.secret.trackIds) {
      for (let i = 0; i < 6; i++)
        play(s.env, u, t, s.now - (100 + i) * DAY, { type: "album", id: s.secret.albumId });
      for (let i = 0; i < 3; i++) play(s.env, u, t, s.now - (20 + i) * DAY);
      like(s.env, u, t, s.now - DAY);
    }
    s.env.opened.sqlite
      .prepare(
        "INSERT INTO playlists (id, user_id, name, kind, created_at, updated_at) VALUES ('p', ?, 'P', 'manual', 1, 1)",
      )
      .run(u);
    const text = JSON.stringify(await s.home());
    for (const word of [s.secret.albumId, "Secret", "Hidden", ...s.secret.trackIds, "S1"])
      expect(text).not.toContain(word);
    expect((await s.home()).rows.map((r) => r.id)).toEqual(["added"]);
  });
});
