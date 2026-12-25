import { z } from "zod";

/**
 * Snippet sharing: a member shares a short range of a song, episode, audiobook or sermon as a link
 * anyone can open (`/s/<token>`). The server cuts the clip itself. `kind` is what people see:
 * `book` and `sermon` are both items, told apart by `items.kind`. A `playlist` share is the whole
 * playlist as it was when shared: every song plays up to the music cap, in order, on one page.
 */

export const SHARE_KINDS = ["track", "episode", "book", "sermon", "playlist"] as const;
export const ShareKind = z.enum(SHARE_KINDS);
export type ShareKind = z.infer<typeof ShareKind>;

/** Derived, not stored: `preparing` until the clip file exists (it is rebuilt on demand), or `failed`. */
export const SHARE_STATES = ["preparing", "ready", "failed"] as const;
export const ShareState = z.enum(SHARE_STATES);
export type ShareState = z.infer<typeof ShareState>;

export const SHARE_FAILURES = [
  "source_unavailable",
  "unsupported_audio",
  "too_large",
  "build_failed",
] as const;
export const ShareFailure = z.enum(SHARE_FAILURES);
export type ShareFailure = z.infer<typeof ShareFailure>;

/** Server settings a client needs to draw the share sheet. */
export const ShareLimits = z.object({
  /** False: no new links; clients hide the Share button. */
  enabled: z.boolean(),
  /** Shortest clip, fixed (5 s). */
  minMs: z.number(),
  maxMusicMs: z.number(),
  /** Episodes, audiobooks and sermons. */
  maxSpokenMs: z.number(),
  ttlDays: z.number(),
  /** Active (not expired, not revoked) links per member. */
  maxActive: z.number(),
  /** Most songs in a shared playlist; 0 means playlist sharing is off (clients hide "Share playlist"). */
  maxPlaylistTracks: z.number(),
});
export type ShareLimits = z.infer<typeof ShareLimits>;

export const ShareOut = z.object({
  id: z.string(),
  kind: ShareKind,
  /** Track id, episode id or item id; the playlist id for a playlist share (`liked` for Liked Songs). */
  targetId: z.string(),
  title: z.string(),
  /** Artist, podcast name, author or preacher (a snapshot from creation). */
  subtitle: z.string().nullable(),
  /**
   * The range actually used (item-level for books and sermons). A playlist share: `startMs` is 0 and
   * `endMs` the total playing time of its clips.
   */
  startMs: z.number(),
  endMs: z.number(),
  /** Songs in a playlist share (the title is the playlist name, the subtitle "N songs"); null otherwise. */
  trackCount: z.number().nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
  state: ShareState,
  failure: ShareFailure.nullable(),
  /** Absolute link (`SB_PUBLIC_URL` or the request's origin). */
  url: z.string(),
  /** `/s/<token>` */
  path: z.string(),
  playCount: z.number(),
  lastPlayedAt: z.number().nullable(),
});
export type ShareOut = z.infer<typeof ShareOut>;

/**
 * `POST /api/shares`. `startMs` and `endMs` (integers, milliseconds from the start of the track,
 * episode or whole book) are required for every kind but `playlist`, and rejected for it: `id` is then
 * a playlist id of the member (or `liked`).
 */
export const ShareCreate = z.object({
  kind: ShareKind,
  id: z.string().min(1).max(100),
  startMs: z.number().optional(),
  endMs: z.number().optional(),
});
export type ShareCreate = z.infer<typeof ShareCreate>;

/** `GET /api/shares` */
export const SharesResponse = z.object({
  limits: ShareLimits,
  shares: z.array(ShareOut),
});
export type SharesResponse = z.infer<typeof SharesResponse>;

export const AdminShareOut = ShareOut.extend({
  userId: z.string(),
  username: z.string(),
  /** Bytes of this link's audio on the server's disk now (0 when nothing is cached; it is cut again when played). */
  cacheBytes: z.number(),
});
export type AdminShareOut = z.infer<typeof AdminShareOut>;

/** `GET /api/admin/shares` */
export const AdminSharesQuery = z.object({
  userId: z.string().min(1).max(100).optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AdminSharesQuery = z.infer<typeof AdminSharesQuery>;

export const AdminSharesResponse = z.object({
  shares: z.array(AdminShareOut),
  nextCursor: z.string().nullable(),
});
export type AdminSharesResponse = z.infer<typeof AdminSharesResponse>;

/** The most links `GET /api/admin/shares/cache` lists. */
export const SHARE_CACHE_LINK_LIMIT = 500;

/** One link's cached audio: a clip is one file, a playlist link has one per song played so far. */
export const ShareCacheLink = z.object({
  shareId: z.string(),
  bytes: z.number(),
  fileCount: z.number(),
  /** Latest time one of its files was written or served (ms); the idle rule counts from here. */
  lastUsedAt: z.number(),
  /** Null for files with no row (a link that was deleted). */
  title: z.string().nullable(),
  kind: ShareKind.nullable(),
  userId: z.string().nullable(),
  username: z.string().nullable(),
  /** False when the link is revoked, expired or has no row: its files go at the next hourly purge. */
  active: z.boolean(),
});
export type ShareCacheLink = z.infer<typeof ShareCacheLink>;

/** `GET /api/admin/shares/cache` */
export const ShareCacheSummary = z.object({
  /** Bytes of cached audio, all links (files still being built are not counted). */
  totalBytes: z.number(),
  fileCount: z.number(),
  /** `SB_SHARE_CACHE_MAX_MB` in bytes. */
  budgetBytes: z.number(),
  /** `SB_SHARE_CACHE_IDLE_DAYS`; 0 means the idle rule is off. */
  idleDays: z.number(),
  /** Links with files on disk, largest first, at most `SHARE_CACHE_LINK_LIMIT`. */
  links: z.array(ShareCacheLink),
  /** How many links have files (can exceed `links.length`). */
  linkCount: z.number(),
  /** True when `links` was cut at the limit. */
  truncated: z.boolean(),
});
export type ShareCacheSummary = z.infer<typeof ShareCacheSummary>;

/** `POST /api/admin/shares/cache/clear`: one link's cache, or every link's when `shareId` is left out. */
export const ShareCacheClear = z.object({ shareId: z.string().min(1).max(100).optional() });
export type ShareCacheClear = z.infer<typeof ShareCacheClear>;

export const ShareCacheClearResponse = z.object({
  /** Files deleted. */
  files: z.number(),
  bytes: z.number(),
  /** Files left alone: used in the last 5 minutes, or being built right now. */
  skipped: z.number(),
});
export type ShareCacheClearResponse = z.infer<typeof ShareCacheClearResponse>;
