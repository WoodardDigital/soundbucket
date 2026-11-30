import { DeleteObjectsCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import type { S3Settings } from "../../src/config.js";
import { createS3Client } from "../../src/storage/s3.js";
import {
  assertBackupWriteInScope,
  assertWriteInScope,
  type WriteScopeResolver,
  WriteScopeViolationError,
} from "../../src/storage/write-scope.js";

const backup = { bucket: "shared-bucket", prefix: "soundbucket/backups/" };

describe("backup client scope", () => {
  const ok = (cmd: string, input: { Bucket?: string; Key?: string }) =>
    expect(() => assertBackupWriteInScope(cmd, input, backup)).not.toThrow();
  const refused = (cmd: string, input: { Bucket?: string; Key?: string }) =>
    expect(() => assertBackupWriteInScope(cmd, input, backup)).toThrow(WriteScopeViolationError);

  it("allows writes and deletes under the backup prefix of the backup bucket", () => {
    for (const cmd of [
      "PutObjectCommand",
      "CreateMultipartUploadCommand",
      "UploadPartCommand",
      "CompleteMultipartUploadCommand",
      "AbortMultipartUploadCommand",
      "DeleteObjectCommand",
    ]) {
      ok(cmd, { Bucket: "shared-bucket", Key: "soundbucket/backups/x.sqlite.zst" });
    }
  });

  it("refuses writes outside the prefix, in another bucket, or with unsafe keys", () => {
    refused("PutObjectCommand", { Bucket: "shared-bucket", Key: "other/x" });
    refused("PutObjectCommand", { Bucket: "shared-bucket", Key: "soundbucket/backups" });
    refused("PutObjectCommand", { Bucket: "media", Key: "soundbucket/backups/x" });
    refused("DeleteObjectCommand", { Bucket: "shared-bucket", Key: "soundbucket/backups/../x" });
    refused("PutObjectCommand", { Bucket: "shared-bucket" });
  });

  it("refuses every other command (copy, batch delete, bucket config)", () => {
    for (const cmd of ["CopyObjectCommand", "DeleteObjectsCommand", "PutBucketCorsCommand"]) {
      refused(cmd, { Bucket: "shared-bucket", Key: "soundbucket/backups/x" });
    }
  });

  it("allows reads", () => {
    for (const cmd of ["GetObjectCommand", "HeadObjectCommand", "ListObjectsV2Command"]) {
      ok(cmd, { Bucket: "shared-bucket", Key: "anything" });
    }
  });

  it("the real client refuses an out-of-scope write before any network I/O", async () => {
    const settings: S3Settings = {
      endpoint: "http://127.0.0.1:9", // closed port: a network attempt would not be our error
      region: "us-east-1",
      bucket: "shared-bucket",
      accessKeyId: "x",
      secretAccessKey: "y",
      forcePathStyle: true,
      readOnly: false,
    };
    const c = createS3Client(settings, { label: "backup", backupScope: backup });
    const send = (cmd: unknown) => c.send(cmd as Parameters<typeof c.send>[0]);
    await expect(
      send(new PutObjectCommand({ Bucket: "shared-bucket", Key: "elsewhere", Body: "x" })),
    ).rejects.toBeInstanceOf(WriteScopeViolationError);
    await expect(
      send(
        new DeleteObjectsCommand({ Bucket: "shared-bucket", Delete: { Objects: [{ Key: "k" }] } }),
      ),
    ).rejects.toBeInstanceOf(WriteScopeViolationError);
  });
});

describe("media client never writes to the backup area", () => {
  const scope: WriteScopeResolver = {
    isAllowedBucket: () => true,
    stagingPrefix: "incoming/",
    // A library row that (wrongly) overlaps the backup prefix must still be refused.
    libraryPrefixes: () => ["music/", "soundbucket/"],
    allLibraryPrefixes: () => ["music/", "soundbucket/"],
    backupScope: backup,
  };
  const refused = (cmd: string, input: Record<string, unknown>) =>
    expect(() => assertWriteInScope(cmd, input, scope)).toThrow(/backup prefix/);

  it("refuses delete, copy and batch delete under the backup prefix", () => {
    refused("DeleteObjectCommand", {
      Bucket: "shared-bucket",
      Key: "soundbucket/backups/a",
    });
    refused("CopyObjectCommand", {
      Bucket: "shared-bucket",
      Key: "soundbucket/backups/a",
      CopySource: "shared-bucket/incoming/u/f",
    });
    refused("DeleteObjectsCommand", {
      Bucket: "shared-bucket",
      Delete: { Objects: [{ Key: "soundbucket/backups/a" }] },
    });
  });

  it("still allows a library key elsewhere in the same bucket", () => {
    expect(() =>
      assertWriteInScope(
        "DeleteObjectCommand",
        { Bucket: "shared-bucket", Key: "music/a.mp3" },
        scope,
      ),
    ).not.toThrow();
  });
});
