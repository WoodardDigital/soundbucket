import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { libraries } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import type { ObjectStore } from "../storage/s3.js";
import type { SafeFetch } from "./safe-fetch.js";
import type { DrivePodcastStoreLike } from "./store.js";

/** Limits for enclosure downloads (preserve and audio-cache builds), on top of idle and byte caps. */
export interface DownloadLimits {
  /** Whole download, headers to last byte. */
  totalTimeoutMs: number;
  /** Abort when a window moves fewer bytes per second than this. */
  minBytesPerSec: number;
  throughputWindowMs: number;
}

export const DEFAULT_DOWNLOAD_LIMITS: DownloadLimits = {
  totalTimeoutMs: 2 * 3_600_000,
  minBytesPerSec: 32 * 1024,
  throughputWindowMs: 60_000,
};

/** Everything the podcast modules share (dependency injection, no globals). */
export interface PodcastEnv {
  db: Db;
  fetch: SafeFetch;
  logger: Logger;
  metrics: Pick<
    Metrics,
    | "podcastPolls"
    | "podcastPollDuration"
    | "podcastFeedElements"
    | "podcastFeedParseSeconds"
    | "podcastGuidChurn"
    | "podcastNewEpisodes"
    | "podcastPreserve"
    | "podcastRetentionDeleted"
    | "podcastSearch"
    | "podcastSsrfBlocked"
    | "episodeStreams"
  >;
  now: () => number;
  /** 0..1, injectable so jitter is testable. */
  random: () => number;
  cfg: Config["podcasts"];
  dirs: { tmp: string; data: string; art: string };
  tools: { ffprobePath: string; ffmpegPath: string; timeoutMs: number };
  version: string;
  /** Defaults to `DEFAULT_DOWNLOAD_LIMITS`; tests shorten them. */
  downloadLimits?: Partial<DownloadLimits>;
  /** The media bucket: the store of every S3 podcast library (unchanged by Drive podcast libraries). */
  store: Pick<ObjectStore, "readOnly" | "head" | "upload" | "delete" | "presignGet">;
  /**
   * The store of a Google Drive podcast library (DRIVE-PODCASTS-SPEC P2), or null when Drive is off.
   * Resolved per call: the Drive runtime may be built after the podcast modules.
   */
  driveStore?: (libraryId: string) => DrivePodcastStoreLike | null;
}

export type FeedErrorCode =
  | "feed_url_invalid"
  | "feed_url_blocked"
  | "feed_unreachable"
  | "feed_too_large"
  | "not_a_feed"
  | "no_playable_episodes";

/** A feed could not be fetched or parsed. `detail` is already redacted (host only). */
export class FeedError extends Error {
  constructor(
    readonly code: FeedErrorCode,
    readonly detail: string,
    /** Poll bookkeeping: a hostname that now resolves privately is its own metric. */
    readonly blocked = false,
  ) {
    super(`${code}: ${detail}`);
    this.name = "FeedError";
  }
}

export const DAY_MS = 86_400_000;
export const MB = 1024 * 1024;

/** Lower-case scheme and host, default port and fragment dropped. Path and query are kept as is. */
export function normaliseFeedUrl(raw: string): string {
  const u = new URL(raw);
  u.hash = "";
  return u.href;
}

export const feedUrlHash = (normalised: string): string =>
  createHash("sha256").update(normalised).digest("hex");

/** `feed:<first 32 hex of sha256 of the normalised URL>`. */
export const sourceKeyOf = (normalised: string): string =>
  `feed:${feedUrlHash(normalised).slice(0, 32)}`;

export function libraryPrefix(db: Db, libraryId: string): string | null {
  return (
    db.select({ prefix: libraries.prefix }).from(libraries).where(eq(libraries.id, libraryId)).get()
      ?.prefix ?? null
  );
}

export const sortTitleOf = (title: string): string =>
  title
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, "")
    .trim();

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
