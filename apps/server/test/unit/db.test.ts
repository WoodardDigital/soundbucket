import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDatabaseFile } from "../../src/db/check.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate, pendingMigrations } from "../../src/db/migrate.js";
import { appSettings, backupRuns } from "../../src/db/schema.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-db-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("database", () => {
  it("sets pragmas", () => {
    const { sqlite, close } = openDatabase(join(dir, "a.db"));
    expect(sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(sqlite.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(sqlite.pragma("synchronous", { simple: true })).toBe(1);
    close();
  });

  it("reports pending migrations, migrates, and is idempotent", () => {
    const { sqlite, db, close } = openDatabase(join(dir, "a.db"));
    expect(pendingMigrations(sqlite)).toEqual([
      "0000_init",
      "0001_auth",
      "0002_audiobooks",
      "0003_music",
      "0004_podcasts",
      "0005_album_merge_version",
      "0006_uploads",
      "0007_podcast_added_by",
      "0008_drive",
      "0009_drive_credential_set_null",
      "0010_library_purge",
      "0011_user_preferences",
      "0012_user_admin_label",
      "0013_usage_daily",
      "0014_genres",
      "0015_mb_genres",
      "0016_lidarr",
      "0017_mb_rematch",
      "0018_music_personal",
      "0019_playlist_cover",
      "0020_mcp_oauth",
      "0021_bookmarks_server_updated",
      "0022_drive_oauth_app",
      "0023_home_hidden_episodes",
      "0024_home_layouts",
      "0025_guest_album_fold",
      "0026_play_history_snapshot",
      "0027_skip_segments",
      "0028_youtube",
      "0029_youtube_worker",
      "0030_book_layout",
      "0031_sermon_preached_on",
      "0032_sermon_kind",
      "0033_shares",
      "0034_share_playlists",
      "0035_perf_indexes",
      "0036_passkeys",
      "0037_playlist_tag_play",
    ]);
    migrate(db);
    expect(pendingMigrations(sqlite)).toEqual([]);
    migrate(db);

    db.insert(appSettings).values({ key: "instance_id", value: "x" }).run();
    db.insert(backupRuns).values({ kind: "backup", startedAt: 1, ok: true }).run();
    expect(db.select().from(backupRuns).all()[0]).toMatchObject({ kind: "backup", ok: true });
    close();
  });

  it("checkDatabaseFile passes on a migrated db", () => {
    const path = join(dir, "a.db");
    const { db, close } = openDatabase(path);
    migrate(db);
    db.insert(appSettings).values({ key: "k", value: "v" }).run();
    close();
    const res = checkDatabaseFile(path);
    expect(res.ok).toBe(true);
    expect(res.problems).toEqual([]);
    expect(res.migrationCount).toBe(38);
    expect(res.tableCounts.app_settings).toBe(1);
    expect(res.tableCounts.backup_runs).toBe(0);
  });

  it("checkDatabaseFile reports missing and garbage files", () => {
    expect(checkDatabaseFile(join(dir, "missing.db")).ok).toBe(false);
    const bad = join(dir, "bad.db");
    writeFileSync(bad, "this is not a sqlite database at all".repeat(100));
    expect(checkDatabaseFile(bad).ok).toBe(false);
  });

  it("checkDatabaseFile reports foreign key violations", () => {
    const path = join(dir, "fk.db");
    const raw = new Database(path);
    raw.pragma("foreign_keys = OFF");
    raw.exec(
      "CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(pid INTEGER REFERENCES p(id));" +
        "INSERT INTO c VALUES (42);",
    );
    raw.close();
    const res = checkDatabaseFile(path);
    expect(res.ok).toBe(false);
    expect(res.problems[0]).toContain("foreign_key_check");
  });

  it("is usable from a nested directory path", () => {
    const nested = join(dir, "x", "y");
    mkdirSync(nested, { recursive: true });
    const { close } = openDatabase(join(nested, "n.db"));
    close();
  });
});
