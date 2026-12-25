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
        SB_SHARES_DIR: "/clips",
      }).shares,
    ).toEqual({
      enabled: false,
      maxMusicSeconds: 600,
      maxSpokenSeconds: 7200,
      ttlDays: 365,
      maxActivePerUser: 5,
      dir: "/clips",
    });
    for (const [k, v] of [
      ["SB_SHARE_MAX_MUSIC_SECONDS", "4"],
      ["SB_SHARE_MAX_MUSIC_SECONDS", "601"],
      ["SB_SHARE_MAX_SPOKEN_SECONDS", "7201"],
      ["SB_SHARE_TTL_DAYS", "0"],
      ["SB_SHARE_TTL_DAYS", "366"],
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
    expect(journal.entries.at(-1)?.tag).toBe("0033_shares");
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
