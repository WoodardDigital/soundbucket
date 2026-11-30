import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AbortMultipartUploadCommand,
  type CORSRule,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { S3Settings } from "../config.js";
import type { Metrics } from "../metrics.js";
import { S3_CAPABILITIES, type Storage, type StorageCapabilities } from "./storage.js";
import {
  assertBackupWriteInScope,
  assertWriteInScope,
  type BackupScope,
  type WriteScopeResolver,
  WriteScopeViolationError,
} from "./write-scope.js";

export { WriteScopeViolationError };

export class ReadOnlyViolationError extends Error {
  constructor(readonly operation: string) {
    super(
      `Refusing S3 operation ${operation}: media bucket is in read-only mode (SB_S3_READ_ONLY)`,
    );
    this.name = "ReadOnlyViolationError";
  }
}

/** Command names allowed when the client is read-only. Allowlist, never a denylist. */
export const READ_ONLY_ALLOWLIST: ReadonlySet<string> = new Set([
  "HeadBucketCommand",
  "HeadObjectCommand",
  "GetObjectCommand",
  "ListObjectsV2Command",
  "GetBucketCorsCommand",
  "GetBucketLocationCommand",
  "GetBucketVersioningCommand",
  "GetBucketLifecycleConfigurationCommand",
]);

export interface CreateS3ClientOptions {
  /** Label for metrics, e.g. "media" or "backup". */
  label: string;
  metrics?: Pick<Metrics, "s3Requests">;
  /** Socket idle timeout. The SDK default is none, so a hung server would hang a call forever. */
  socketTimeoutMs?: number;
  /**
   * The `uploads` client only: allowlist of (command, key scope) applied when not read-only, and
   * `UNSIGNED-PAYLOAD` for streamed part bodies (the SDK cannot hash a stream over plain HTTP).
   */
  writeScope?: WriteScopeResolver;
  onScopeViolation?: (err: WriteScopeViolationError) => void;
  /** The `backup` client only: writes and deletes are refused outside this bucket and key prefix. */
  backupScope?: BackupScope;
}

export function createS3Client(settings: S3Settings, opts: CreateS3ClientOptions): S3Client {
  const client = new S3Client({
    endpoint: settings.endpoint,
    region: settings.region,
    forcePathStyle: settings.forcePathStyle,
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      connectionTimeout: 10_000,
      // Idle timeout, not a total-duration limit, so long backup transfers are unaffected.
      socketTimeout: opts.socketTimeoutMs ?? 60_000,
    },
  });

  // Added before the guard at equal priority so metrics wrap it and also count refusals.
  const metrics = opts.metrics;
  if (metrics) {
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const op = (context.commandName ?? "unknown").replace(/Command$/, "");
        try {
          const out = await next(args);
          metrics.s3Requests.inc({ client: opts.label, op, outcome: "ok" });
          return out;
        } catch (err) {
          const outcome =
            err instanceof ReadOnlyViolationError || err instanceof WriteScopeViolationError
              ? "refused"
              : "error";
          metrics.s3Requests.inc({ client: opts.label, op, outcome });
          throw err;
        }
      },
      { step: "initialize", priority: "high", name: "sbS3Metrics" },
    );
  }

  if (settings.readOnly) {
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const name = context.commandName ?? "";
        if (!READ_ONLY_ALLOWLIST.has(name)) {
          throw new ReadOnlyViolationError(name || "(unknown)");
        }
        return next(args);
      },
      { step: "initialize", priority: "high", name: "sbReadOnlyGuard" },
    );
  } else if (opts.writeScope) {
    const scope = opts.writeScope;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        try {
          assertWriteInScope(
            context.commandName ?? "",
            args.input as Parameters<typeof assertWriteInScope>[1],
            scope,
          );
        } catch (err) {
          if (err instanceof WriteScopeViolationError) opts.onScopeViolation?.(err);
          throw err;
        }
        return next(args);
      },
      { step: "initialize", priority: "high", name: "sbWriteScopeGuard" },
    );
  }
  if (opts.backupScope && !settings.readOnly) {
    const scope = opts.backupScope;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        assertBackupWriteInScope(
          context.commandName ?? "",
          args.input as Parameters<typeof assertBackupWriteInScope>[1],
          scope,
        );
        return next(args);
      },
      { step: "initialize", priority: "high", name: "sbBackupScopeGuard" },
    );
  }
  if (opts.writeScope) {
    // Streamed part bodies cannot be hashed; over HTTPS the payload is unsigned anyway.
    client.middlewareStack.add(
      (next, context) => async (args) => {
        if (context.commandName === "UploadPartCommand") {
          const req = args.request as { headers?: Record<string, string> };
          if (req.headers) req.headers["x-amz-content-sha256"] = "UNSIGNED-PAYLOAD";
        }
        return next(args);
      },
      { step: "build", name: "sbUnsignedPayload", override: true },
    );
  }

  return client;
}

/** True for S3's 412 `PreconditionFailed` (an `IfMatch` that no longer matches). */
export function isPreconditionFailed(err: unknown): boolean {
  if (!(err instanceof S3ServiceException)) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
    return e?.name === "PreconditionFailed" || e?.$metadata?.httpStatusCode === 412;
  }
  return err.$metadata?.httpStatusCode === 412 || err.name === "PreconditionFailed";
}

function isNotFound(err: unknown): boolean {
  if (!(err instanceof S3ServiceException)) return false;
  return (
    err.$metadata?.httpStatusCode === 404 ||
    err.name === "NotFound" ||
    err.name === "NoSuchKey" ||
    err.name === "NotFoundError"
  );
}

function isNoSuchUpload(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload";
}

export { isNoSuchUpload };

export type CorsState =
  | { status: "rules"; rules: CORSRule[] }
  | { status: "none" }
  | { status: "unsupported" };

export interface ObjectInfo {
  key: string;
  size: number;
  lastModified?: Date;
  etag?: string;
}

export interface HeadResult {
  size: number;
  etag?: string;
  lastModified?: Date;
  contentType?: string;
  metadata: Record<string, string>;
}

/**
 * Continuation token of a ListObjectsV2 page. A truncated page without a token would end the
 * listing early and silently; a partial listing must never look complete (scans mark absent files
 * missing), so it is an error.
 */
function nextToken(
  res: { IsTruncated?: boolean; NextContinuationToken?: string },
  prefix: string,
): string | undefined {
  if (!res.IsTruncated) return undefined;
  if (!res.NextContinuationToken) {
    throw new Error(`listing of "${prefix}" was truncated without a continuation token`);
  }
  return res.NextContinuationToken;
}

/** The S3 adapter of the storage interface (PHASE6-SPEC 6a.15). One instance per bucket. */
export class ObjectStore implements Storage {
  readonly kind = "s3" as const;
  readonly capabilities: StorageCapabilities = S3_CAPABILITIES;

  constructor(
    readonly client: S3Client,
    readonly bucket: string,
    readonly readOnly: boolean,
  ) {}

  private assertWritable(op: string): void {
    if (this.readOnly) throw new ReadOnlyViolationError(op);
  }

  async headBucket(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  /** `Storage.healthCheck`: the bucket answers a HEAD. */
  healthCheck(): Promise<void> {
    return this.headBucket();
  }

  async *list(prefix = ""): AsyncGenerator<ObjectInfo> {
    let token: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const o of res.Contents ?? []) {
        if (!o.Key) continue;
        yield { key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified, etag: o.ETag };
      }
      token = nextToken(res, prefix);
    } while (token);
  }

  /** Immediate "directories" under prefix (delimiter `/`), returned as full prefixes. */
  async listPrefixes(prefix = ""): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          Delimiter: "/",
          ContinuationToken: token,
        }),
      );
      for (const p of res.CommonPrefixes ?? []) if (p.Prefix) out.push(p.Prefix);
      token = nextToken(res, prefix);
    } while (token);
    return out;
  }

  async head(key: string): Promise<HeadResult | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        size: res.ContentLength ?? 0,
        etag: res.ETag,
        lastModified: res.LastModified,
        contentType: res.ContentType,
        metadata: res.Metadata ?? {},
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async getStream(key: string): Promise<Readable> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.Body as Readable;
  }

  /**
   * GetObject with an optional `Range` header value (`bytes=a-b`) and an optional `ifMatch` ETag
   * (a read precondition, not a write; pass it unquoted, as the scanner records it). A changed
   * object fails with `PreconditionFailed` (HTTP 412, see `isPreconditionFailed`). The body is a
   * stream the caller must consume or destroy; aborting `signal` cancels the request.
   */
  async getObject(
    key: string,
    opts: { range?: string; ifMatch?: string; signal?: AbortSignal } = {},
  ): Promise<{ body: Readable; contentLength?: number; contentRange?: string; etag?: string }> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: opts.range,
        IfMatch: opts.ifMatch ? `"${opts.ifMatch.replace(/^"+|"+$/g, "")}"` : undefined,
      }),
      { abortSignal: opts.signal },
    );
    return {
      body: res.Body as Readable,
      contentLength: res.ContentLength,
      contentRange: res.ContentRange,
      etag: res.ETag,
    };
  }

  /** Read a whole object into memory, or null when it is larger than `maxBytes`. */
  async getBytes(key: string, maxBytes: number): Promise<Buffer | null> {
    const body = await this.getStream(key);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += b.length;
      if (size > maxBytes) {
        body.destroy();
        return null;
      }
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  }

  /** Download to a file (written via temp file + rename). */
  async downloadTo(key: string, file: string): Promise<void> {
    const body = await this.getStream(key);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.part`;
    try {
      await pipeline(body, createWriteStream(tmp));
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async upload(
    key: string,
    file: string,
    opts: { metadata?: Record<string, string>; contentType?: string } = {},
  ): Promise<void> {
    this.assertWritable("Upload");
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(file),
        Metadata: opts.metadata,
        ContentType: opts.contentType,
      },
    });
    await upload.done();
  }

  async delete(key: string): Promise<void> {
    this.assertWritable("DeleteObject");
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /**
   * Delete up to 1000 keys in one request. Returns the keys S3 confirmed and the per-key errors;
   * a request-level failure throws. Only the `uploads` client's write-scope guard lets this through.
   */
  async deleteObjects(
    keys: string[],
  ): Promise<{ deleted: string[]; errors: { key: string; code: string }[] }> {
    this.assertWritable("DeleteObjects");
    const res = await this.client.send(
      new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: false },
      }),
    );
    const errors = (res.Errors ?? []).map((e) => ({ key: e.Key ?? "", code: e.Code ?? "unknown" }));
    const failed = new Set(errors.map((e) => e.key));
    const confirmed = (res.Deleted ?? [])
      .map((d) => d.Key ?? "")
      .filter((k) => k && !failed.has(k));
    return { deleted: confirmed, errors };
  }

  // --- phase 5 upload operations (only ever called on the `uploads` store) -------------------------

  async createMultipart(key: string, contentType: string): Promise<string> {
    this.assertWritable("CreateMultipartUpload");
    const res = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
    );
    if (!res.UploadId) throw new Error("storage returned no upload id");
    return res.UploadId;
  }

  /** Streams `body` (exactly `length` bytes) as one part. Returns the part's ETag. */
  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Readable,
    length: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    this.assertWritable("UploadPart");
    const res = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body,
        ContentLength: length,
      }),
      { abortSignal: signal },
    );
    return res.ETag;
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    this.assertWritable("CompleteMultipartUpload");
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
      }),
    );
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    this.assertWritable("AbortMultipartUpload");
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
      );
    } catch (err) {
      if (!isNoSuchUpload(err)) throw err; // already gone is the goal
    }
  }

  /** All parts of a multipart upload (paginated, at most 10 000). `null` when it does not exist. */
  async listParts(
    key: string,
    uploadId: string,
  ): Promise<{ partNumber: number; size: number; etag: string }[] | null> {
    const out: { partNumber: number; size: number; etag: string }[] = [];
    let marker: string | undefined;
    try {
      do {
        const res = await this.client.send(
          new ListPartsCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumberMarker: marker,
          }),
        );
        for (const p of res.Parts ?? []) {
          if (p.PartNumber !== undefined) {
            out.push({ partNumber: p.PartNumber, size: p.Size ?? 0, etag: p.ETag ?? "" });
          }
        }
        marker = res.IsTruncated ? String(res.NextPartNumberMarker ?? "") : undefined;
      } while (marker);
    } catch (err) {
      if (isNoSuchUpload(err)) return null;
      throw err;
    }
    return out.sort((a, b) => a.partNumber - b.partNumber);
  }

  async listMultipartUploads(
    prefix: string,
  ): Promise<{ key: string; uploadId: string; initiated?: Date }[]> {
    const out: { key: string; uploadId: string; initiated?: Date }[] = [];
    let keyMarker: string | undefined;
    let idMarker: string | undefined;
    do {
      const res = await this.client.send(
        new ListMultipartUploadsCommand({
          Bucket: this.bucket,
          // No Prefix parameter: MinIO answers an empty list for it. Filtered below instead.
          KeyMarker: keyMarker,
          UploadIdMarker: idMarker,
        }),
      );
      for (const u of res.Uploads ?? []) {
        if (u.Key?.startsWith(prefix) && u.UploadId)
          out.push({ key: u.Key, uploadId: u.UploadId, initiated: u.Initiated });
      }
      keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
      idMarker = res.IsTruncated ? res.NextUploadIdMarker : undefined;
    } while (keyMarker || idMarker);
    return out;
  }

  /** Server-side copy within this bucket. Never overwrites: callers HEAD the destination first. */
  async copyObject(srcKey: string, dstKey: string): Promise<void> {
    this.assertWritable("CopyObject");
    const source = `${this.bucket}/${srcKey.split("/").map(encodeURIComponent).join("/")}`;
    await this.client.send(
      new CopyObjectCommand({ Bucket: this.bucket, CopySource: source, Key: dstKey }),
    );
  }

  /** Bucket lifecycle state, informational only (the `getCors` pattern). */
  async getLifecycle(): Promise<
    { status: "rules"; count: number } | { status: "none" } | { status: "unsupported" }
  > {
    try {
      const res = await this.client.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket }),
      );
      return { status: "rules", count: res.Rules?.length ?? 0 };
    } catch (err) {
      if (err instanceof S3ServiceException) {
        if (err.name === "NoSuchLifecycleConfiguration") return { status: "none" };
        if (err.$metadata?.httpStatusCode === 501 || err.name === "NotImplemented") {
          return { status: "unsupported" };
        }
      }
      throw err;
    }
  }

  async presignGet(key: string, expiresInSec: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: expiresInSec,
    });
  }

  /** `Storage.directUrl`: the presigned GET the client fetches itself. */
  directUrl(key: string, ttlSec: number): Promise<string> {
    return this.presignGet(key, ttlSec);
  }

  /** `Storage.probeInput`: ffprobe reads the presigned URL (a local computation, no request). */
  async probeInput(key: string, ttlSec: number, extHint?: string) {
    const url = await this.presignGet(key, ttlSec);
    return { url, ext: extHint ?? "", release: () => undefined };
  }

  /**
   * Bucket CORS state. Informational only: SoundBucket does not need bucket CORS.
   * - `rules`: a configuration exists
   * - `none`: no configuration (NoSuchCORSConfiguration)
   * - `unsupported`: the endpoint does not implement CORS policies (HTTP 501 / NotImplemented,
   *   e.g. several S3-compatible providers)
   */
  async getCors(): Promise<CorsState> {
    try {
      const res = await this.client.send(new GetBucketCorsCommand({ Bucket: this.bucket }));
      return { status: "rules", rules: res.CORSRules ?? [] };
    } catch (err) {
      if (err instanceof S3ServiceException) {
        if (err.name === "NoSuchCORSConfiguration") return { status: "none" };
        if (err.$metadata?.httpStatusCode === 501 || err.name === "NotImplemented") {
          return { status: "unsupported" };
        }
      }
      throw err;
    }
  }
}
