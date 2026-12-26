import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDatabase } from "../../src/db/client.js";
import { MIGRATIONS_FOLDER, migrate } from "../../src/db/migrate.js";
import { Scheduler } from "../../src/jobs/scheduler.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

const DAY = 86_400_000;
let env: MediaEnv | undefined;
let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "sb-share-hk-"));
});
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
  rmSync(scratch, { recursive: true, force: true });
});

async function setup() {
  const dir = join(scratch, "clips");
  env = makeMediaEnv({ shares: { config: { dir } } });
  const x = env;
  await x.addUser("admin", { admin: true });
  const lib = x.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  const u = await x.addUser("listener");
  x.svc.libraries.setGrant({ libraryId: lib.id, userId: u.id, role: "listener" });
  const album = seedAlbum(x, {
    libraryId: lib.id,
    title: "A",
    albumArtist: "B",
    tracks: [{ title: "T", durationMs: 60_000 }],
  });
  const target = x.shares.targets.resolve("track", album.trackIds[0] as string, [lib.id]);
  if (!target) throw new Error("target");
  const make = (o: { startMs?: number } = {}) => {
    const row = x.shares.create({
      userId: u.id,
      target,
      startMs: o.startMs ?? 0,
      endMs: (o.startMs ?? 0) + 10_000,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(x.shares.clipFile(row), Buffer.alloc(100));
    return row;
  };
  const rows = () =>
    x.opened.sqlite
      .prepare("SELECT id FROM shares")
      .all()
      .map((r) => (r as { id: string }).id);
  return { x, lib, u, dir, make, rows, album };
}

describe("share housekeeping", () => {
  it("deletes the clips of ended links and orphan files, keeps live ones", async () => {
    const w = await setup();
    w.x.clock.t = Date.now(); // file times are real, so the fake clock follows them here
    const live = w.make();
    const revoked = w.make();
    const expired = w.make();
    await w.x.shares.revoke(revoked); // removes its file at once
    writeFileSync(w.x.shares.clipFile(revoked), Buffer.alloc(10)); // a straggler
    w.x.opened.sqlite
      .prepare("UPDATE shares SET expires_at = ? WHERE id = ?")
      .run(w.x.clock.t - 1, expired.id);
    const orphan = join(w.dir, "11111111-2222-3333-4444-555555555555.m4a");
    writeFileSync(orphan, "x");
    const oldTmp = join(w.dir, `${live.id}.m4a.abc.tmp`);
    const freshTmp = join(w.dir, `${live.id}.m4a.def.tmp`);
    const other = join(w.dir, "notes.txt");
    for (const f of [oldTmp, freshTmp, other]) writeFileSync(f, "x");
    const old = new Date(w.x.clock.t - 2 * 3_600_000);
    utimesSync(oldTmp, old, old);
    const r = await w.x.shares.purge();
    expect(existsSync(w.x.shares.clipFile(live))).toBe(true);
    expect(existsSync(w.x.shares.clipFile(revoked))).toBe(false);
    expect(existsSync(w.x.shares.clipFile(expired))).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(oldTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(r.files).toBeGreaterThanOrEqual(4);
    expect(r.rows).toBe(0); // rows stay for 30 days
    expect(w.rows()).toHaveLength(3);
  });

  it("deletes rows 30 days after the link ended, and failed rows after a day", async () => {
    const w = await setup();
    const t = w.x.clock.t;
    const fresh = w.make();
    const revokedLong = w.make();
    const revokedRecent = w.make();
    const expiredLong = w.make();
    const expiredRecent = w.make();
    const failedOld = w.make();
    const failedNew = w.make();
    const set = (col: string, id: string, v: number | string) =>
      w.x.opened.sqlite.prepare(`UPDATE shares SET ${col} = ? WHERE id = ?`).run(v, id);
    set("revoked_at", revokedLong.id, t - 31 * DAY);
    set("revoked_at", revokedRecent.id, t - 29 * DAY);
    set("expires_at", expiredLong.id, t - 31 * DAY);
    set("expires_at", expiredRecent.id, t - 29 * DAY);
    set("build_error", failedOld.id, "build_failed");
    set("created_at", failedOld.id, t - 2 * DAY);
    set("build_error", failedNew.id, "build_failed");
    const r = await w.x.shares.purge();
    expect(r.rows).toBe(3);
    expect(new Set(w.rows())).toEqual(
      new Set([fresh.id, revokedRecent.id, expiredRecent.id, failedNew.id]),
    );
  });

  it("cascades when the member or the library is deleted, and the sweep then removes the files", async () => {
    const w = await setup();
    const a = w.make();
    const other = await w.x.addUser("other");
    w.x.svc.libraries.setGrant({ libraryId: w.lib.id, userId: other.id, role: "listener" });
    const target = w.x.shares.targets.resolve("track", w.album.trackIds[0] as string, [w.lib.id]);
    if (!target) throw new Error("target");
    const b = w.x.shares.create({ userId: other.id, target, startMs: 0, endMs: 10_000 });
    writeFileSync(w.x.shares.clipFile(b), "x");
    w.x.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(other.id);
    expect(w.rows()).toEqual([a.id]);
    await w.x.shares.purge();
    expect(existsSync(w.x.shares.clipFile(b))).toBe(false);
    expect(existsSync(w.x.shares.clipFile(a))).toBe(true);
    // a library is deleted with its links (an empty one here: seeded media has its own delete rules)
    const empty = w.x.svc.libraries.create({ name: "Empty", kind: "music", prefix: "empty/" });
    const c = w.x.shares.create({
      userId: w.u.id,
      target: { ...target, libraryId: empty.id },
      startMs: 0,
      endMs: 10_000,
    });
    writeFileSync(w.x.shares.clipFile(c), "x");
    expect(w.x.svc.libraries.delete(empty.id)).toBe(true);
    expect(w.rows()).toEqual([a.id]);
    await w.x.shares.purge();
    expect(existsSync(w.x.shares.clipFile(c))).toBe(false);
    expect(existsSync(w.x.shares.clipFile(a))).toBe(true);
  });

  it("runs from the scheduler without ever throwing", async () => {
    const run = vi.fn(async () => ({ rows: 1, files: 2 }));
    const failures: string[] = [];
    const mk = (fn: () => Promise<unknown>) =>
      new Scheduler({
        backup: { create: vi.fn(), verify: vi.fn(), list: vi.fn() } as never,
        logger: createSilentLogger(),
        metrics: {
          backupFailures: { inc: vi.fn() },
          housekeepingFailures: { inc: () => failures.push("x") },
        } as never,
        cron: "0 3 * * *",
        verifyCron: "0 4 * * 0",
        maxAgeHours: 0,
        shares: { cron: "23 * * * *", run: fn },
      });
    await mk(run).runSharesJob();
    expect(run).toHaveBeenCalledTimes(1);
    await expect(
      mk(async () => Promise.reject(new Error("boom"))).runSharesJob(),
    ).resolves.toBeUndefined();
    expect(failures).toEqual(["x"]);
  });
});

describe("configuration", () => {
  const base = {
    SB_PUBLIC_URL: "https://sb.example.test",
    SB_SECRET_KEY: "x".repeat(40),
    SB_S3_ENDPOINT: "http://127.0.0.1:9000",
    SB_S3_BUCKET: "b",
    SB_S3_ACCESS_KEY_ID: "k",
    SB_S3_SECRET_ACCESS_KEY: "s",
    SB_DATA_DIR: "/data",
  };
  it("has the documented defaults and ranges", () => {
    expect(loadConfig(base).shares).toEqual({
      enabled: true,
      maxMusicSeconds: 60,
      maxSpokenSeconds: 300,
      ttlDays: 30,
      maxActivePerUser: 100,
      maxPlaylistTracks: 200,
      cacheMaxMb: 4096,
      cacheIdleDays: 7,
      dir: "/data/shares",
    });
    expect(
      loadConfig({
        ...base,
        SB_SHARES_ENABLED: "false",
        SB_SHARE_MAX_MUSIC_SECONDS: "600",
        SB_SHARE_MAX_SPOKEN_SECONDS: "7200",
        SB_SHARE_TTL_DAYS: "365",
        SB_SHARE_MAX_ACTIVE_PER_USER: "5",
        SB_SHARE_PLAYLIST_MAX_TRACKS: "0",
        SB_SHARE_CACHE_MAX_MB: "256",
        SB_SHARE_CACHE_IDLE_DAYS: "0",
        SB_SHARES_DIR: "/clips",
      }).shares,
    ).toEqual({
      enabled: false,
      maxMusicSeconds: 600,
      maxSpokenSeconds: 7200,
      ttlDays: 365,
      maxActivePerUser: 5,
      maxPlaylistTracks: 0,
      cacheMaxMb: 256,
      cacheIdleDays: 0,
      dir: "/clips",
    });
    for (const [k, v] of [
      ["SB_SHARE_MAX_MUSIC_SECONDS", "4"],
      ["SB_SHARE_MAX_MUSIC_SECONDS", "601"],
      ["SB_SHARE_MAX_SPOKEN_SECONDS", "7201"],
      ["SB_SHARE_TTL_DAYS", "0"],
      ["SB_SHARE_TTL_DAYS", "366"],
      ["SB_SHARE_PLAYLIST_MAX_TRACKS", "-1"],
      ["SB_SHARE_PLAYLIST_MAX_TRACKS", "1001"],
      ["SB_SHARE_CACHE_MAX_MB", "255"],
      ["SB_SHARE_CACHE_IDLE_DAYS", "-1"],
      ["SB_SHARE_CACHE_IDLE_DAYS", "366"],
      ["SB_SHARE_CACHE_MAX_MB", "1048577"],
    ] as const) {
      expect(() => loadConfig({ ...base, [k]: v }), `${k}=${v}`).toThrow();
    }
  });
});

describe("migration 0033: shares", () => {
  it("applies on top of 0032 and creates the table with its indexes and cascades", () => {
    const old = join(scratch, "old-migrations");
    cpSync(MIGRATIONS_FOLDER, old, { recursive: true });
    const jp = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(jp, "utf8")) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => e.tag)).toContain("0034_share_playlists");
    journal.entries = journal.entries.filter((e) => e.tag < "0033");
    writeFileSync(jp, JSON.stringify(journal));

    const { sqlite, db, close } = openDatabase(join(scratch, "m.db"));
    migrate(db, old);
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'shares'").get(),
    ).toBeUndefined();
    migrate(db);
    const cols = (
      sqlite.prepare("PRAGMA table_info(shares)").all() as { name: string; notnull: number }[]
    ).map((c) => c.name);
    expect(cols).toEqual([
      "id",
      "token",
      "user_id",
      "library_id",
      "target_type",
      "target_id",
      "kind",
      "start_ms",
      "end_ms",
      "title",
      "subtitle",
      "created_at",
      "expires_at",
      "revoked_at",
      "play_count",
      "last_played_at",
      "built_at",
      "build_error",
    ]);
    const idx = (
      sqlite.prepare("PRAGMA index_list(shares)").all() as { name: string; unique: number }[]
    ).map((i) => [i.name, i.unique]);
    expect(idx).toEqual(
      expect.arrayContaining([
        ["shares_token_unique", 1],
        ["shares_user_created_idx", 0],
        ["shares_expires_idx", 0],
      ]),
    );
    const fks = sqlite.prepare("PRAGMA foreign_key_list(shares)").all() as {
      table: string;
      on_delete: string;
    }[];
    expect(fks.map((f) => [f.table, f.on_delete]).sort()).toEqual([
      ["libraries", "CASCADE"],
      ["users", "CASCADE"],
    ]);
    close();
  });
});

describe("migration 0034: playlist shares", () => {
  it("keeps existing share rows and indexes, makes library_id nullable and adds share_tracks", () => {
    const old = join(scratch, "old-migrations-34");
    cpSync(MIGRATIONS_FOLDER, old, { recursive: true });
    const jp = join(old, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(jp, "utf8")) as { entries: { tag: string }[] };
    expect(journal.entries.map((e) => e.tag)).toContain("0034_share_playlists");
    journal.entries = journal.entries.filter((e) => e.tag < "0034");
    writeFileSync(jp, JSON.stringify(journal));

    const { sqlite, db, close } = openDatabase(join(scratch, "m34.db"));
    migrate(db, old);
    expect(
      (
        sqlite.prepare("PRAGMA table_info(shares)").all() as { name: string; notnull: number }[]
      ).find((c) => c.name === "library_id")?.notnull,
    ).toBe(1);
    sqlite
      .prepare(
        "INSERT INTO users (id, username, password_hash, is_admin, password_changed_at, created_at, updated_at) VALUES ('u1', 'one', 'x', 0, 1, 1, 1)",
      )
      .run();
    for (const id of ["l1", "l2"]) {
      sqlite
        .prepare(
          "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES (?, ?, 'music', ?, 1, 1)",
        )
        .run(id, `Lib ${id}`, `${id}/`);
    }
    const ins = sqlite.prepare(
      `INSERT INTO shares (id, token, user_id, library_id, target_type, target_id, kind, start_ms, end_ms, title, subtitle, created_at, expires_at, revoked_at, play_count, last_played_at, built_at, build_error)
       VALUES (?, ?, 'u1', ?, ?, ?, ?, ?, ?, ?, ?, 10, 20, ?, ?, ?, ?, ?)`,
    );
    ins.run(
      "s1",
      "tok1",
      "l1",
      "track",
      "t1",
      "track",
      1000,
      31_000,
      "Song",
      "Artist",
      null,
      3,
      15,
      11,
      null,
    );
    ins.run(
      "s2",
      "tok2",
      "l2",
      "book",
      "b1",
      "sermon",
      0,
      60_000,
      "On Grace",
      null,
      12,
      0,
      null,
      null,
      "build_failed",
    );
    const before = sqlite.prepare("SELECT * FROM shares ORDER BY id").all();
    expect(before).toHaveLength(2);

    migrate(db);
    // every row and value survives the table rebuild
    expect(sqlite.prepare("SELECT * FROM shares ORDER BY id").all()).toEqual(before);
    const cols = sqlite.prepare("PRAGMA table_info(shares)").all() as {
      name: string;
      notnull: number;
    }[];
    expect(cols.find((c) => c.name === "library_id")?.notnull).toBe(0);
    expect(cols.filter((c) => c.notnull === 1 && c.name !== "id").map((c) => c.name)).toContain(
      "user_id",
    );
    expect(cols.map((c) => c.name)).toHaveLength(18);
    const idx = (
      sqlite.prepare("PRAGMA index_list(shares)").all() as { name: string; unique: number }[]
    ).map((i) => [i.name, i.unique]);
    expect(idx).toEqual(
      expect.arrayContaining([
        ["shares_token_unique", 1],
        ["shares_user_created_idx", 0],
        ["shares_expires_idx", 0],
      ]),
    );
    const fks = sqlite.prepare("PRAGMA foreign_key_list(shares)").all() as {
      table: string;
      on_delete: string;
    }[];
    expect(fks.map((f) => [f.table, f.on_delete]).sort()).toEqual([
      ["libraries", "CASCADE"],
      ["users", "CASCADE"],
    ]);
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      (sqlite.prepare("PRAGMA table_info(share_tracks)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    ).toEqual([
      "share_id",
      "idx",
      "track_id",
      "library_id",
      "title",
      "subtitle",
      "duration_ms",
      "end_ms",
      "built_at",
    ]);

    // a playlist share has no library, its songs cascade with it, and old rows still cascade with theirs
    sqlite
      .prepare(
        `INSERT INTO shares (id, token, user_id, library_id, target_type, target_id, kind, start_ms, end_ms, title, created_at, expires_at)
         VALUES ('p1', 'tok3', 'u1', NULL, 'playlist', 'pl', 'playlist', 0, 90000, 'Mix', 30, 40)`,
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO share_tracks (share_id, idx, track_id, library_id, title, duration_ms, end_ms) VALUES ('p1', 0, 't9', 'l1', 'T', 90000, 60000)",
      )
      .run();
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO share_tracks (share_id, idx, track_id, library_id, title, duration_ms, end_ms) VALUES ('p1', 0, 't8', 'l1', 'T', 1, 1)",
        )
        .run(),
    ).toThrow(/UNIQUE|PRIMARY/);
    sqlite.prepare("DELETE FROM libraries WHERE id = 'l1'").run();
    expect(
      (sqlite.prepare("SELECT id FROM shares ORDER BY id").all() as { id: string }[]).map(
        (r) => r.id,
      ),
    ).toEqual(["p1", "s2"]);
    sqlite.prepare("DELETE FROM shares WHERE id = 'p1'").run();
    expect(sqlite.prepare("SELECT count(*) AS n FROM share_tracks").get()).toEqual({ n: 0 });
    close();
  });
});
