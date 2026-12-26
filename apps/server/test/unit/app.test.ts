import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StartOptions, startApp } from "../../src/app.js";
import { BackupShutdownError } from "../../src/backup/service.js";
import { type BackupStore, LocalBackupStore } from "../../src/backup/store.js";
import { lockHolder, lockPath } from "../../src/lib/lock.js";
import { createSilentLogger } from "../../src/lib/logger.js";

// startApp with a local backup target touches no network until /readyz is called, so the
// full startup/shutdown sequence can run as a unit test.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-app-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const baseEnv = () => ({
  SB_DATA_DIR: join(dir, "data"),
  SB_HOST: "127.0.0.1",
  SB_PORT: "0",
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "x",
  SB_S3_SECRET_ACCESS_KEY: "y",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
  SB_BACKUP_TARGET: "local",
});

async function start(over: Partial<StartOptions> = {}) {
  return startApp({
    logger: createSilentLogger(),
    probe: async () => ({ ok: true, detail: "fake" }),
    catchUpDelayMs: 3_600_000,
    env: { ...baseEnv(), SB_PORT: String(await freePort()) },
    ...over,
  });
}

/** A local store whose put() blocks until `release()` is called. */
function gatedStore() {
  const inner = new LocalBackupStore(join(dir, "store"));
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let putStarted!: () => void;
  const started = new Promise<void>((r) => {
    putStarted = r;
  });
  const store: BackupStore = {
    description: "gated",
    list: () => inner.list(),
    put: async (n, f, m) => {
      putStarted();
      await gate;
      await inner.put(n, f, m);
    },
    head: (n) => inner.head(n),
    download: (n, d) => inner.download(n, d),
    delete: (n) => inner.delete(n),
  };
  return { store, release, started };
}

const settle = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("pending"), ms))]);

describe("startApp shutdown", () => {
  it("waits for an in-flight backup before closing the database, then releases the lock", async () => {
    const g = gatedStore();
    const app = await start({ backupStore: g.store });
    const backup = app.backup.create("test");
    await g.started;

    const stopping = app.stop();
    expect(await settle(stopping, 150)).toBe("pending");

    g.release();
    const made = await backup;
    await stopping;

    expect(lockHolder(lockPath(app.config.dataDir))).toBeNull();
    const db = new Database(app.config.dbPath, { readonly: true });
    const row = db.prepare("SELECT ok, name FROM backup_runs WHERE kind = 'backup'").get();
    db.close();
    // recorded: the database was still open when the backup finished
    expect(row).toEqual({ ok: 1, name: made.name });
    expect(readdirSync(app.config.tmpDir)).toEqual([]);
  });

  it("flushes pending bandwidth counters before the database closes", async () => {
    const app = await start();
    const user = app.auth.users.create({ username: "alice", passwordHash: "h" });
    app.usage.record(user.id, "download", 123);
    await app.stop();
    const db = new Database(app.config.dbPath, { readonly: true });
    const rows = db.prepare("SELECT source, bytes FROM usage_daily WHERE user_id = ?").all(user.id);
    db.close();
    expect(rows).toEqual([{ source: "download", bytes: 123 }]);
  });

  it("refuses new backup work after shutdown starts", async () => {
    const app = await start();
    const stopping = app.stop();
    await new Promise((r) => setImmediate(r));
    await expect(app.backup.verify()).rejects.toBeInstanceOf(BackupShutdownError);
    await stopping;
  });

  it("gives up waiting after the shutdown timeout", async () => {
    const g = gatedStore();
    const app = await start({ backupStore: g.store, shutdownTimeoutMs: 100 });
    const backup = app.backup.create("stuck");
    await g.started;
    await app.stop();
    expect(lockHolder(lockPath(app.config.dataDir))).toBeNull();
    g.release();
    await backup.catch(() => {}); // fails against the closed database; must not crash
  });

  it("ends inside one deadline with a stuck backup and an open connection", async () => {
    const g = gatedStore();
    const app = await start({ backupStore: g.store, shutdownTimeoutMs: 1_000 });
    const backup = app.backup.create("stuck");
    await g.started;
    // A request whose headers never finish: not idle, so a plain close would wait on it.
    const { connect } = await import("node:net");
    const port = Number(new URL(app.address).port);
    const sock = connect(port, "127.0.0.1");
    await new Promise<void>((r) => sock.once("connect", () => r()));
    sock.write("GET /api/version HTTP/1.1\r\nHost: x\r\n");
    const closedByServer = new Promise<void>((r) => sock.once("close", () => r()));
    sock.on("error", () => undefined);
    const t0 = Date.now();
    await app.stop();
    const took = Date.now() - t0;
    expect(took).toBeLessThan(1_800);
    await closedByServer;
    expect(lockHolder(lockPath(app.config.dataDir))).toBeNull();
    g.release();
    await backup.catch(() => {});
  });

  it("removes tmp leftovers from an interrupted run at startup", async () => {
    const data = join(dir, "data");
    mkdirSync(join(data, "tmp"), { recursive: true });
    writeFileSync(join(data, "tmp", "snap-2026-01-01T00-00-00-000Z.sqlite"), "x");
    writeFileSync(join(data, "soundbucket.db.restore-tmp"), "x");
    const app = await start();
    try {
      expect(readdirSync(join(data, "tmp"))).toEqual([]);
      expect(readdirSync(data)).not.toContain("soundbucket.db.restore-tmp");
    } finally {
      await app.stop();
    }
  });

  it("logs a one-time setup token while no user exists, and the token works once", async () => {
    const lines: Record<string, unknown>[] = [];
    const logger = pino(
      { level: "info" },
      { write: (l: string) => void lines.push(JSON.parse(l)) },
    );
    const app = await start({ logger });
    try {
      const warn = lines.find((l) => String(l.msg).startsWith("FIRST-RUN SETUP"));
      expect(warn?.level).toBe(40);
      const token = /: (\S+) \. /.exec(String(warn?.msg))?.[1] as string;
      expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      const res = await fetch(`${app.address}/api/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, username: "owner", password: "correct horse battery" }),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("set-cookie")).toContain("sb_session=");
      expect(app.auth.setup.isNeeded()).toBe(false);
    } finally {
      await app.stop();
    }
    // restart with a user present: no token is logged
    lines.length = 0;
    const again = await start({ logger });
    try {
      expect(lines.some((l) => String(l.msg).startsWith("FIRST-RUN SETUP"))).toBe(false);
    } finally {
      await again.stop();
    }
  });

  it("serves the auth API and counts sessions in /metrics", async () => {
    const app = await start();
    try {
      expect((await fetch(`${app.address}/api/me`)).status).toBe(401);
      const m = await (await fetch(`${app.address}/metrics`)).text();
      expect(m).toContain("sb_sessions_active 0");
      expect(m).toContain("sb_auth_logins_total");
    } finally {
      await app.stop();
    }
  });
});
