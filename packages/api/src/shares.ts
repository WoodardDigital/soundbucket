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
