import type { AuthServices } from "../auth/services.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { Library, User } from "../db/schema.js";
import type { DriveUploads } from "../drive/uploads.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import type { ProbeOutcome } from "../scan/probe.js";
import type { StoreRegistry } from "../storage/registry.js";
import type { ObjectStore } from "../storage/s3.js";
import { KeyedMutex, UploadLimiter } from "./limiter.js";

/** What the uploads code needs from the scan service (targeted scans and their outcome). */
export interface ScansPort {
  /** Queue a targeted scan of library-relative folders; returns the run that will cover them. */
  startScoped(
    library: Library,
    scope: string[],
    opts: { trigger: "upload"; force?: boolean },
  ): { runId: string };
  /** Called once when a run row is final. */
  onRunFinished(cb: (run: { id: string; libraryId: string; status: string }) => void): void;
}

export interface UploadsContext {
  db: Db;
  config: Pick<Config, "s3" | "uploads" | "backup" | "drive">;
  /** Phase 6: the Drive resumable backend; null when Drive is off. Drive libraries never touch `registry`. */
  driveUploads?: DriveUploads | null;
  /** The `uploads` registry: the only stores that ever write media objects. */
  registry: StoreRegistry<ObjectStore>;
  auth: AuthServices;
  metrics: Metrics;
  logger: Logger;
  now: () => number;
  scans: ScansPort;
  /** ffprobe over a presigned URL (injected so tests need no real network). */
  probe: (url: string, ext: string) => Promise<ProbeOutcome>;
  /** Test hook: called at named points of the commit; may throw to simulate a crash. */
  fault?: (point: string) => void | Promise<void>;
  /** Idle time without a byte before a part is answered `408 upload_stalled` (default 60 s). */
  stallMs?: number;
  /** Base delay between retries of a failed purge batch (default 500 ms; tests use 0). */
  purgeRetryDelayMs?: number;
}

export interface UploadsRuntime extends UploadsContext {
  /** True when no S3 bucket is writable at all (`SB_S3_READ_ONLY` without a separate upload key). */
  readOnly: boolean;
  /** Per-bucket answer: may this server write objects into `bucket`? (Drive has its own switch.) */
  isBucketWritable: (bucket: string) => boolean;
  stallMs: number;
  limiter: UploadLimiter;
  userMutex: KeyedMutex;
  folderMutex: KeyedMutex;
  fileMutex: KeyedMutex;
}

export function createRuntime(ctx: UploadsContext): UploadsRuntime {
  return {
    ...ctx,
    readOnly: ctx.config.s3.readOnly && !ctx.config.uploads.s3,
    // Reads `rt.readOnly` late (tests flip it): the user-library bucket behind its own key is
    // writable whatever the media flag says; every other bucket follows the media flag.
    isBucketWritable(bucket) {
      if (ctx.config.uploads.s3 && bucket === ctx.config.uploads.s3.bucket) return true;
      return !this.readOnly && !ctx.config.s3.readOnly;
    },
    stallMs: ctx.stallMs ?? 60_000,
    limiter: new UploadLimiter(
      ctx.config.uploads.maxParallelPerUser,
      ctx.config.uploads.maxParallelGlobal,
    ),
    userMutex: new KeyedMutex(),
    folderMutex: new KeyedMutex(),
    fileMutex: new KeyedMutex(),
  };
}

export type UserRow = User;

/** Placeholder `bucket` of an upload row on a Drive library; never a name `forBucket` would accept. */
export const DRIVE_BUCKET = "gdrive";

export const isDriveLibrary = (lib: { storageType?: string } | null | undefined): boolean =>
  lib?.storageType === "gdrive";

export const mediaBucketOf = (
  rt: UploadsRuntime,
  lib: { bucket: string | null; storageType?: string },
): string => (isDriveLibrary(lib) ? DRIVE_BUCKET : (lib.bucket ?? rt.config.s3.bucket));

/** True when an S3 library's bucket is read-only (Drive libraries answer to their own switch). */
export const libraryReadOnly = (
  rt: UploadsRuntime,
  lib: { bucket: string | null; storageType?: string },
): boolean => !isDriveLibrary(lib) && !rt.isBucketWritable(mediaBucketOf(rt, lib));

/** The Drive backend, or a `409 drive_disabled` when Drive is off (a Drive library without a backend). */
export function driveOf(rt: UploadsRuntime): DriveUploads {
  if (!rt.driveUploads) {
    throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
  }
  return rt.driveUploads;
}
