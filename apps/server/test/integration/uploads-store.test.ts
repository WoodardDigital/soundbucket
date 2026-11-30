import { Readable } from "node:stream";
import {
  CreateBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { S3Settings } from "../../src/config.js";
import { createMetrics } from "../../src/metrics.js";
import { createS3Client, ObjectStore } from "../../src/storage/s3.js";
import type { WriteScopeResolver } from "../../src/storage/write-scope.js";

let container: StartedMinioContainer;
let admin: S3Client;
let settings: S3Settings;

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  settings = {
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    bucket: "media",
    accessKeyId: container.getUsername(),
    secretAccessKey: container.getPassword(),
    forcePathStyle: true,
    readOnly: false,
  };
  admin = new S3Client({
    endpoint: settings.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
  });
  await admin.send(new CreateBucketCommand({ Bucket: "media" }));
}, 240_000);

afterAll(async () => {
  await container?.stop();
});

const scope: WriteScopeResolver = {
  isAllowedBucket: (b) => b === "media",
  stagingPrefix: "incoming/",
  libraryPrefixes: () => ["books/"],
};

describe("uploads store against MinIO", () => {
  it("streams a part over plain HTTP, completes, copies into a library, deletes staging", async () => {
    const metrics = createMetrics({ version: "test", dbPath: "/tmp/unused.db" });
    const client = createS3Client(settings, { label: "uploads", metrics, writeScope: scope });
    const store = new ObjectStore(client, "media", false);
    const key = "incoming/u1/f1";
    const id = await store.createMultipart(key, "audio/mpeg");
    const five = 5 * 1024 * 1024;
    const a = Buffer.alloc(five, 1);
    const b = Buffer.from("tail");
    // Stream bodies (not buffers), exactly as the part route does.
    await store.uploadPart(key, id, 2, Readable.from([b]), b.length);
    await store.uploadPart(
      key,
      id,
      1,
      Readable.from([a.subarray(0, 1000), a.subarray(1000)]),
      five,
    );
    const open = await store.listMultipartUploads("incoming/");
    expect(open.map((u) => [u.key, u.uploadId === id])).toEqual([[key, true]]);
    expect(await store.listMultipartUploads("books/")).toEqual([]);
    const parts = await store.listParts(key, id);
    expect(parts?.map((p) => [p.partNumber, p.size])).toEqual([
      [1, five],
      [2, 4],
    ]);
    await store.completeMultipart(
      key,
      id,
      (parts ?? []).map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
    );
    expect((await store.head(key))?.size).toBe(five + 4);
    await store.copyObject(key, "books/A/B/file.mp3");
    expect((await store.head("books/A/B/file.mp3"))?.size).toBe(five + 4);
    await store.delete(key);
    expect(await store.head(key)).toBeNull();
    expect(await store.listParts(key, id)).toBeNull();
  });

  it("refuses writes outside staging and library prefixes before they reach the bucket", async () => {
    const metrics = createMetrics({ version: "test", dbPath: "/tmp/unused.db" });
    const client = createS3Client(settings, { label: "uploads", metrics, writeScope: scope });
    const store = new ObjectStore(client, "media", false);
    await expect(store.createMultipart("books/x", "audio/mpeg")).rejects.toThrow(
      /outside the staging/,
    );
    await expect(store.createMultipart("_system/x", "audio/mpeg")).rejects.toThrow();
    await expect(store.copyObject("books/a", "books/b")).rejects.toThrow(/outside the staging/);
    await expect(store.delete("other/a")).rejects.toThrow(/outside/);
    const listed = await admin.send(
      new ListObjectsV2Command({ Bucket: "media", Prefix: "books/x" }),
    );
    expect(listed.KeyCount).toBe(0);
    const mp = await admin.send(new ListMultipartUploadsCommand({ Bucket: "media" }));
    expect(mp.Uploads?.some((u) => u.Key === "books/x" || u.Key === "_system/x")).toBeFalsy();
    const text = await metrics.registry.metrics();
    expect(text).toMatch(
      /sb_s3_requests_total\{client="uploads",op="CreateMultipartUpload",outcome="refused"\} 2/,
    );
  });
});
