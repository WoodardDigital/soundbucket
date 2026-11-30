/**
 * Where a podcast library keeps its preserved copies (DRIVE-PODCASTS-SPEC P2). The preserve worker,
 * the retention sweep and feed removal ask for the store of the episode's own library:
 *
 * - an S3 library gets `env.store`, the media bucket `ObjectStore`, exactly as before;
 * - a Google Drive podcast library gets the Drive implementation (`drive/podcast-store.ts`), which
 *   writes with the library owner's credential through the Drive write guard and only ever moves
 *   SoundBucket's own copies to Drive's bin.
 *
 * Neither store derives a key from a listing; both take the key recorded in this app's `files` row.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { libraries } from "../db/schema.js";
import type { PodcastEnv } from "./env.js";

/** What the podcast modules use of a store. `ObjectStore` satisfies it structurally. */
export interface PodcastStore {
  /** Writes are impossible right now (read-only bucket; Drive read-only, disconnected or not writable). */
  readonly readOnly: boolean;
  head(key: string): Promise<{ size: number; etag?: string; lastModified?: Date } | null>;
  upload(key: string, file: string, opts: { contentType?: string }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** The Drive implementation adds whether a recorded copy can be streamed right now. */
export interface DrivePodcastStoreLike extends PodcastStore {
  readonly kind: "gdrive";
  /** Drive is on and the owner's connection is connected (playback goes through the server). */
  canStream(): boolean;
}

/** Writes paused: the Drive connection is gone, read-only or the server switched Drive writes off. */
export class PodcastStoreUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`podcast store unavailable: ${reason}`);
    this.name = "PodcastStoreUnavailableError";
  }
}

/** The owner's Google Drive is full (Google `storageQuotaExceeded`). */
export class PodcastStorageFullError extends Error {
  constructor() {
    super("google drive storage is full");
    this.name = "PodcastStorageFullError";
  }
}

/** The recorded file is not one this library's preserve created: nothing was moved to the bin. */
export class PodcastTrashRefusedError extends Error {
  constructor() {
    super("drive_podcast_trash_refused");
    this.name = "PodcastTrashRefusedError";
  }
}

/** Stand-in when a library is on Drive but Drive is off on this server: read-only, writes nothing. */
const DRIVE_OFF: DrivePodcastStoreLike = {
  kind: "gdrive",
  readOnly: true,
  canStream: () => false,
  head: async () => null,
  upload: async () => {
    throw new PodcastStoreUnavailableError("drive_disabled");
  },
  delete: async () => {
    throw new PodcastStoreUnavailableError("drive_disabled");
  },
};

/** `s3` or `gdrive` for a library id (an unknown id is treated as the bucket, as before). */
export function storageTypeOf(db: Db, libraryId: string): "s3" | "gdrive" {
  const r = db
    .select({ t: libraries.storageType })
    .from(libraries)
    .where(eq(libraries.id, libraryId))
    .get();
  return r?.t === "gdrive" ? "gdrive" : "s3";
}

/** The store of one library: the media bucket for S3 libraries, the Drive store for Drive ones. */
export function podcastStoreFor(
  env: Pick<PodcastEnv, "db" | "store" | "driveStore">,
  libraryId: string,
  storageType?: "s3" | "gdrive",
): PodcastStore {
  const t = storageType ?? storageTypeOf(env.db, libraryId);
  if (t !== "gdrive") return env.store;
  return env.driveStore?.(libraryId) ?? DRIVE_OFF;
}

/** The Drive store of a library, or null for an S3 library. */
export function drivePodcastStoreFor(
  env: Pick<PodcastEnv, "db" | "store" | "driveStore">,
  libraryId: string,
): DrivePodcastStoreLike | null {
  if (storageTypeOf(env.db, libraryId) !== "gdrive") return null;
  return env.driveStore?.(libraryId) ?? DRIVE_OFF;
}
