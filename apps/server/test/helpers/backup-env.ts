import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupService } from "../../src/backup/service.js";
import type { BackupStore } from "../../src/backup/store.js";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";

export interface BackupEnv {
  dir: string;
  dbPath: string;
  tmpDir: string;
  opened: OpenedDb;
  metrics: ReturnType<typeof createMetrics>;
  clock: { t: number; now: () => Date; advance: (ms?: number) => void };
  service: BackupService;
  cleanup: () => void;
}

export function makeBackupEnv(
  store: BackupStore,
  dir = mkdtempSync(join(tmpdir(), "sb-bk-")),
  retention = { recent: 14, weekly: 8, monthly: 6 },
): BackupEnv {
  const dbPath = join(dir, "data", "soundbucket.db");
  const tmpDir = join(dir, "data", "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const opened = openDatabase(dbPath);
  migrate(opened.db);
  const metrics = createMetrics({ version: "test", dbPath });
  const clock = {
    t: Date.UTC(2026, 0, 1, 12),
    now: () => new Date(clock.t),
    advance: (ms = 60_000) => {
      clock.t += ms;
    },
  };
  const service = new BackupService({
    sqlite: opened.sqlite,
    store,
    logger: createSilentLogger(),
    metrics,
    now: clock.now,
    tmpDir,
    appVersion: "0.0.0-test",
    retention,
  });
  return {
    dir,
    dbPath,
    tmpDir,
    opened,
    metrics,
    clock,
    service,
    cleanup: () => {
      try {
        opened.close();
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
