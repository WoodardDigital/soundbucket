/**
 * The storage adapter interface (PHASE6-SPEC 6a.15). Callers that read or list a library's objects
 * depend on `Storage`, never on a concrete backend. `ObjectStore` (`s3.ts`) is the S3 adapter.
 *
 * Capabilities are how callers branch: a caller asks `capabilities` instead of `kind`, so a new
 * backend only has to declare what it can do. Nothing in this file talks to a service.
 */
import type { Readable } from "node:stream";

export type StorageKind = "s3" | "gdrive"; // later: "dropbox" | "onedrive" | "webdav"

export interface StorageCapabilities {
  /** Can hand out a URL the client fetches itself (S3 presign). */
  readonly directUrl: boolean;
  readonly rangeReads: boolean;
  /** Publish without copying bytes (Drive move). S3 has to CopyObject. */
  readonly serverSideMove: boolean;
  /** Upload parts may arrive in any order or in parallel. */
  readonly parallelParts: boolean;
  /** Incremental scans through a change feed are possible. */
  readonly changeFeed: boolean;
  /** True when bytes count against SoundBucket quotas (S3). Drive bytes live in the user's own quota. */
  readonly metersQuota: boolean;
  readonly maxFileBytes: number;
}

/** One listed object. Structurally the same as the S3 `ObjectInfo`. */
export interface StorageObject {
  key: string;
  size: number;
  etag?: string;
  lastModified?: Date;
}

export interface StorageHead {
  size: number;
  etag?: string;
  lastModified?: Date;
  contentType?: string;
  metadata: Record<string, string>;
}

export interface StorageRead {
  body: Readable;
  contentLength?: number;
  contentRange?: string;
  etag?: string;
}

/** Read-side operations every backend provides. Writes are added per backend (see the upload step). */
export interface Storage {
  readonly kind: StorageKind;
  readonly capabilities: StorageCapabilities;
  list(prefix?: string): AsyncGenerator<StorageObject>;
  listPrefixes(prefix?: string): Promise<string[]>;
  head(key: string): Promise<StorageHead | null>;
  getObject(
    key: string,
    o?: { range?: string; ifMatch?: string; signal?: AbortSignal },
  ): Promise<StorageRead>;
  getBytes(key: string, maxBytes: number): Promise<Buffer | null>;
  /**
   * Where ffprobe/ffmpeg read an object from (PHASE6-SPEC 6a.9): S3 hands out its presigned URL, Drive
   * a loopback proxy URL (never a Google URL or token). The name of the URL ends in the real extension
   * so the demuxer can be pinned. Call `release()` when the subprocess is done.
   */
  probeInput?(key: string, ttlSec: number, extHint?: string): Promise<ProbeInput>;
  healthCheck(): Promise<void>;
}

export interface ProbeInput {
  url: string;
  ext: string;
  release(): void;
}

/**
 * The S3-only presigned GET that redirect paths still use. Drive has no presigned URLs, so those call
 * sites branch on `capabilities.directUrl` (PHASE6-SPEC 6a.15). Callers that need it type their store
 * with this and fail loudly when it is missing.
 */
export interface PresignCapable {
  presignGet(key: string, expiresInSec: number): Promise<string>;
}

/** A store that may or may not declare capabilities (test doubles do not). */
export interface MaybeCapable {
  capabilities?: StorageCapabilities;
}

/** True for a store that cannot hand out a URL the client fetches itself (Drive): playback is proxied. */
export const isProxied = (s: MaybeCapable): boolean => s.capabilities?.directUrl === false;

/**
 * Probe input for any store: its own `probeInput`, else a presigned URL (test doubles). The returned
 * `release` must be called in a `finally`.
 */
export async function probeInputFor(
  store: Partial<Pick<Storage, "probeInput">> & Partial<PresignCapable>,
  key: string,
  ttlSec: number,
  extHint?: string,
): Promise<ProbeInput> {
  if (typeof store.probeInput === "function") return store.probeInput(key, ttlSec, extHint);
  const url = await requirePresign(store).presignGet(key, ttlSec);
  return { url, ext: extHint ?? "", release: () => undefined };
}

/** Throws unless the store can presign. Use it instead of a bare `store.presignGet` call. */
export function requirePresign<S extends Partial<PresignCapable>>(store: S): PresignCapable {
  if (typeof store.presignGet !== "function") {
    throw new Error("this storage cannot hand out presigned URLs");
  }
  return store as PresignCapable;
}

/** Capabilities of an S3 bucket. `maxFileBytes` is the S3 single-object ceiling (5 TiB). */
export const S3_CAPABILITIES: StorageCapabilities = {
  directUrl: true,
  rangeReads: true,
  serverSideMove: false,
  parallelParts: true,
  changeFeed: false,
  metersQuota: true,
  maxFileBytes: 5 * 1024 ** 4,
};
