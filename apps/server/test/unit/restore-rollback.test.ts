import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

// Make the final "rename restored file into place" step fail, as a full disk or a permissions
// problem would, after the existing database has already been moved aside.
const failRenameTo = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (to === failRenameTo.path && from.endsWith(".restore-tmp")) {
        throw Object.assign(new Error("EIO: simulated"), { code: "EIO" });
      }
      return real.rename(from, to);
    },
  };
});

const { restoreBackup } = await import("../../src/backup/restore.js");
const { LocalBackupStore } = await import("../../src/backup/store.js");
const { appSettings } = await import("../../src/db/schema.js");
const { createSilentLogger } = await import("../../src/lib/logger.js");
const { makeBackupEnv } = await import("../helpers/backup-env.js");

let cleanup: (() => void) | undefined;
afterEach(() => {
  failRenameTo.path = undefined;
  cleanup?.();
});

describe("restoreBackup failure after moving the database aside", () => {
  it("puts the previous database (and its WAL) back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-rb-"));
    const store = new LocalBackupStore(join(dir, "store"));
    const env = makeBackupEnv(store, dir);
    cleanup = env.cleanup;
    await env.service.create("t");
    env.opened.db.insert(appSettings).values({ key: "live", value: "data" }).run();
    // keep the connection open so -wal and -shm exist, like a crashed server would leave them
    expect(existsSync(`${env.dbPath}-wal`)).toBe(true);

    failRenameTo.path = env.dbPath;
    await expect(
      restoreBackup({
        store,
        dbPath: env.dbPath,
        tmpDir: env.tmpDir,
        force: true,
        logger: createSilentLogger(),
      }),
    ).rejects.toThrow(/simulated/);

    const files = readdirSync(join(dir, "data"));
    expect(files.filter((f) => f.includes("pre-restore") || f.includes("restore-tmp"))).toEqual([]);
    expect(files).toEqual(expect.arrayContaining(["soundbucket.db", "soundbucket.db-wal"]));
    env.opened.close(); // checkpoints the WAL back into the restored-in-place original
    const db = new Database(env.dbPath, { readonly: true });
    expect(db.prepare("SELECT value FROM app_settings WHERE key = 'live'").get()).toEqual({
      value: "data",
    });
    db.close();
  });
});
