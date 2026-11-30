/**
 * The write-scope guard (PHASE5-SPEC 5a.2, hard rule 6): an allowlist of (command, key scope) for
 * the one S3 client that ever writes media objects. Never a denylist: a command that is not named
 * here is refused. Library prefixes are read at call time, so a library created a moment ago is
 * valid at once and one deleted a moment ago is invalid at once.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

/**
 * Prefixes of the libraries whose objects live in S3 `bucket`. Drive libraries have a virtual prefix
 * (`drive/<id>/`) and no S3 objects: nothing under it is ever a valid write target for the S3 client.
 */
export function s3LibraryPrefixes(db: Db, mediaBucket: string, bucket: string): string[] {
  return db
    .all<{ prefix: string }>(
      sql`SELECT prefix FROM libraries WHERE kind != 'podcast'
          AND storage_type != 'gdrive'
          AND COALESCE(bucket, ${mediaBucket}) = ${bucket}`,
    )
    .map((r) => r.prefix);
}

export class WriteScopeViolationError extends Error {
  constructor(
    readonly operation: string,
    readonly reason: string,
  ) {
    super(`Refusing S3 operation ${operation}: ${reason}`);
    this.name = "WriteScopeViolationError";
  }
}

export interface WriteScopeResolver {
  /** Buckets any write may target (media bucket, user-library bucket, buckets of library rows). */
  isAllowedBucket(bucket: string): boolean;
  /** Staging prefix, always ending with `/`. */
  stagingPrefix: string;
  /** Prefixes of existing, non-podcast libraries in `bucket`, read from the DB now. */
  libraryPrefixes(bucket: string): string[];
  /**
   * Prefixes of every existing library in `bucket`, podcast libraries included. Only `DeleteObjects`
   * (library purge) reads it; falls back to `libraryPrefixes` when a resolver does not provide it.
   */
  allLibraryPrefixes?(bucket: string): string[];
  /**
   * The backup bucket + prefix when backups go to S3. Backups have their own client; the media
   * client must never write, copy or delete there, whatever a library row says.
   */
  backupScope?: BackupScope;
}

/** Where the backup client may write: one bucket, one key prefix (ending with `/`). */
export interface BackupScope {
  bucket: string;
  prefix: string;
}

/** Commands the backup store sends that change the bucket (lib-storage `Upload` picks single or multipart). */
const BACKUP_WRITES = new Set([
  "PutObjectCommand",
  "CreateMultipartUploadCommand",
  "UploadPartCommand",
  "CompleteMultipartUploadCommand",
  "AbortMultipartUploadCommand",
  "DeleteObjectCommand",
]);

/**
 * Guard for the backup client (allowlist): reads anywhere, writes and deletes only to a key under
 * the backup prefix of the backup bucket. Anything else, including batch deletes and copies, is refused.
 */
export function assertBackupWriteInScope(
  commandName: string,
  input: { Bucket?: string; Key?: string },
  scope: BackupScope,
): void {
  if (READS.has(commandName)) return;
  const refuse = (why: string): never => {
    throw new WriteScopeViolationError(commandName || "(unknown)", why);
  };
  if (!BACKUP_WRITES.has(commandName)) refuse("command is not allowed for backups");
  if (input.Bucket !== scope.bucket) refuse("bucket is not the backup bucket");
  const key = input.Key ?? "";
  const bad = unsafeKey(key);
  if (bad) refuse(bad);
  if (!key.startsWith(scope.prefix)) refuse("key is outside the backup prefix");
}

function refuseBackupArea(
  scope: WriteScopeResolver,
  bucket: string,
  key: string,
  refuse: (why: string) => never,
): void {
  const b = scope.backupScope;
  if (b && bucket === b.bucket && key.startsWith(b.prefix)) {
    refuse("the backup prefix is never in scope for the media client");
  }
}

/** Most keys one `DeleteObjects` call may carry (the S3 limit). */
export const DELETE_OBJECTS_MAX = 1000;

type DeleteBatch = { Objects?: { Key?: string; VersionId?: string }[] };

/**
 * `DeleteObjects` (library purge only): a bounded batch of plain keys, each under the prefix of an
 * existing library in an allowed bucket, never staging and never `_system/`. No `VersionId`.
 */
function assertBatchDelete(
  input: { Bucket?: string; Delete?: DeleteBatch },
  scope: WriteScopeResolver,
  refuse: (why: string) => never,
): void {
  const bucket = input.Bucket;
  if (!bucket || !scope.isAllowedBucket(bucket)) refuse("bucket is not allowed");
  const objects = input.Delete?.Objects ?? [];
  if (objects.length === 0 || objects.length > DELETE_OBJECTS_MAX) refuse("bad batch size");
  const prefixes = (scope.allLibraryPrefixes ?? scope.libraryPrefixes)(bucket as string);
  for (const o of objects) {
    const key = o.Key ?? "";
    const bad = unsafeKey(key);
    if (bad) refuse(bad);
    if (o.VersionId) refuse("versioned deletes are not allowed");
    if (key.startsWith("_system/")) refuse("_system/ is never in scope");
    refuseBackupArea(scope, bucket as string, key, refuse);
    if (key.startsWith(scope.stagingPrefix)) refuse("key is inside the staging prefix");
    if (!prefixes.some((p) => key.startsWith(p))) refuse("key is outside every library prefix");
  }
}

/** Commands that read: allowed on any key (the media client's read-only list plus multipart reads). */
const READS = new Set([
  "HeadObjectCommand",
  "GetObjectCommand",
  "ListObjectsV2Command",
  "ListPartsCommand",
  "ListMultipartUploadsCommand",
  "HeadBucketCommand",
  "GetBucketLifecycleConfigurationCommand",
]);
const STAGING_ONLY = new Set([
  "CreateMultipartUploadCommand",
  "UploadPartCommand",
  "CompleteMultipartUploadCommand",
  "AbortMultipartUploadCommand",
]);

/** Keys that could escape or confuse a prefix check. */
export function unsafeKey(key: string): string | null {
  if (typeof key !== "string" || key.length === 0) return "empty key";
  if (key.startsWith("/")) return "leading slash";
  if (key.includes("\u0000")) return "NUL in key";
  if (key.includes("..")) return "'..' in key";
  if (key.includes("//")) return "'//' in key";
  if (Buffer.byteLength(key, "utf8") > 1024) return "key too long";
  return null;
}

function decodeCopySource(raw: string): { bucket: string; key: string } | null {
  let s = raw;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (s.startsWith("/")) s = s.slice(1);
  const i = s.indexOf("/");
  if (i <= 0) return null;
  return { bucket: s.slice(0, i), key: s.slice(i + 1) };
}

/**
 * Throws `WriteScopeViolationError` unless the command is a read, or a write inside the staging
 * prefix, or a publish/delete inside a library prefix, in an allowed bucket.
 */
export function assertWriteInScope(
  commandName: string,
  input: { Bucket?: string; Key?: string; CopySource?: string; Delete?: DeleteBatch },
  scope: WriteScopeResolver,
): void {
  function refuse(why: string): never {
    throw new WriteScopeViolationError(commandName || "(unknown)", why);
  }
  if (READS.has(commandName)) return;
  if (commandName === "DeleteObjectsCommand") {
    assertBatchDelete(input, scope, refuse);
    return;
  }
  const writes = STAGING_ONLY.has(commandName) || commandName === "DeleteObjectCommand";
  if (!writes && commandName !== "CopyObjectCommand") refuse("command is not allowed");

  const bucket = input.Bucket;
  if (!bucket || !scope.isAllowedBucket(bucket)) refuse("bucket is not allowed");
  const key = input.Key ?? "";
  const bad = unsafeKey(key);
  if (bad) refuse(bad);
  if (key.startsWith("_system/")) refuse("_system/ is never in scope");
  refuseBackupArea(scope, bucket, key, refuse);
  const staging = scope.stagingPrefix;
  const inLibrary = () => scope.libraryPrefixes(bucket).some((p) => key.startsWith(p));

  if (STAGING_ONLY.has(commandName)) {
    if (!key.startsWith(staging)) refuse("key is outside the staging prefix");
    return;
  }
  if (commandName === "DeleteObjectCommand") {
    if (key.startsWith(staging) || inLibrary()) return;
    refuse("key is outside the staging prefix and every library prefix");
  }
  // CopyObject: out of staging, into a library of the same bucket.
  const src = decodeCopySource(input.CopySource ?? "");
  if (!src) refuse("unreadable CopySource");
  if (src.bucket !== bucket) refuse("CopySource is in another bucket");
  const srcBad = unsafeKey(src.key);
  if (srcBad) refuse(`CopySource: ${srcBad}`);
  if (!src.key.startsWith(staging)) refuse("CopySource is outside the staging prefix");
  if (key.startsWith(staging) || !inLibrary()) refuse("destination is not a library prefix");
}
