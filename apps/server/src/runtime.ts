import type { BackupStore } from "./backup/store.js";
import { LocalBackupStore, S3BackupStore } from "./backup/store.js";
import type { Config, S3Settings } from "./config.js";
import type { Metrics } from "./metrics.js";
import { S3StoreRegistry, type StoreRegistry } from "./storage/registry.js";
import { createS3Client, type ObjectStore, ObjectStore as Store } from "./storage/s3.js";
import type { WriteScopeResolver } from "./storage/write-scope.js";

export interface Storage {
  media: ObjectStore;
  /** Per-library stores for reads (scan, stream, download). Same client and allowlist as `media`. */
  registry: StoreRegistry<ObjectStore>;
  /**
   * Phase 5: the only stores that ever send upload-related writes (label `uploads`). Under
   * SB_S3_READ_ONLY the read-only guard refuses every one of them.
   */
  uploads: StoreRegistry<ObjectStore>;
  backupStore: BackupStore;
}

export interface StorageOptions {
  forceReadOnlyMedia?: boolean;
  /** True for a bucket name stored on a library row (bound late: the DB opens after the clients). */
  isAllowedBucket?: (name: string) => boolean;
  /** Scope of the `uploads` client's writes (prefixes are read from the DB at call time). */
  writeScope?: WriteScopeResolver;
  onScopeViolation?: (err: Error) => void;
}

/** Wire the media ObjectStore, the registries and the backup store from config. */
export function createStorage(
  config: Config,
  metrics?: Pick<Metrics, "s3Requests">,
  opts: StorageOptions = {},
): Storage {
  const mediaSettings = opts.forceReadOnlyMedia ? { ...config.s3, readOnly: true } : config.s3;
  const mediaClient = createS3Client(mediaSettings, { label: "media", metrics });
  const allowed = (name: string) =>
    name === config.s3.bucket ||
    name === config.uploads?.userLibraryBucket ||
    (opts.isAllowedBucket?.(name) ?? false);
  // Own connection for the user-library bucket (separate key, writable) while media may stay
  // read-only. Reads and uploads of that one bucket go through this one client; every other bucket
  // is unchanged.
  const upS3 = config.uploads?.s3;
  const userBucket = upS3?.bucket;
  const userSettings = upS3 && opts.forceReadOnlyMedia ? { ...upS3, readOnly: true } : upS3;
  // Allowlist for the user-library client: writes only into the user-library bucket (the guard in
  // write-scope.ts still limits keys to library and staging prefixes, never the backup scope).
  const userScope: WriteScopeResolver | undefined =
    opts.writeScope && userBucket
      ? { ...opts.writeScope, isAllowedBucket: (b: string) => b === userBucket }
      : opts.writeScope;
  const userOverrides =
    userSettings && userBucket
      ? new Map([
          [
            userBucket,
            {
              client: createS3Client(userSettings, {
                label: "uploads",
                metrics,
                writeScope: userScope,
                onScopeViolation: opts.onScopeViolation,
              }),
              readOnly: userSettings.readOnly,
            },
          ],
        ])
      : undefined;
  const registry = new S3StoreRegistry({
    client: mediaClient,
    mediaBucket: config.s3.bucket,
    readOnly: mediaSettings.readOnly,
    isAllowedBucket: allowed,
    bucketOverrides: userOverrides,
  });
  const media = registry.media;
  const uploadsClient = createS3Client(mediaSettings, {
    label: "uploads",
    metrics,
    writeScope: opts.writeScope,
    onScopeViolation: opts.onScopeViolation,
  });
  const uploads = new S3StoreRegistry({
    client: uploadsClient,
    mediaBucket: config.s3.bucket,
    readOnly: mediaSettings.readOnly,
    isAllowedBucket: allowed,
    bucketOverrides: userOverrides,
  });
  const target = config.backup.target;
  if (target.kind === "local") {
    return { media, registry, uploads, backupStore: new LocalBackupStore(target.dir) };
  }
  const separate = config.backup.s3;
  if (target.sameBucketAsMedia && !separate) {
    return { media, registry, uploads, backupStore: new S3BackupStore(media, target.prefix) };
  }
  // The backup client: its own connection (own keys when configured), never read-only (that flag
  // protects the media bucket), and only ever allowed to write under the backup prefix.
  const backupSettings: S3Settings = separate
    ? { ...separate, bucket: target.bucket, readOnly: false }
    : { ...config.s3, bucket: target.bucket, readOnly: false };
  const backupObjects = new Store(
    createS3Client(backupSettings, {
      label: "backup",
      metrics,
      backupScope: { bucket: target.bucket, prefix: target.prefix },
    }),
    target.bucket,
    false,
  );
  return { media, registry, uploads, backupStore: new S3BackupStore(backupObjects, target.prefix) };
}
