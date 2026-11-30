import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningApp, startApp } from "../../src/app.js";
import { lockHolder, lockPath } from "../../src/lib/lock.js";
import { createSilentLogger } from "../../src/lib/logger.js";

let container: StartedMinioContainer | undefined;
let skipReason: string | undefined;
const dirs: string[] = [];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  try {
    container = await new MinioContainer(
      process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
    ).start();
  } catch (err) {
    skipReason = `no container runtime reachable (${err instanceof Error ? err.message : err})`;
    console.warn(`SKIPPING serve integration tests: ${skipReason}`);
    return;
  }
  const admin = new S3Client({
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: container.getUsername(), secretAccessKey: container.getPassword() },
  });
  for (const Bucket of ["media", "backups"]) await admin.send(new CreateBucketCommand({ Bucket }));
});

afterAll(async () => {
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function boot(dataDir: string, extra: Record<string, string> = {}): Promise<RunningApp> {
  const port = await freePort();
  return startApp({
    logger: createSilentLogger(),
    probe: async () => ({ ok: true, detail: "ffprobe (fake)" }),
    catchUpDelayMs: 3_600_000,
    env: {
      SB_DATA_DIR: dataDir,
      SB_HOST: "127.0.0.1",
      SB_PORT: String(port),
      SB_S3_ENDPOINT: container?.getConnectionUrl() ?? "",
      SB_S3_BUCKET: "media",
      SB_S3_ACCESS_KEY_ID: container?.getUsername() ?? "",
      SB_S3_SECRET_ACCESS_KEY: container?.getPassword() ?? "",
      SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
      SB_PUBLIC_URL: "https://sb.example.test",
      SB_S3_FORCE_PATH_STYLE: "true",
      SB_BACKUP_S3_BUCKET: "backups",
      SB_METRICS_TOKEN: METRICS_BEARER,
      ...extra,
    },
  });
}

/** Random per run: /readyz shows its check detail only with this bearer. */
const METRICS_BEARER = randomBytes(16).toString("hex");
const bearer = { headers: { authorization: `Bearer ${METRICS_BEARER}` } };

const instanceId = (dbPath: string) => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.prepare("SELECT value FROM app_settings WHERE key = 'instance_id'").get() as {
        value: string;
      }
    ).value;
  } finally {
    db.close();
  }
};

describe("serve (full app against MinIO)", () => {
  it("boots, serves, backs up, shuts down, then auto-restores on an empty data dir", async (ctx) => {
    if (skipReason) return ctx.skip();
    const dir1 = mkdtempSync(join(tmpdir(), "sb-serve1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "sb-serve2-"));
    dirs.push(dir1, dir2);

    const app = await boot(dir1);
    const id1 = (() => {
      const db = new Database(app.config.dbPath, { readonly: true });
      const row = db.prepare("SELECT value FROM app_settings WHERE key='instance_id'").get() as {
        value: string;
      };
      db.close();
      return row.value;
    })();
    expect(id1).toMatch(/^[0-9a-f-]{36}$/);
    expect(lockHolder(lockPath(dir1))).toBe(process.pid);

    expect((await fetch(`${app.address}/healthz`)).status).toBe(200);
    const ready = await fetch(`${app.address}/readyz`, bearer);
    expect(ready.status).toBe(200);
    const body = (await ready.json()) as { checks: Record<string, { ok: boolean }> };
    expect(body.checks.storage?.ok).toBe(true);
    const metrics = await (await fetch(`${app.address}/metrics`, bearer)).text();
    expect(metrics).toContain("sb_build_info");
    expect(metrics).toContain("sb_s3_read_only 0");

    const made = await app.backup.create("integration");
    expect((await app.backup.list()).map((e) => e.name)).toContain(made.name);
    expect(await app.backup.verify()).toMatchObject({ ok: true });

    await app.stop();
    expect(lockHolder(lockPath(dir1))).toBeNull();
    await expect(fetch(`${app.address}/healthz`)).rejects.toThrow();
    expect(instanceId(app.config.dbPath)).toBe(id1);

    // fresh host: empty data dir, auto-restore from the backup bucket
    const restored = await boot(dir2, { SB_AUTO_RESTORE: "true" });
    try {
      expect(instanceId(restored.config.dbPath)).toBe(id1);
      expect((await fetch(`${restored.address}/readyz`)).status).toBe(200);
    } finally {
      await restored.stop();
    }

    // auto-restore with no DB and no backups anywhere is a fresh start, not an error
    const dir3 = mkdtempSync(join(tmpdir(), "sb-serve3-"));
    dirs.push(dir3);
    const fresh = await boot(dir3, {
      SB_AUTO_RESTORE: "true",
      SB_BACKUP_S3_PREFIX: "_system/empty/",
    });
    try {
      expect(instanceId(fresh.config.dbPath)).not.toBe(id1);
    } finally {
      await fresh.stop();
    }
  });
});
