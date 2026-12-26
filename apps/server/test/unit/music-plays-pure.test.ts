import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPlaylistService } from "../../src/music/playlists.js";
import {
  clampListened,
  createPlaysService,
  PlayInputError,
  playThresholdMs,
  SHORTCUT_PLAYS,
} from "../../src/music/plays.js";
import { createMusicService, type MusicScope } from "../../src/music/service.js";
import { MAX_LISTENED_MS } from "../../src/progress/lww.js";
import { makeAuthEnv } from "../helpers/auth-env.js";
import { seedAlbum } from "../helpers/music-seed.js";

describe("playThresholdMs", () => {
  it("is 30 s for a normal track", () => {
    expect(playThresholdMs(180_000, 30)).toBe(30_000);
    expect(playThresholdMs(60_001, 30)).toBe(30_000);
  });
  it("is half the track when the track is shorter than a minute", () => {
    expect(playThresholdMs(40_000, 30)).toBe(20_000);
    expect(playThresholdMs(10_000, 30)).toBe(5_000);
    expect(playThresholdMs(60_000, 30)).toBe(30_000);
  });
  it("honours a different minimum", () => {
    expect(playThresholdMs(600_000, 10)).toBe(10_000);
    expect(playThresholdMs(600_000, 0)).toBe(0);
  });
});

describe("clampListened", () => {
  it("clamps to 0..6 h", () => {
    expect(MAX_LISTENED_MS).toBe(6 * 3_600_000);
    expect(clampListened(-5)).toBe(0);
    expect(clampListened(0)).toBe(0);
    expect(clampListened(12_345)).toBe(12_345);
    expect(clampListened(MAX_LISTENED_MS)).toBe(MAX_LISTENED_MS);
    expect(clampListened(MAX_LISTENED_MS + 1)).toBe(MAX_LISTENED_MS);
    expect(clampListened(1e12)).toBe(MAX_LISTENED_MS);
  });
});

describe("plays service (temp DB)", () => {
  let env: ReturnType<typeof makeAuthEnv>;
  let libraryId: string;
  let userId: string;
  let scope: MusicScope;
  let plays: ReturnType<typeof createPlaysService>;
  let playlists: ReturnType<typeof createPlaylistService>;
  let recorded: number;
  let a: ReturnType<typeof seedAlbum>;

  beforeEach(() => {
    env = makeAuthEnv();
    recorded = 0;
    libraryId = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music" }).id;
    userId = env.svc.users.create({ username: "alice", passwordHash: "h" }).id;
    scope = { libraryIds: [libraryId], canDownload: () => true };
    const music = createMusicService({ db: env.opened.db });
    playlists = createPlaylistService({
      db: env.opened.db,
      music,
      now: () => env.clock.t,
      limits: { maxPerUser: 10, maxTracks: 100 },
    });
    plays = createPlaysService({
      db: env.opened.db,
      music,
      playlists,
      now: () => env.clock.t,
      minSeconds: 30,
      onRecorded: () => {
        recorded++;
      },
    });
    a = seedAlbum(env, {
      libraryId,
      tracks: [
        { title: "Long", durationMs: 180_000 },
        { title: "Short", durationMs: 20_000 },
      ],
    });
  });
  afterEach(() => env.cleanup());

  const body = (over: Record<string, unknown> = {}) => ({
    clientId: "c1",
    trackId: a.trackIds[0] as string,
    contextType: null,
    contextId: null,
    startedAt: env.clock.t - 1000,
    listenedMs: 30_000,
    deviceId: "dev",
    ...over,
  });
  const rec = (over: Record<string, unknown> = {}) =>
    plays.record(userId, scope, body(over) as Parameters<typeof plays.record>[2]);
  const rows = () =>
    env.opened.db.all<{
      target_type: string;
      target_id: string;
      listened_ms: number;
      context_type: string | null;
      context_id: string | null;
      client_id: string | null;
    }>(sql`SELECT * FROM play_history ORDER BY id`);
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      if (e instanceof PlayInputError) return `${e.status}:${e.code}`;
      throw e;
    }
    return undefined;
  };

  it("records a play at the threshold and not below it", () => {
    expect(code(() => rec({ listenedMs: 29_999 }))).toBe("400:invalid_request");
    expect(rows()).toHaveLength(0);
    expect(rec({ listenedMs: 30_000 })).toEqual({ recorded: true });
    expect(rows()[0]).toMatchObject({ target_type: "track", listened_ms: 30_000 });
  });

  it("a short track needs half its length", () => {
    const short = a.trackIds[1] as string;
    expect(code(() => rec({ trackId: short, clientId: "s0", listenedMs: 9_999 }))).toBe(
      "400:invalid_request",
    );
    expect(rec({ trackId: short, clientId: "s1", listenedMs: 10_000 })).toEqual({ recorded: true });
  });

  it("clamps a huge listened time to 6 h", () => {
    rec({ listenedMs: 99 * 3_600_000 });
    expect(rows()[0]?.listened_ms).toBe(MAX_LISTENED_MS);
  });

  it("is idempotent per (user, clientId): a replay records nothing and does not fire the hook", () => {
    expect(rec()).toEqual({ recorded: true });
    expect(rec()).toEqual({ recorded: false });
    expect(rows()).toHaveLength(1);
    expect(recorded).toBe(1);
    expect(rec({ clientId: "c2" })).toEqual({ recorded: true });
    expect(rows()).toHaveLength(2);
    expect(recorded).toBe(2);
  });

  it("the same clientId from another user is a separate play", () => {
    const bob = env.svc.users.create({ username: "bob", passwordHash: "h" }).id;
    rec();
    expect(plays.record(bob, scope, body() as Parameters<typeof plays.record>[2])).toEqual({
      recorded: true,
    });
    expect(rows()).toHaveLength(2);
  });

  it("an unknown or hidden track is 404", () => {
    expect(code(() => rec({ trackId: "nope" }))).toBe("404:not_found");
    const hidden = seedAlbum(env, { libraryId, tracks: [{ title: "H", missing: true }] });
    expect(code(() => rec({ trackId: hidden.trackIds[0] }))).toBe("404:not_found");
    expect(
      code(() =>
        plays.record(userId, { libraryIds: [], canDownload: () => false }, body() as never),
      ),
    ).toBe("404:not_found");
  });

  it("a start time over a year old is rejected, a future one is pulled back to now", () => {
    expect(code(() => rec({ startedAt: env.clock.t - 400 * 86_400_000 }))).toBe(
      "400:invalid_request",
    );
    rec({ startedAt: env.clock.t + 30 * 86_400_000 });
    const [row] = env.opened.db.all<{ started_at: number }>(
      sql`SELECT started_at FROM play_history`,
    );
    expect(row?.started_at).toBe(env.clock.t);
  });

  it("stores a visible album or an owned playlist context, and null otherwise", () => {
    const pl = playlists.create(userId, scope, { name: "P" });
    const bob = env.svc.users.create({ username: "bob", passwordHash: "h" }).id;
    const bobsList = playlists.create(bob, scope, { name: "Bob" });
    rec({ clientId: "1", contextType: "album", contextId: a.itemId });
    rec({ clientId: "2", contextType: "playlist", contextId: pl.id });
    rec({ clientId: "3", contextType: "playlist", contextId: bobsList.id });
    rec({ clientId: "4", contextType: "album", contextId: "unknown-album" });
    rec({ clientId: "5", contextType: "album", contextId: null });
    expect(rows().map((r) => [r.context_type, r.context_id])).toEqual([
      ["album", a.itemId],
      ["playlist", pl.id],
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  it("never writes progress for music", () => {
    rec();
    expect(env.opened.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM progress`)?.n).toBe(0);
  });

  it("shortcuts: most recently played album and playlist, newest first, limited", () => {
    const pl = playlists.create(userId, scope, { name: "Mine" });
    const b = seedAlbum(env, { libraryId, title: "Second", tracks: [{ title: "x" }] });
    rec({
      clientId: "1",
      contextType: "album",
      contextId: a.itemId,
      startedAt: env.clock.t - 3000,
    });
    rec({
      clientId: "2",
      contextType: "playlist",
      contextId: pl.id,
      startedAt: env.clock.t - 2000,
    });
    rec({
      clientId: "3",
      trackId: b.trackIds[0],
      contextType: "album",
      contextId: b.itemId,
      startedAt: env.clock.t - 1000,
    });
    const tiles = plays.shortcuts(userId, scope, [libraryId]);
    expect(tiles.map((t) => [t.kind, t.id])).toEqual([
      ["album", b.itemId],
      ["playlist", pl.id],
      ["album", a.itemId],
    ]);
    expect(plays.shortcuts(userId, scope, [libraryId], 2)).toHaveLength(2);
    expect(plays.shortcuts(userId, scope, [])).toEqual([]);
    expect(tiles.every((t) => !("at" in t))).toBe(true);
  });

  it("shortcuts group only the newest plays and never delete older history", () => {
    const b = seedAlbum(env, { libraryId, title: "Second", tracks: [{ title: "x" }] });
    const ins = env.opened.sqlite.prepare(
      "INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms, device_id, context_type, context_id) VALUES (?, 'track', ?, ?, 60000, 'dev', 'album', ?)",
    );
    const t0 = env.clock.t - 10_000_000;
    // One old play of album a, then SHORTCUT_PLAYS newer plays of album b.
    ins.run(userId, a.trackIds[0], t0, a.itemId);
    for (let i = 1; i <= SHORTCUT_PLAYS; i++) ins.run(userId, b.trackIds[0], t0 + i, b.itemId);
    expect(plays.shortcuts(userId, scope, [libraryId]).map((t) => t.id)).toEqual([b.itemId]);
    // One more recent play of a brings it back.
    ins.run(userId, a.trackIds[0], t0 + SHORTCUT_PLAYS + 1, a.itemId);
    expect(plays.shortcuts(userId, scope, [libraryId]).map((t) => t.id)).toEqual([
      a.itemId,
      b.itemId,
    ]);
    expect(env.opened.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM play_history`)?.n).toBe(
      SHORTCUT_PLAYS + 2,
    );
  });
});
