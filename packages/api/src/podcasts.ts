/**
 * Phase 4 (podcasts) wire types: shows, episodes, discovery, stream sources, audio-cache state and
 * the management request bodies. Names are stable; change them only compatibly.
 */
import { z } from "zod";
import { YoutubeSourceInfo, YoutubeSourceInput } from "./youtube.js";

export const StorageMode = z.enum(["stream", "preserve"]);
export type StorageMode = z.infer<typeof StorageMode>;

export const RetentionKind = z.enum(["all", "last_n", "days"]);
export type RetentionKind = z.infer<typeof RetentionKind>;

export const Retention = z.object({
  kind: RetentionKind,
  value: z.number().int().nullable(),
});
export type Retention = z.infer<typeof Retention>;

export const FeedStatus = z.enum(["ok", "error", "gone", "pending"]);
export type FeedStatus = z.infer<typeof FeedStatus>;

export const MediaKind = z.enum(["audio", "video"]);
export type MediaKind = z.infer<typeof MediaKind>;

export const EpisodeType = z.enum(["full", "trailer", "bonus"]);
export type EpisodeType = z.infer<typeof EpisodeType>;

export const PreserveState = z.enum(["none", "queued", "running", "done", "failed"]);
export type PreserveState = z.infer<typeof PreserveState>;

export const PodcastSummary = z.object({
  kind: z.literal("podcast"),
  id: z.string(),
  libraryId: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  coverHash: z.string().nullable(),
  storageMode: StorageMode,
  episodeCount: z.number(),
  unplayedCount: z.number(),
  latestEpisodeAt: z.number().nullable(),
  followed: z.boolean(),
  feedStatus: FeedStatus,
  lastPolledAt: z.number().nullable(),
  addedAt: z.number(),
});
export type PodcastSummary = z.infer<typeof PodcastSummary>;

export const PodcastDetail = PodcastSummary.extend({
  description: z.string().nullable(),
  siteUrl: z.string().nullable(),
  language: z.string().nullable(),
  explicit: z.boolean(),
  retention: Retention,
  keepVideo: z.boolean(),
  canManage: z.boolean(),
  canDownload: z.boolean(),
  preservedCount: z.number(),
  /** Manager only: episodes skipped because the adder's storage allowance was full. */
  storageFullCount: z.number().nullable(),
  // Manager only; null for everyone else.
  feedUrl: z.string().nullable(),
  lastError: z.string().nullable(),
  consecutiveFailures: z.number().nullable(),
  nextPollAt: z.number().nullable(),
  pollIntervalMinutes: z.number().nullable(),
  /** Present for a YouTube show, null otherwise. */
  youtube: YoutubeSourceInfo.nullable().optional(),
});
export type PodcastDetail = z.infer<typeof PodcastDetail>;

export const EpisodeProgress = z.object({
  positionMs: z.number(),
  durationMs: z.number(),
  isFinished: z.boolean(),
  updatedAt: z.number(),
});

export const EpisodeSummary = z.object({
  kind: z.literal("episode"),
  id: z.string(),
  podcastId: z.string(),
  podcastTitle: z.string(),
  libraryId: z.string(),
  title: z.string(),
  pubDate: z.number(),
  durationMs: z.number().nullable(),
  mediaKind: MediaKind,
  season: z.number().nullable(),
  number: z.number().nullable(),
  type: EpisodeType,
  explicit: z.boolean(),
  preserved: z.boolean(),
  pinned: z.boolean(),
  canDownload: z.boolean(),
  coverHash: z.string().nullable(),
  /** Copy state, so a list row can say "Downloading", "Not downloaded yet" or "Download failed". */
  preserveState: PreserveState.optional(),
  progress: EpisodeProgress.nullable(),
});
export type EpisodeSummary = z.infer<typeof EpisodeSummary>;

export const EpisodeDetail = EpisodeSummary.extend({
  description: z.string().nullable(),
  enclosureSize: z.number().nullable(),
  preserveState: PreserveState,
  /** The episode's current preserved file, or null; segments apply only to this file. */
  fileId: z.string().nullable().optional(),
  canPin: z.boolean(),
});
export type EpisodeDetail = z.infer<typeof EpisodeDetail>;

export const PodcastCapabilities = z.object({
  enabled: z.boolean(),
  /** True when the caller may save episodes to storage (bucket writable and allowance has room). */
  preserve: z.boolean(),
  /** Why `preserve` is false on a podcast-enabled server; null otherwise. */
  preserveReason: z.enum(["read_only", "no_allowance", "full"]).nullable(),
  /** The caller's storage allowance; null for admins (unlimited). */
  storage: z.object({ usedBytes: z.number(), maxBytes: z.number() }).nullable(),
  discovery: z.boolean(),
});
export type PodcastCapabilities = z.infer<typeof PodcastCapabilities>;

export const PodcastsResponse = z.object({
  podcasts: z.array(PodcastSummary),
  total: z.number(),
  capabilities: PodcastCapabilities,
});
export type PodcastsResponse = z.infer<typeof PodcastsResponse>;

export const EpisodesResponse = z.object({ episodes: z.array(EpisodeSummary), total: z.number() });
export type EpisodesResponse = z.infer<typeof EpisodesResponse>;

export const PodcastSearchResponse = z.object({
  podcasts: z.array(PodcastSummary),
  episodes: z.array(EpisodeSummary),
});
export type PodcastSearchResponse = z.infer<typeof PodcastSearchResponse>;

// --- requests --------------------------------------------------------------------------------

export const RetentionInput = z.object({
  kind: RetentionKind,
  value: z.number().int().min(1).max(3650).nullable().optional(),
});
export type RetentionInput = z.infer<typeof RetentionInput>;

export const PodcastCreate = z
  .object({
    libraryId: z.string().min(1).max(100),
    /** Required unless `source` is given. */
    feedUrl: z.string().trim().min(1).max(4096).optional(),
    /** A YouTube channel or playlist (needs the admin to have enabled YouTube). */
    source: YoutubeSourceInput.optional(),
    storageMode: StorageMode.optional(),
    retention: RetentionInput.optional(),
    keepVideo: z.boolean().optional(),
    backfill: z.number().int().min(0).optional(),
  })
  .refine((v) => v.feedUrl !== undefined || v.source !== undefined, {
    message: "feedUrl or source is required",
    path: ["feedUrl"],
  });
export type PodcastCreate = z.infer<typeof PodcastCreate>;

export const PodcastPatch = z.object({
  storageMode: StorageMode.optional(),
  retention: RetentionInput.optional(),
  keepVideo: z.boolean().optional(),
  backfill: z.number().int().min(0).optional(),
  pollIntervalMinutes: z.number().int().min(15).max(1440).optional(),
});
export type PodcastPatch = z.infer<typeof PodcastPatch>;

export const EpisodePinPut = z.object({ pinned: z.boolean() });
export type EpisodePinPut = z.infer<typeof EpisodePinPut>;

/** `POST /api/home/hidden-episodes`: remove episodes from Home without marking them played. */
export const HideHomeEpisodesRequest = z.object({
  episodeIds: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)]),
});
export type HideHomeEpisodesRequest = z.infer<typeof HideHomeEpisodesRequest>;

export const PreservedClearRequest = z.object({ includePinned: z.boolean().optional() });
export type PreservedClearRequest = z.infer<typeof PreservedClearRequest>;
export const PreservedClearResponse = z.object({ expired: z.number() });
export type PreservedClearResponse = z.infer<typeof PreservedClearResponse>;

export const RefreshResponse = z.object({ queued: z.literal(true) });

// --- playback --------------------------------------------------------------------------------

export const EpisodeStreamSource = z.enum(["presigned", "direct", "proxy"]);
export type EpisodeStreamSource = z.infer<typeof EpisodeStreamSource>;

export const EpisodeStreamResponse = z.object({
  expiresAt: z.number(),
  source: EpisodeStreamSource,
  url: z.string(),
  mime: z.string(),
  durationMs: z.number().nullable(),
  mediaKind: MediaKind,
  fallbackUrl: z.string(),
  /** The file the url plays (a preserved copy); null when playing the publisher's enclosure. */
  fileId: z.string().nullable().optional(),
  watch: z.object({ source: EpisodeStreamSource, url: z.string() }).nullable(),
});
export type EpisodeStreamResponse = z.infer<typeof EpisodeStreamResponse>;

export const EpisodeAudioState = z.object({
  state: z.enum(["none", "preparing", "ready"]),
  size: z.number().optional(),
  bytesDone: z.number().optional(),
});
export type EpisodeAudioState = z.infer<typeof EpisodeAudioState>;

// --- discovery -------------------------------------------------------------------------------

export const DiscoverResult = z.object({
  title: z.string(),
  author: z.string().nullable(),
  feedUrl: z.string(),
  itunesId: z.string().nullable(),
  episodeCount: z.number().nullable(),
});
export type DiscoverResult = z.infer<typeof DiscoverResult>;
export const DiscoverResponse = z.object({ results: z.array(DiscoverResult) });
export type DiscoverResponse = z.infer<typeof DiscoverResponse>;

/** Error codes the Add podcast flow can return (4a.7). */
export const PodcastErrorCodes = [
  "invalid_request",
  "wrong_library_kind",
  "already_subscribed",
  "bucket_read_only",
  "feed_url_invalid",
  "feed_url_blocked",
  "feed_unreachable",
  "feed_too_large",
  "not_a_feed",
  "no_playable_episodes",
  "podcasts_disabled",
  "rate_limited",
] as const;
