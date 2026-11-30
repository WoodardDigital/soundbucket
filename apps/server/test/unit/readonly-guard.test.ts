import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCorsCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { describe, expect, it } from "vitest";
import type { S3Settings } from "../../src/config.js";
import { createMetrics } from "../../src/metrics.js";
import { createS3Client, ObjectStore, ReadOnlyViolationError } from "../../src/storage/s3.js";

const settings = (readOnly: boolean): S3Settings => ({
  endpoint: "http://127.0.0.1:9",
  region: "us-east-1",
  bucket: "b",
  accessKeyId: "x",
  secretAccessKey: "y",
  forcePathStyle: true,
  readOnly,
});

const Bucket = "b";
const Key = "k";

// Commands of different shapes share one list; the SDK's generic typing is too strict for that.
type AnyCommand = Parameters<S3Client["send"]>[0];
const send = (c: S3Client, command: unknown) => c.send(command as AnyCommand);

describe("read-only guard", () => {
  const client = createS3Client(settings(true), { label: "media" });

  const writes = {
    PutObject: new PutObjectCommand({ Bucket, Key, Body: "x" }),
    DeleteObject: new DeleteObjectCommand({ Bucket, Key }),
    DeleteObjects: new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key }] } }),
    CopyObject: new CopyObjectCommand({ Bucket, Key, CopySource: "b/other" }),
    CreateMultipartUpload: new CreateMultipartUploadCommand({ Bucket, Key }),
    UploadPart: new UploadPartCommand({ Bucket, Key, UploadId: "u", PartNumber: 1, Body: "x" }),
    CompleteMultipartUpload: new CompleteMultipartUploadCommand({ Bucket, Key, UploadId: "u" }),
    AbortMultipartUpload: new AbortMultipartUploadCommand({ Bucket, Key, UploadId: "u" }),
    PutBucketCors: new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: [] } }),
    DeleteBucketCors: new DeleteBucketCorsCommand({ Bucket }),
  };

  for (const [name, command] of Object.entries(writes)) {
    it(`refuses ${name} before any network I/O`, async () => {
      // port 9 is closed: a network attempt would yield ECONNREFUSED, not our error
      await expect(send(client, command)).rejects.toBeInstanceOf(ReadOnlyViolationError);
    });
  }

  it("refuses presigned PutObject and UploadPart", async () => {
    await expect(
      getSignedUrl(client, new PutObjectCommand({ Bucket, Key }), { expiresIn: 60 }),
    ).rejects.toBeInstanceOf(ReadOnlyViolationError);
    await expect(
      getSignedUrl(client, new UploadPartCommand({ Bucket, Key, UploadId: "u", PartNumber: 1 }), {
        expiresIn: 60,
      }),
    ).rejects.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("allows presigning GetObject", async () => {
    const url = await getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), {
      expiresIn: 60,
    });
    expect(url).toContain("127.0.0.1:9");
  });

  it("does not block read commands (they may fail on the network)", async () => {
    for (const command of [
      new HeadBucketCommand({ Bucket }),
      new HeadObjectCommand({ Bucket, Key }),
      new GetObjectCommand({ Bucket, Key }),
      new ListObjectsV2Command({ Bucket }),
    ]) {
      const err = await send(client, command).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).not.toBeInstanceOf(ReadOnlyViolationError);
    }
  });

  it("allows GetObject with IfMatch (a read precondition, not a write)", async () => {
    const store = new ObjectStore(client, Bucket, true);
    const err = await store.getObject(Key, { ifMatch: "abc123", range: "bytes=0-9" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeDefined();
    expect(err).not.toBeInstanceOf(ReadOnlyViolationError);
    const cmd = new GetObjectCommand({ Bucket, Key, IfMatch: '"abc123"' });
    expect(cmd.input.IfMatch).toBe('"abc123"');
    expect(
      await send(client, cmd).then(
        () => undefined,
        (e: unknown) => e,
      ),
    ).not.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("ObjectStore refuses writes when read-only", async () => {
    const store = new ObjectStore(client, Bucket, true);
    await expect(store.upload("k", "/nonexistent")).rejects.toBeInstanceOf(ReadOnlyViolationError);
    await expect(store.delete("k")).rejects.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("writable clients are not guarded", async () => {
    const rw = createS3Client(settings(false), { label: "backup" });
    const err = await rw.send(new PutObjectCommand({ Bucket, Key, Body: "x" })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeDefined();
    expect(err).not.toBeInstanceOf(ReadOnlyViolationError);
  });

  it("records refused operations in metrics", async () => {
    const metrics = createMetrics({ version: "t", dbPath: `/nonexistent/${randomUUID()}` });
    const c = createS3Client(settings(true), { label: "media", metrics });
    await c.send(writes.PutObject).catch(() => {});
    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'sb_s3_requests_total{client="media",op="PutObject",outcome="refused"} 1',
    );
  });

  it("times out against a server that accepts but never answers", async () => {
    const sockets: import("node:net").Socket[] = [];
    const server = createServer((s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      const c = createS3Client(
        { ...settings(true), endpoint: `http://127.0.0.1:${port}` },
        { label: "media", socketTimeoutMs: 200 },
      );
      const started = Date.now();
      await expect(c.send(new HeadBucketCommand({ Bucket }))).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      for (const s of sockets) s.destroy();
      server.close();
    }
  }, 15_000);
});

describe("ObjectStore.getCors", () => {
  const storeWith = (err: unknown, rules?: unknown) => {
    const client = {
      send: async () => {
        if (err) throw err;
        return { CORSRules: rules };
      },
    } as unknown as S3Client;
    return new ObjectStore(client, "b", true);
  };
  const s3err = (name: string, status: number) =>
    new S3ServiceException({
      name,
      $fault: "client",
      $metadata: { httpStatusCode: status },
    });

  it("returns rules when configured", async () => {
    const rules = [{ AllowedOrigins: ["*"], AllowedMethods: ["GET"] }];
    expect(await storeWith(undefined, rules).getCors()).toEqual({ status: "rules", rules });
  });

  it("returns none for NoSuchCORSConfiguration", async () => {
    expect(await storeWith(s3err("NoSuchCORSConfiguration", 404)).getCors()).toEqual({
      status: "none",
    });
  });

  it("returns unsupported for 501 NotImplemented", async () => {
    expect(await storeWith(s3err("NotImplemented", 501)).getCors()).toEqual({
      status: "unsupported",
    });
    expect(await storeWith(s3err("UnknownError", 501)).getCors()).toEqual({
      status: "unsupported",
    });
  });

  it("rethrows other errors", async () => {
    await expect(storeWith(s3err("AccessDenied", 403)).getCors()).rejects.toThrow();
  });
});
