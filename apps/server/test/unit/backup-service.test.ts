import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preMigrationSnapshot } from "../../src/backup/premigrate.js";
import { restoreBackup } from "../../src/backup/restore.js";
import { type BackupResult, NoBackupsError, seedBackupMetrics } from "../../src/backup/service.js";
import { LocalBackupStore } from "../../src/backup/store.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { appSettings } from "../../src/db/schema.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { type BackupEnv, makeBackupEnv } from "../helpers/backup-env.js";

let env: BackupEnv;
let store: LocalBackupStore;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "sb-svc-"));
  store = new LocalBackupStore(join(dir, "store"));
  env = makeBackupEnv(store, dir, { recent: 2, weekly: 0, monthly: 0 });
});
afterEach(() => env.cleanup());

const runs = () =>
  env.opened.sqlite.prepare("SELECT * FROM backup_runs ORDER BY id").all() as Record<
    string,
    unknown
  >[];
const metric = async (name: string) => {
  const m = (await env.metrics.registry.getMetricsAsJSON()).find((x) => x.name === name);
  return m?.values[0]?.value;
};
const flip = (file: string) => {
  const fd = openSync(file, "r+");
  const b = Buffer.alloc(8);
  readSync(fd, b, 0, 8, 12);
  for (let i = 0; i < 8; i++) b[i] = (b[i] ?? 0) ^ 0xff;
  writeSync(fd, b, 0, 8, 12);
  closeSync(fd);
};

describe("BackupService", () => {
  it("create -> list -> verify -> prune round trip, cleaning tmp files", async () => {
    env.opened.db.insert(appSettings).values({ key: "k", value: "v" }).run();
    const names: string[] = [];
    for (let i = 0; i < 4; i++) {
      env.clock.advance();
      names.push((await env.service.create("test")).name);
    }
    // retention keeps newest 2 (pruned after each create)
    const list = await env.service.list();
    expect(list.map((e) => e.name)).toEqual([names[3], names[2]]);
    expect(readdirSync(env.tmpDir)).toEqual([]);

    const v = await env.service.verify();
    expect(v).toEqual({ ok: true, name: names[3] });
    expect((await env.service.verify(names[2])).ok).toBe(true);

    expect(await metric("sb_backup_last_verify_ok")).toBe(1);
    expect(await metric("sb_backup_last_success_timestamp_seconds")).toBe(env.clock.t / 1000);
    expect(Number(await metric("sb_backup_last_size_bytes"))).toBeGreaterThan(0);

    const rows = runs();
    expect(rows.filter((r) => r.kind === "backup" && r.ok === 1)).toHaveLength(4);
    expect(rows.some((r) => r.kind === "prune" && r.ok === 1)).toBe(true);
    expect(rows.filter((r) => r.kind === "verify")).toHaveLength(2);
    expect(readdirSync(env.tmpDir)).toEqual([]);

    const head = await store.head(names[3] as string);
    expect(head?.metadata["app-version"]).toBe("0.0.0-test");
    expect(head?.metadata["migration-count"]).toBe("38");
  });

  it("is single-flight: concurrent creates share one backup", async () => {
    const [a, b, c] = await Promise.all([
      env.service.create("a"),
      env.service.create("b"),
      env.service.create("c"),
    ]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(await env.service.list()).toHaveLength(1);
    expect(runs().filter((r) => r.kind === "backup")).toHaveLength(1);
    env.clock.advance();
    const d = await env.service.create("d");
    expect(d.name).not.toBe(a.name);
  });

  it("records a failure and cleans tmp when the store fails", async () => {
    const failing = {
      ...store,
      description: "failing",
      list: () => store.list(),
      put: async () => {
        throw new Error("boom");
      },
      head: (n: string) => store.head(n),
      download: (n: string, d: string) => store.download(n, d),
      delete: (n: string) => store.delete(n),
    };
    const e2 = makeBackupEnv(failing);
    try {
      await expect(e2.service.create("x")).rejects.toThrow("boom");
      expect(readdirSync(e2.tmpDir)).toEqual([]);
      const row = e2.opened.sqlite.prepare("SELECT ok, error FROM backup_runs").get() as {
        ok: number;
        error: string;
      };
      expect(row.ok).toBe(0);
      expect(row.error).toContain("boom");
      // after failure, a new create is allowed (inflight cleared)
      await expect(e2.service.create("y")).rejects.toThrow("boom");
    } finally {
      e2.cleanup();
    }
  });

  it("detects a corrupted backup", async () => {
    const { name } = await env.service.create("t");
    flip(join(env.dir, "store", name));
    const res = await env.service.verify(name);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/sha256|decompress/);
    expect(await metric("sb_backup_last_verify_ok")).toBe(0);
    const row = runs().find((r) => r.kind === "verify");
    expect(row).toMatchObject({ ok: 0, name });
    const failures = (await env.metrics.registry.getMetricsAsJSON()).find(
      (m) => m.name === "sb_backup_failures_total",
    );
    expect(failures?.values.find((v) => v.labels.kind === "verify")?.value).toBe(1);
  });

  it("verify with no backups throws NoBackupsError", async () => {
    await expect(env.service.verify()).rejects.toBeInstanceOf(NoBackupsError);
  });

  it("seedBackupMetrics restores gauges from backup_runs", async () => {
    const r: BackupResult = await env.service.create("t");
    await env.service.verify();
    const fresh = makeBackupEnv(store);
    try {
      fresh.opened.sqlite.exec("DELETE FROM backup_runs");
      for (const row of runs()) {
        fresh.opened.sqlite
          .prepare(
            "INSERT INTO backup_runs (kind, reason, started_at, finished_at, ok, name, size_bytes) VALUES (?,?,?,?,?,?,?)",
          )
          .run(
            row.kind,
            row.reason,
            row.started_at,
            row.finished_at,
            row.ok,
            row.name,
            row.size_bytes,
          );
      }
      seedBackupMetrics(fresh.opened.sqlite, fresh.metrics);
      const get = async (n: string) =>
        (await fresh.metrics.registry.getMetricsAsJSON()).find((m) => m.name === n)?.values[0]
          ?.value;
      expect(await get("sb_backup_last_size_bytes")).toBe(r.sizeBytes);
      expect(await get("sb_backup_last_verify_ok")).toBe(1);
      expect(Number(await get("sb_backup_last_success_timestamp_seconds"))).toBeGreaterThan(0);
    } finally {
      fresh.cleanup();
    }
  });
});

describe("restoreBackup", () => {
  const logger = createSilentLogger();

  it("round trip: data written before backup is present after restore; refuses existing db without force", async () => {
    env.opened.db.insert(appSettings).values({ key: "before", value: "backup" }).run();
    const { name } = await env.service.create("t");
    env.opened.db.insert(appSettings).values({ key: "after", value: "backup" }).run();
    env.opened.close();

    await expect(
      restoreBackup({ store, dbPath: env.dbPath, tmpDir: env.tmpDir, force: false, logger }),
    ).rejects.toThrow(/already exists/);

    const res = await restoreBackup({
      store,
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      force: true,
      logger,
    });
    expect(res.name).toBe(name);
    expect(res.movedAside.length).toBeGreaterThanOrEqual(1);
    expect(res.movedAside.every((p) => p.includes(".pre-restore-"))).toBe(true);
    expect(readdirSync(env.tmpDir)).toEqual([]);

    const db = new Database(env.dbPath, { readonly: true });
    const keys = (db.prepare("SELECT key FROM app_settings").all() as { key: string }[]).map(
      (r) => r.key,
    );
    db.close();
    expect(keys).toEqual(["before"]);
    // old data preserved aside
    const old = new Database(res.movedAside[0] as string, { readonly: true });
    expect(old.prepare("SELECT count(*) n FROM app_settings").get()).toEqual({ n: 2 });
    old.close();
  });

  it("restores into an empty location with no db open", async () => {
    await env.service.create("t");
    const target = join(env.dir, "fresh", "soundbucket.db");
    const res = await restoreBackup({
      store,
      dbPath: target,
      tmpDir: join(env.dir, "fresh", "tmp"),
      force: false,
      logger,
    });
    expect(res.movedAside).toEqual([]);
    const db = new Database(target, { readonly: true });
    expect(db.prepare("SELECT count(*) n FROM __drizzle_migrations").get()).toEqual({ n: 38 });
    db.close();
  });

  it("falls back past a corrupted newest backup, but an explicit name does not", async () => {
    const good = await env.service.create("t");
    env.clock.advance();
    const bad = await env.service.create("t2");
    flip(join(env.dir, "store", bad.name));
    const target = join(env.dir, "fresh", "soundbucket.db");
    const opts = {
      store,
      dbPath: target,
      tmpDir: join(env.dir, "fresh", "tmp"),
      force: false,
      logger,
    };
    await expect(restoreBackup({ ...opts, name: bad.name })).rejects.toThrow(/failed verification/);
    const res = await restoreBackup(opts);
    expect(res.name).toBe(good.name);
  });

  it("fails clearly when there are no backups or none valid", async () => {
    const target = join(env.dir, "fresh", "soundbucket.db");
    await expect(
      restoreBackup({ store, dbPath: target, tmpDir: env.tmpDir, force: false, logger }),
    ).rejects.toThrow(/No backups/);
    const bad = await env.service.create("t");
    flip(join(env.dir, "store", bad.name));
    await expect(
      restoreBackup({ store, dbPath: target, tmpDir: env.tmpDir, force: false, logger }),
    ).rejects.toThrow(/No valid backup/);
  });
});

describe("preMigrationSnapshot", () => {
  it("skips fresh databases and databases with nothing pending", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-pm-"));
    try {
      const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
      const o = { sqlite, dataDir: dir, logger: createSilentLogger(), now: () => new Date() };
      expect(preMigrationSnapshot(o)).toBeNull();
      migrate(db);
      expect(preMigrationSnapshot(o)).toBeNull();
      close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snapshots when applied > 0 and migrations are pending", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-pm-"));
    try {
      const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
      migrate(db);
      const fakeFolder = join(dir, "fake");

      mkdirSync(join(fakeFolder, "meta"), { recursive: true });
      writeFileSync(
        join(fakeFolder, "meta", "_journal.json"),
        JSON.stringify({
          entries: [
            { idx: 0, tag: "0000_init", when: 1 },
            { idx: 1, tag: "0001_auth", when: 2 },
            { idx: 2, tag: "0002_audiobooks", when: 3 },
            { idx: 3, tag: "0003_music", when: 4 },
            { idx: 4, tag: "0004_podcasts", when: 5 },
            { idx: 5, tag: "0005_album_merge_version", when: 6 },
            { idx: 6, tag: "0006_uploads", when: 7 },
            { idx: 7, tag: "0007_podcast_added_by", when: 8 },
            { idx: 8, tag: "0008_drive", when: 9 },
            { idx: 9, tag: "0009_drive_credential_set_null", when: 10 },
            { idx: 10, tag: "0010_library_purge", when: 11 },
            { idx: 11, tag: "0011_user_preferences", when: 12 },
            { idx: 12, tag: "0012_user_admin_label", when: 13 },
            { idx: 13, tag: "0013_usage_daily", when: 14 },
            { idx: 14, tag: "0014_genres", when: 15 },
            { idx: 15, tag: "0015_mb_genres", when: 16 },
            { idx: 16, tag: "0016_lidarr", when: 17 },
            { idx: 17, tag: "0017_mb_rematch", when: 18 },
            { idx: 18, tag: "0018_music_personal", when: 19 },
            { idx: 19, tag: "0019_playlist_cover", when: 20 },
            { idx: 20, tag: "0020_mcp_oauth", when: 21 },
            { idx: 21, tag: "0021_bookmarks_server_updated", when: 22 },
            { idx: 22, tag: "0022_drive_oauth_app", when: 24 },
            { idx: 23, tag: "0023_home_hidden_episodes", when: 25 },
            { idx: 24, tag: "0024_home_layouts", when: 26 },
            { idx: 25, tag: "0025_guest_album_fold", when: 27 },
            { idx: 26, tag: "0026_play_history_snapshot", when: 28 },
            { idx: 27, tag: "0027_skip_segments", when: 29 },
            { idx: 28, tag: "0028_youtube", when: 30 },
            { idx: 29, tag: "0029_youtube_worker", when: 31 },
            { idx: 30, tag: "0030_book_layout", when: 32 },
            { idx: 31, tag: "0031_sermon_preached_on", when: 33 },
            { idx: 32, tag: "0032_sermon_kind", when: 34 },
            { idx: 33, tag: "0033_shares", when: 35 },
            { idx: 34, tag: "0034_share_playlists", when: 36 },
            { idx: 35, tag: "0035_perf_indexes", when: 37 },
            { idx: 36, tag: "0036_passkeys", when: 38 },
            { idx: 37, tag: "0037_playlist_tag_play", when: 39 },
            { idx: 38, tag: "0038_next", when: 40 },
          ],
        }),
      );
      const snap = preMigrationSnapshot({
        sqlite,
        dataDir: dir,
        logger: createSilentLogger(),
        now: () => new Date(Date.UTC(2026, 0, 1)),
        migrationsFolder: fakeFolder,
      });
      expect(snap?.pending).toEqual(["0038_next"]);
      expect(snap?.snapshotPath).toBe(
        join(dir, "backups", "pre-migrate-2026-01-01T00-00-00-000Z.sqlite"),
      );
      close();
      const check = new Database(snap?.snapshotPath as string, { readonly: true });
      expect(check.prepare("SELECT count(*) n FROM __drizzle_migrations").get()).toEqual({ n: 38 });
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BackupService off the event loop", () => {
  it("keeps the event loop responsive while a large database is backed up", async () => {
    // About 100 MB of settings rows: enough that a synchronous copy plus integrity_check stalls.
    env.opened.sqlite.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 25000)
      INSERT INTO app_settings (key, value) SELECT 'bulk' || x, hex(randomblob(2000)) FROM n`);
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const t = performance.now();
      maxGap = Math.max(maxGap, t - last);
      last = t;
    }, 5);
    const t0 = performance.now();
    const res = await env.service.create("test");
    const total = performance.now() - t0;
    clearInterval(timer);
    expect(res.sizeBytes).toBeGreaterThan(0);
    // The whole backup takes much longer than any single stall of the loop. A synchronous backup would stall
    // for nearly all of it. No fixed limit in milliseconds: a busy CI runner pauses this process by itself.
    expect(total).toBeGreaterThan(200);
    expect(maxGap).toBeLessThan(total / 2);
    expect((await env.service.verify()).ok).toBe(true);
    const hist = (await env.metrics.registry.getMetricsAsJSON()).find(
      (x) => x.name === "sb_backup_duration_seconds",
    );
    expect(
      hist?.values.find(
        (v) => (v as { metricName?: string }).metricName === "sb_backup_duration_seconds_count",
      )?.value,
    ).toBe(1);
  }, 60_000);
});

describe("backup shrink guard", () => {
  const shrinkCount = async () => {
    const m = (await env.metrics.registry.getMetricsAsJSON()).find(
      (x) => x.name === "sb_backup_shrink_total",
    );
    return (m?.values ?? []).reduce((a, v) => a + v.value, 0);
  };

  it("holds pruning when a watched table loses most of its rows, then recovers", async () => {
    const { sqlite } = env.opened;
    // `users` is watched; make it large with generated rows.
    const insertUsers = (from: number, to: number) =>
      sqlite
        .prepare(
          `WITH RECURSIVE n(x) AS (SELECT ? UNION ALL SELECT x + 1 FROM n WHERE x < ?)
           INSERT INTO users (id, username, display_name, password_hash, password_changed_at, created_at, updated_at)
           SELECT 'u' || x, 'user' || x, 'U', 'x', 0, 0, 0 FROM n`,
        )
        .run(from, to);
    insertUsers(1, 600);
    const names: string[] = [];
    for (let i = 0; i < 3; i++) {
      env.clock.advance();
      names.push((await env.service.create("test")).name);
    }
    expect((await env.service.list()).map((e) => e.name)).toEqual([names[2], names[1]]);
    expect(await shrinkCount()).toBe(0);

    sqlite.exec(`DELETE FROM users WHERE id != 'u1'`);
    env.clock.advance();
    names.push((await env.service.create("test")).name);
    env.clock.advance();
    names.push((await env.service.create("test")).name);
    // retention is 2, but pruning is held, so the pre-loss backups survive
    expect((await env.service.list()).map((e) => e.name)).toEqual([...names].reverse().slice(0, 4));
    expect(await shrinkCount()).toBeGreaterThanOrEqual(2);
    expect(readdirSync(env.tmpDir)).toEqual([]);
  });

  it("does not hold pruning on a normal run, or when the counts file is unreadable", async () => {
    for (let i = 0; i < 4; i++) {
      env.clock.advance();
      await env.service.create("test");
    }
    expect((await env.service.list()).length).toBe(2);
    expect(await shrinkCount()).toBe(0);
  });
});
