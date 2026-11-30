import { PlaylistDetail, SmartPreviewResponse, type SmartRules } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import {
  album,
  count,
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

const rules = (over: Partial<SmartRules> = {}): SmartRules => ({
  match: "all",
  rules: [{ field: "genre", op: "is", value: "country" }],
  sort: { field: "title", order: "asc" },
  limit: 100,
  ...over,
});

async function setup(opts: Parameters<typeof personalWorld>[0] = {}) {
  w = await personalWorld(opts);
  const { env, lib, other } = w;
  const t0 = env.clock.t;
  const country = album(env, {
    libraryId: lib.id,
    title: "Country",
    albumArtist: "Ann",
    tracks: ["c1", "c2", "c3", "c4"].map((title) => ({ title, genres: ["Country"] })),
    addedAt: t0 - DAY,
  });
  const rock = album(env, {
    libraryId: lib.id,
    title: "Rock",
    albumArtist: "Bo",
    tracks: [{ title: "r1", genres: ["Rock"] }],
  });
  const secret = album(env, {
    libraryId: other.id,
    title: "Secret",
    albumArtist: "Hid",
    prefix: "tunes/",
    tracks: [{ title: "s1", genres: ["Country"] }],
  });
  const c = w.u("a").cookie;
  const api = env.api;
  const create = (body: unknown, cookie = c) => api.post("/api/playlists", body, { cookie });
  const get = (id: string, cookie = c) => api.get(`/api/playlists/${id}`, { cookie });
  return { ...w, country, rock, secret, c, create, get, api, t0 };
}

describe("smart playlists over HTTP", () => {
  it("creates, lists, reads (live) and keeps contentHash stable until the content changes", async () => {
    const s = await setup();
    const created = await s.create({ name: "Country now", rules: rules() });
    expect(created.statusCode).toBe(201);
    const p = PlaylistDetail.parse(created.json());
    expect(p).toMatchObject({ kind: "smart", trackCount: 4, unavailableCount: 0 });
    expect(p.tracks.map((t) => t.title)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(p.rules).toEqual(rules());
    expect(JSON.stringify(p)).not.toContain("seed");
    expect(p.contentHash).toMatch(/^[0-9a-f]{16}$/);
    // no playlist_tracks rows, ever
    expect(count(s.env, "playlist_tracks")).toBe(0);

    const again = PlaylistDetail.parse((await s.get(p.id)).json());
    expect(again.contentHash).toBe(p.contentHash);
    expect(again.updatedAt).toBe(p.updatedAt);

    // The list shows it with its live size.
    const list = (await s.api.get("/api/playlists", { cookie: s.c })).json().playlists;
    expect(list).toEqual([
      expect.objectContaining({ id: p.id, kind: "smart", trackCount: 4, durationMs: 240_000 }),
    ]);

    // New matching music appears on the next read; updatedAt stays the rules' edit time.
    s.env.clock.t += 5000;
    album(s.env, {
      libraryId: s.lib.id,
      title: "More Country",
      albumArtist: "Cy",
      tracks: [{ title: "c5", genres: ["Country"] }],
    });
    const changed = PlaylistDetail.parse((await s.get(p.id)).json());
    expect(changed.trackCount).toBe(5);
    expect(changed.contentHash).not.toBe(p.contentHash);
    expect(changed.updatedAt).toBe(p.updatedAt);
    // Other members never see it.
    expect((await s.get(p.id, s.u("b").cookie)).statusCode).toBe(404);
  });

  it("validates rules and keeps rules and trackIds mutually exclusive", async () => {
    const s = await setup();
    const track = s.country.trackIds[0];
    expect((await s.create({ name: "x", rules: rules(), trackIds: [track] })).statusCode).toBe(400);
    expect(
      (await s.create({ name: "x", rules: rules(), albumId: s.country.albumId })).statusCode,
    ).toBe(400);
    expect((await s.create({ name: "x", rules: { ...rules(), rules: [] } })).statusCode).toBe(400);
    expect(
      (
        await s.create({
          name: "x",
          rules: { ...rules(), rules: Array(21).fill(rules().rules[0]) },
        })
      ).statusCode,
    ).toBe(400);
    expect((await s.create({ name: "x", rules: { ...rules(), limit: 501 } })).statusCode).toBe(400);
    expect((await s.create({ name: "x", rules: { ...rules(), limit: 0 } })).statusCode).toBe(400);
    expect((await s.create({ name: "x", rules: { ...rules(), match: "some" } })).statusCode).toBe(
      400,
    );
    expect(
      (
        await s.create({
          name: "x",
          rules: { ...rules(), rules: [{ field: "title; DROP", op: "is", value: "x" }] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await s.create({ name: "x", rules: { ...rules(), rules: [{ field: "title", op: "is" }] } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await s.create({ name: "x", rules: { ...rules(), sort: { field: "nope", order: "asc" } } }))
        .statusCode,
    ).toBe(400);
    expect((await s.create({ name: "x", rules: { ...rules(), extra: 1 } })).statusCode).toBe(400);
    const r = await s.create({
      name: "x",
      rules: { ...rules(), rules: [{ field: "added", op: "inLastDays", value: 4000 }] },
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.stringify(r.json())).not.toMatch(/select|sqlite|from tracks/i);
    // limit defaults to 100 when omitted
    const { limit: _l, ...noLimit } = rules();
    const ok = await s.create({ name: "defaults", rules: noLimit });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().rules.limit).toBe(100);
    expect((await s.create({ name: "x", rules: rules() })).statusCode).toBe(201);
    expect((await s.create({ name: "X", rules: rules() })).json().error.code).toBe("name_taken");
  });

  it("a library rule must name a library the member can reach", async () => {
    const s = await setup();
    const bad = await s.create({
      name: "x",
      rules: rules({ rules: [{ field: "library", op: "is", value: s.other.id }] }),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid_rules");
    const ok = await s.create({
      name: "y",
      rules: rules({ rules: [{ field: "library", op: "is", value: s.lib.id }] }),
    });
    expect(ok.statusCode).toBe(201);
    expect(
      (
        await s.api.post(
          "/api/playlists/preview",
          { rules: rules({ rules: [{ field: "library", op: "is", value: s.other.id }] }) },
          { cookie: s.c },
        )
      ).statusCode,
    ).toBe(400);
  });

  it("patches the name and the rules (smart only)", async () => {
    const s = await setup();
    const p = (await s.create({ name: "Smart", rules: rules() })).json();
    const manual = (await s.create({ name: "Manual", trackIds: [s.rock.trackIds[0]] })).json();
    s.env.clock.t += 1000;
    const renamed = await s.api.patch(
      `/api/playlists/${p.id}`,
      { name: "Smarter" },
      { cookie: s.c },
    );
    expect(renamed.json()).toMatchObject({ name: "Smarter", kind: "smart", trackCount: 4 });
    s.env.clock.t += 1000;
    const edited = await s.api.patch(
      `/api/playlists/${p.id}`,
      { rules: rules({ rules: [{ field: "genre", op: "is", value: "rock" }] }) },
      { cookie: s.c },
    );
    expect(edited.json()).toMatchObject({ kind: "smart", trackCount: 1, updatedAt: s.env.clock.t });
    const read = PlaylistDetail.parse((await s.get(p.id)).json());
    expect(read.tracks.map((t) => t.title)).toEqual(["r1"]);
    expect(
      (await s.api.patch(`/api/playlists/${manual.id}`, { rules: rules() }, { cookie: s.c })).json()
        .error.code,
    ).toBe("not_smart_playlist");
    expect(
      (await s.api.patch(`/api/playlists/${manual.id}`, { name: "Renamed" }, { cookie: s.c }))
        .statusCode,
    ).toBe(200);
    expect((await s.api.patch(`/api/playlists/${p.id}`, {}, { cookie: s.c })).statusCode).toBe(400);
    expect(
      (await s.api.patch(`/api/playlists/${p.id}`, { name: "Renamed" }, { cookie: s.c }))
        .statusCode,
    ).toBe(409);
    expect(
      (await s.api.patch(`/api/playlists/${p.id}`, { name: "z" }, { cookie: s.u("b").cookie }))
        .statusCode,
    ).toBe(404);
  });

  it("refuses track-level edits with 409 smart_playlist", async () => {
    const s = await setup();
    const p = (await s.create({ name: "Smart", rules: rules() })).json();
    const t = s.rock.trackIds[0];
    const add = await s.api.post(
      `/api/playlists/${p.id}/tracks`,
      { trackIds: [t] },
      { cookie: s.c },
    );
    expect([add.statusCode, add.json().error.code]).toEqual([409, "smart_playlist"]);
    const rm = await s.api.delete(`/api/playlists/${p.id}/tracks/${s.country.trackIds[0]}`, {
      cookie: s.c,
    });
    expect([rm.statusCode, rm.json().error.code]).toEqual([409, "smart_playlist"]);
    const ord = await s.api.put(
      `/api/playlists/${p.id}/order`,
      { trackIds: s.country.trackIds },
      { cookie: s.c },
    );
    expect([ord.statusCode, ord.json().error.code]).toEqual([409, "smart_playlist"]);
    expect(count(s.env, "playlist_tracks")).toBe(0);
    // freeze / reshuffle need a smart playlist
    const manual = (await s.create({ name: "Manual" })).json();
    expect(
      (await s.api.post(`/api/playlists/${manual.id}/freeze`, {}, { cookie: s.c })).json().error
        .code,
    ).toBe("not_smart_playlist");
    expect(
      (await s.api.post(`/api/playlists/${manual.id}/reshuffle`, {}, { cookie: s.c })).json().error
        .code,
    ).toBe("not_smart_playlist");
  });

  it("previews without writing: total plus at most 50 tracks", async () => {
    const s = await setup();
    const big = album(s.env, {
      libraryId: s.lib.id,
      title: "Big",
      albumArtist: "Big",
      tracks: Array.from({ length: 70 }, (_, i) => ({
        title: `b${String(i).padStart(2, "0")}`,
        genres: ["Bulk"],
      })),
    });
    const before = count(s.env, "playlists");
    const res = await s.api.post(
      "/api/playlists/preview",
      { rules: rules({ rules: [{ field: "genre", op: "is", value: "bulk" }], limit: 500 }) },
      { cookie: s.c },
    );
    expect(res.statusCode).toBe(200);
    const p = SmartPreviewResponse.parse(res.json());
    expect(p.total).toBe(70);
    expect(p.tracks).toHaveLength(50);
    expect(p.tracks[0]?.title).toBe("b00");
    expect(count(s.env, "playlists")).toBe(before);
    // total counts every match even when the limit is lower
    const lim = SmartPreviewResponse.parse(
      (
        await s.api.post(
          "/api/playlists/preview",
          { rules: rules({ rules: [{ field: "genre", op: "is", value: "bulk" }], limit: 10 }) },
          { cookie: s.c },
        )
      ).json(),
    );
    expect([lim.total, lim.tracks.length]).toEqual([70, 10]);
    expect(
      (
        await s.api.post(
          "/api/playlists/preview",
          { rules: { ...rules(), limit: 9999 } },
          { cookie: s.c },
        )
      ).statusCode,
    ).toBe(400);
    expect((await s.api.post("/api/playlists/preview", {}, { cookie: s.c })).statusCode).toBe(400);
    expect((await s.api.post("/api/playlists/preview", { rules: rules() })).statusCode).toBe(401);
    void big;
  });

  it("caps a playlist at 500 tracks", async () => {
    const s = await setup();
    album(s.env, {
      libraryId: s.lib.id,
      title: "Huge",
      albumArtist: "Huge",
      tracks: Array.from({ length: 520 }, (_, i) => ({ title: `h${i}`, genres: ["Huge"] })),
    });
    const r = rules({ rules: [{ field: "genre", op: "is", value: "huge" }], limit: 500 });
    const p = PlaylistDetail.parse((await s.create({ name: "Huge", rules: r })).json());
    expect(p.trackCount).toBe(500);
    expect(new Set(p.tracks.map((t) => t.id)).size).toBe(500);
  });

  it("freezes into a normal playlist named '<name> (saved)'", async () => {
    const s = await setup();
    const p = (await s.create({ name: "Live list", rules: rules() })).json();
    const fz = await s.api.post(`/api/playlists/${p.id}/freeze`, {}, { cookie: s.c });
    expect(fz.statusCode).toBe(201);
    const saved = PlaylistDetail.parse(fz.json());
    expect(saved).toMatchObject({ name: "Live list (saved)", kind: "manual", trackCount: 4 });
    expect(saved.tracks.map((t) => t.title)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(count(s.env, "playlist_tracks", `playlist_id = '${saved.id}'`)).toBe(4);
    expect(
      (await s.api.post(`/api/playlists/${p.id}/freeze`, {}, { cookie: s.c })).json().name,
    ).toBe("Live list (saved 2)");
    // It is an ordinary playlist now: editable, and it no longer follows the library.
    expect(
      (
        await s.api.delete(`/api/playlists/${saved.id}/tracks/${s.country.trackIds[0]}`, {
          cookie: s.c,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (await s.api.post(`/api/playlists/${p.id}/freeze`, {}, { cookie: s.u("b").cookie }))
        .statusCode,
    ).toBe(404);
  });

  it("reshuffles only random-sorted playlists, with a new seed each time", async () => {
    const s = await setup();
    album(s.env, {
      libraryId: s.lib.id,
      title: "Pool",
      albumArtist: "Pool",
      tracks: Array.from({ length: 40 }, (_, i) => ({ title: `p${i}`, genres: ["Pool"] })),
    });
    const r = rules({
      rules: [{ field: "genre", op: "is", value: "pool" }],
      sort: { field: "random", order: "asc" },
    });
    const p = PlaylistDetail.parse((await s.create({ name: "Shuffled", rules: r })).json());
    const order = (d: PlaylistDetail) => d.tracks.map((t) => t.id);
    const read1 = PlaylistDetail.parse((await s.get(p.id)).json());
    expect(order(read1)).toEqual(order(p)); // stable between reads
    expect(read1.contentHash).toBe(p.contentHash);
    const re = await s.api.post(`/api/playlists/${p.id}/reshuffle`, {}, { cookie: s.c });
    expect(re.statusCode).toBe(200);
    const shuffled = PlaylistDetail.parse(re.json());
    expect(order(shuffled)).not.toEqual(order(p));
    expect([...order(shuffled)].sort()).toEqual([...order(p)].sort());
    expect(shuffled.contentHash).not.toBe(p.contentHash);
    expect(shuffled.updatedAt).toBe(p.updatedAt);
    expect(order(PlaylistDetail.parse((await s.get(p.id)).json()))).toEqual(order(shuffled));
    const plain = (await s.create({ name: "Plain", rules: rules() })).json();
    expect(
      (await s.api.post(`/api/playlists/${plain.id}/reshuffle`, {}, { cookie: s.c })).json().error
        .code,
    ).toBe("not_random");
  });

  it("counts toward SB_PLAYLIST_MAX_PER_USER", async () => {
    const s = await setup({ playlistLimits: { maxPerUser: 2, maxTracks: 5000 } });
    expect((await s.create({ name: "one" })).statusCode).toBe(201);
    expect((await s.create({ name: "two", rules: rules() })).statusCode).toBe(201);
    const third = await s.create({ name: "three", rules: rules() });
    expect([third.statusCode, third.json().error.code]).toEqual([409, "playlist_limit"]);
    const smart = (await s.api.get("/api/playlists", { cookie: s.c }))
      .json()
      .playlists.find((p: { kind: string }) => p.kind === "smart");
    expect(
      (await s.api.post(`/api/playlists/${smart.id}/freeze`, {}, { cookie: s.c })).json().error
        .code,
    ).toBe("playlist_limit");
  });

  it("evaluates in the member's scope and per member; a revoked grant hides, never errors", async () => {
    const s = await setup();
    // `a` and the outsider both create "Country" lists; each sees only their own library's country tracks.
    const mine = PlaylistDetail.parse((await s.create({ name: "Country", rules: rules() })).json());
    const theirs = PlaylistDetail.parse(
      (await s.create({ name: "Country", rules: rules() }, s.outsider.cookie)).json(),
    );
    expect(mine.tracks.map((t) => t.title)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(theirs.tracks.map((t) => t.title)).toEqual(["s1"]);
    expect(JSON.stringify(mine)).not.toMatch(/s1|Secret/);
    expect(JSON.stringify(theirs)).not.toMatch(/\bc[1-4]\b/);
    for (const text of [] as string[]) {
      expect(text).not.toMatch(mine.tracks.length === 4 ? /s1|Secret/ : /c1|Country/);
    }
    // A hidden (missing-file) country track is never counted.
    album(s.env, {
      libraryId: s.lib.id,
      title: "Gone",
      albumArtist: "G",
      tracks: [{ title: "cx", genres: ["Country"], missing: true }],
    });
    expect(PlaylistDetail.parse((await s.get(mine.id)).json()).trackCount).toBe(4);
    // Losing access: the list is empty, the playlist still exists and answers 200.
    s.env.svc.libraries.removeGrant(s.lib.id, s.u("a").id);
    const lost = await s.get(mine.id);
    expect(lost.statusCode).toBe(200);
    expect(PlaylistDetail.parse(lost.json())).toMatchObject({ trackCount: 0, tracks: [] });
    expect((await s.api.get("/api/playlists", { cookie: s.c })).statusCode).toBe(200);
    const sec = JSON.stringify(
      (await s.api.post("/api/playlists/preview", { rules: rules() }, { cookie: s.c })).json(),
    );
    expect(sec).not.toMatch(/s1|c1/);
  });

  it("uses the injected clock and the member's own plays and likes", async () => {
    const s = await setup();
    const [c1, c2, c3] = s.country.trackIds as [string, string, string];
    play(s.env, s.u("a").id, c1, s.t0 - 2 * DAY);
    play(s.env, s.u("a").id, c1, s.t0 - 3 * DAY);
    play(s.env, s.u("b").id, c2, s.t0 - 1 * DAY);
    like(s.env, s.u("a").id, c3, 5);
    const titles = async (r: SmartRules, cookie = s.c) =>
      SmartPreviewResponse.parse(
        (await s.api.post("/api/playlists/preview", { rules: r }, { cookie })).json(),
      ).tracks.map((t) => t.title);
    const country = { field: "genre", op: "is", value: "country" } as const;
    expect(
      await titles(rules({ rules: [country, { field: "plays", op: "gt", value: 1 }] })),
    ).toEqual(["c1"]);
    expect(await titles(rules({ rules: [country, { field: "lastPlayed", op: "never" }] }))).toEqual(
      ["c2", "c3", "c4"],
    );
    expect(
      await titles(rules({ rules: [country, { field: "liked", op: "is", value: true }] })),
    ).toEqual(["c3"]);
    expect(
      await titles(
        rules({ rules: [country, { field: "plays", op: "gt", value: 0 }] }),
        s.u("b").cookie,
      ),
    ).toEqual(["c2"]);
    expect(
      await titles(rules({ rules: [country, { field: "added", op: "inLastDays", value: 2 }] })),
    ).toEqual(["c1", "c2", "c3", "c4"]);
    s.env.clock.t += 5 * DAY;
    expect(
      await titles(rules({ rules: [country, { field: "added", op: "inLastDays", value: 2 }] })),
    ).toEqual([]);
    expect(
      await titles(
        rules({ rules: [country, { field: "lastPlayed", op: "inLastDays", value: 8 }] }),
      ),
    ).toEqual(["c1"]);
  });

  it("survives hostile rule values end to end (10 000 characters, quotes, wildcards)", async () => {
    const s = await setup();
    const hostile = ["'; DROP TABLE tracks; --", "%", "_", "a".repeat(10_000), "日本語", "\"'`"];
    for (const field of ["genre", "artist", "albumArtist", "album", "title"] as const) {
      for (const op of ["is", "isNot", "contains", "notContains"] as const) {
        for (const value of hostile) {
          const res = await s.api.post(
            "/api/playlists/preview",
            { rules: rules({ rules: [{ field, op, value }] }) },
            { cookie: s.c },
          );
          expect(res.statusCode, `${field} ${op}`).toBe(200);
          const body = SmartPreviewResponse.parse(res.json());
          const expectNone = op === "is" || op === "contains";
          if (expectNone) expect(body.total, `${field} ${op} ${value.slice(0, 10)}`).toBe(0);
          else expect(body.total).toBe(5);
          expect(JSON.stringify(body)).not.toContain("s1");
        }
      }
    }
    expect(count(s.env, "tracks")).toBeGreaterThan(0);
  });
});
