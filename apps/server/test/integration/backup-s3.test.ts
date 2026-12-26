import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { restoreBackup } from "../../src/backup/restore.js";
import { S3BackupStore } from "../../src/backup/store.js";
import { loadConfig, type S3Settings } from "../../src/config.js";
import { appSettings } from "../../src/db/schema.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createStorage } from "../../src/runtime.js";
import {
  createS3Client,
  ObjectStore,
  ReadOnlyViolationError,
  WriteScopeViolationError,
} from "../../src/storage/s3.js";
import { makeBackupEnv } from "../helpers/backup-env.js";

let container: StartedMinioContainer | undefined;
let settings: S3Settings;
let skipReason: string | undefined;

beforeAll(async () => {
  try {
    container = await new MinioContainer(
      process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
    ).start();
  } catch (err) {
    skipReason = `no container runtime reachable (${err instanceof Error ? err.message : err})`;
    console.warn(`SKIPPING MinIO integration tests: ${skipReason}`);
    return;
  }
  settings = {
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    bucket: "backups",
    accessKeyId: container.getUsername(),
    secretAccessKey: container.getPassword(),
    forcePathStyle: true,
    readOnly: false,
  };
  const admin = new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: true,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
  });
  await admin.send(new CreateBucketCommand({ Bucket: "backups" }));
});

afterAll(async () => {
  await container?.stop();
});

describe("S3BackupStore + BackupService + restore (MinIO)", () => {
  it("create -> list -> verify -> prune -> restore round trip", async (ctx) => {
    if (skipReason) return ctx.skip();
    const objects = new ObjectStore(
      createS3Client(settings, { label: "backup" }),
      "backups",
      false,
    );
    const store = new S3BackupStore(objects, "_system/backups/");
    const env = makeBackupEnv(store, undefined, { recent: 2, weekly: 0, monthly: 0 });
    try {
      // unrelated object under the prefix must be ignored
      const junk = join(env.dir, "junk.txt");
      writeFileSync(junk, "junk");
      await objects.upload("_system/backups/readme.txt", junk);

      env.opened.db.insert(appSettings).values({ key: "before", value: "backup" }).run();
      const names: string[] = [];
      for (let i = 0; i < 3; i++) {
        env.clock.advance();
        names.push((await env.service.create("integration")).name);
      }
      const list = await env.service.list();
      expect(list.map((e) => e.name)).toEqual([names[2], names[1]]);
      expect((await objects.head(`_system/backups/${names[2]}`))?.metadata["app-version"]).toBe(
        "0.0.0-test",
      );
      expect(await env.service.verify()).toEqual({ ok: true, name: names[2] });
      expect(readdirSync(env.tmpDir)).toEqual([]);

      env.opened.db.insert(appSettings).values({ key: "after", value: "backup" }).run();
      env.opened.close();
      const res = await restoreBackup({
        store,
        dbPath: env.dbPath,
        tmpDir: env.tmpDir,
        force: true,
        logger: createSilentLogger(),
      });
      expect(res.name).toBe(names[2]);
      const db = new Database(env.dbPath, { readonly: true });
      expect(
        (db.prepare("SELECT key FROM app_settings").all() as { key: string }[]).map((r) => r.key),
      ).toEqual(["before"]);
      db.close();
    } finally {
      env.cleanup();
    }
  });

  it("a read-only ObjectStore used as a backup store refuses put and delete", async (ctx) => {
    if (skipReason) return ctx.skip();
    const ro = new ObjectStore(
      createS3Client({ ...settings, readOnly: true }, { label: "backup-ro" }),
      "backups",
      true,
    );
    const store = new S3BackupStore(ro, "_system/ro/");
    const dir = mkdtempSync(join(tmpdir(), "sb-ro-"));
    try {
      const f = join(dir, "x");
      writeFileSync(f, "x");
      await expect(
        store.put("soundbucket-2026-01-01T00-00-00-000Z.sqlite.zst", f, {}),
      ).rejects.toBeInstanceOf(ReadOnlyViolationError);
      await expect(
        store.delete("soundbucket-2026-01-01T00-00-00-000Z.sqlite.zst"),
      ).rejects.toBeInstanceOf(ReadOnlyViolationError);
      expect(await store.list()).toEqual([]); // reads still work
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("separate backup credentials (two MinIO servers, media read-only)", () => {
  it("backs up and restores through the backup client; the media client stays read-only", async (ctx) => {
    if (skipReason) return ctx.skip();
    const image = process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest";
    const bkServer = await new MinioContainer(image)
      .withUsername("backupuser")
      .withPassword("backup-secret-123")
      .start();
    const dir = mkdtempSync(join(tmpdir(), "sb-sepbk-"));
    try {
      const admin = (url: string, user: string, pass: string) =>
        new S3Client({
          endpoint: url,
          region: "us-east-1",
          forcePathStyle: true,
          credentials: { accessKeyId: user, secretAccessKey: pass },
        });
      const mediaAdmin = admin(settings.endpoint, settings.accessKeyId, settings.secretAccessKey);
      await mediaAdmin.send(new CreateBucketCommand({ Bucket: "media" }));
      const bkAdmin = admin(bkServer.getConnectionUrl(), "backupuser", "backup-secret-123");
      await bkAdmin.send(new CreateBucketCommand({ Bucket: "shared-bucket" }));

      const config = loadConfig({
        SB_S3_ENDPOINT: settings.endpoint,
        SB_S3_BUCKET: "media",
        SB_S3_ACCESS_KEY_ID: settings.accessKeyId,
        SB_S3_SECRET_ACCESS_KEY: settings.secretAccessKey,
        SB_S3_FORCE_PATH_STYLE: "true",
        SB_S3_READ_ONLY: "true",
        SB_BACKUP_S3_BUCKET: "shared-bucket",
        SB_BACKUP_S3_PREFIX: "soundbucket/backups/",
        SB_BACKUP_S3_ENDPOINT: bkServer.getConnectionUrl(),
        SB_BACKUP_S3_ACCESS_KEY_ID: "backupuser",
        SB_BACKUP_S3_SECRET_ACCESS_KEY: "backup-secret-123",
        SB_BACKUP_S3_FORCE_PATH_STYLE: "true",
        SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
        SB_PUBLIC_URL: "http://localhost:8080",
        SB_DATA_DIR: dir,
      });
      expect(config.backup.target.kind).toBe("s3");
      const storage = createStorage(config);

      // The media client is read-only: no write reaches the media server.
      const f = join(dir, "x");
      writeFileSync(f, "x");
      await expect(storage.media.upload("a.txt", f)).rejects.toBeInstanceOf(ReadOnlyViolationError);

      // The backup client works with its own key, on its own server and bucket.
      const env = makeBackupEnv(storage.backupStore);
      try {
        env.opened.db.insert(appSettings).values({ key: "sep", value: "ok" }).run();
        const made = await env.service.create("integration");
        expect((await env.service.list()).map((e) => e.name)).toEqual([made.name]);
        expect(await env.service.verify()).toEqual({ ok: true, name: made.name });
        const stored = await bkAdmin.send(
          new ListObjectsV2Command({ Bucket: "shared-bucket", Prefix: "soundbucket/backups/" }),
        );
        // The shrink guard's counts file sits next to the backups; it must not show up as a backup.
        expect(stored.Contents?.map((o) => o.Key).sort()).toEqual([
          "soundbucket/backups/backup-counts.json",
          `soundbucket/backups/${made.name}`,
        ]);
        // Nothing was written to the media bucket.
        const mediaList = await mediaAdmin.send(new ListObjectsV2Command({ Bucket: "media" }));
        expect(mediaList.KeyCount).toBe(0);

        // A backup client scoped to another prefix refuses this write.
        const outside = new S3BackupStore(
          new ObjectStore(
            createS3Client(config.backup.s3 as S3Settings, {
              label: "backup",
              backupScope: { bucket: "shared-bucket", prefix: "other/" },
            }),
            "shared-bucket",
            false,
          ),
          "soundbucket/backups/",
        );
        await expect(
          outside.put("soundbucket-2026-01-01T00-00-00-000Z.sqlite.zst", f, {}),
        ).rejects.toBeInstanceOf(WriteScopeViolationError);

        env.opened.close();
        const res = await restoreBackup({
          store: storage.backupStore,
          dbPath: env.dbPath,
          tmpDir: env.tmpDir,
          force: true,
          logger: createSilentLogger(),
        });
        expect(res.name).toBe(made.name);
        const db = new Database(env.dbPath, { readonly: true });
        expect(
          (db.prepare("SELECT key FROM app_settings").all() as { key: string }[]).map((r) => r.key),
        ).toEqual(["sep"]);
        db.close();
      } finally {
        env.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await bkServer.stop();
    }
  });
});
