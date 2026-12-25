/**
 * Phase 9b: input and output schemas of the MCP tools (`POST /mcp`). The server turns these into the
 * tools' JSON Schemas and validates every call with them. Text that comes from the library (titles,
 * tags, podcast descriptions, display names, audit details) only ever appears in structured fields and in
 * the JSON text copy of them, never in a tool's one-line summary.
 */
import { z } from "zod";
import { RadioSeed, SmartRules } from "./music.js";
import { SERMON_SORTS, SERMON_STATUSES } from "./sermons.js";

const id = z.string().min(1).max(100);
const idsOf = (max: number) => z.array(id).min(1).max(max);
const limit = z.number().int().min(1).max(50).default(20);
const cursor = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Opaque cursor from the previous page's nextCursor");
const page = { limit, cursor };
const name = z.string().trim().min(1).max(100);

// --- member reads (library:read) --------------------------------------------------------------

export const McpWhoamiInput = z.object({});
export const MCP_SEARCH_KINDS = [
  "tracks",
  "albums",
  "artists",
  "genres",
  "books",
  "sermons",
  "podcasts",
  "playlists",
] as const;
export const McpSearchInput = z.object({
  query: z.string().min(1).max(200),
  kinds: z.array(z.enum(MCP_SEARCH_KINDS)).min(1).max(8).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Results per kind (the cursor only works when exactly one kind is searched)"),
  cursor,
});
export const McpGetAlbumInput = z.object({ albumId: id });
export const McpGetArtistInput = z.object({ artistId: id });
export const McpGetGenreInput = z.object({ genreId: id, ...page });
export const McpBrowseMusicInput = z.object({
  view: z.enum(["recent", "genres", "years"]).default("recent"),
  yearFrom: z.number().int().min(1000).max(3000).optional(),
  yearTo: z.number().int().min(1000).max(3000).optional(),
  ...page,
});
export const McpListPlaylistsInput = z.object({
  includeLiked: z.boolean().default(true).describe("Include the Liked Songs list"),
  ...page,
});
export const McpGetPlaylistInput = z.object({
  playlistId: z.string().min(1).max(100).describe('A playlist id, or "liked" for Liked Songs'),
  ...page,
});
export const MCP_PERIODS = ["7d", "30d", "90d", "365d", "all"] as const;
export const McpListeningStatsInput = z.object({
  period: z.enum(MCP_PERIODS).default("30d"),
  topLimit: z.number().int().min(1).max(25).default(10),
});
export const McpRecentlyPlayedInput = z.object({ ...page });
export const McpListLikedInput = z.object({ ...page });
export const McpSuggestTracksInput = z.object({
  seed: RadioSeed,
  limit: z.number().int().min(1).max(100).default(25),
  excludeTrackIds: z.array(id).max(200).optional(),
});
export const McpPreviewSmartPlaylistInput = z.object({ rules: SmartRules });
export const McpBooksInProgressInput = z.object({ ...page });
export const McpListPodcastsInput = z.object({
  followedOnly: z.boolean().default(true),
  includeNewEpisodes: z.boolean().default(true),
  ...page,
});

export const McpListSermonsInput = z.object({
  preacherId: id.optional().describe("A preacher id from this tool's preachers list"),
  seriesId: id.optional().describe("A series id from this tool's series list"),
  query: z.string().min(1).max(200).optional().describe("Words in the title, preacher or series"),
  status: z.enum(SERMON_STATUSES).default("all"),
  sort: z.enum(SERMON_SORTS).default("newest"),
  ...page,
});
export const McpGetSermonInput = z.object({ sermonId: id });
export const McpGetPodcastInput = z.object({
  podcastId: id,
  sort: z.enum(["newest", "oldest"]).default("newest"),
  unplayedOnly: z.boolean().default(false),
  ...page,
});
export const McpGetEpisodeInput = z.object({ episodeId: id });
export const McpRefreshPodcastInput = z.object({ podcastId: id });

// --- member writes (library:write) ---------------------------------------------------------------

export const McpCreatePlaylistInput = z.object({
  name,
  trackIds: z.array(id).max(500).optional(),
  albumIds: z.array(id).max(100).optional().describe("Each album adds all its tracks, in order"),
});
export const McpAddToPlaylistInput = z.object({
  playlistId: id,
  trackIds: z.array(id).max(500).optional(),
  albumIds: z.array(id).max(100).optional(),
});
export const McpReorderPlaylistInput = z.object({
  playlistId: id,
  trackIds: z
    .array(id)
    .min(1)
    .max(5000)
    .describe("Exactly the playlist's current tracks, in the new order. No track can be dropped."),
});
export const McpRenamePlaylistInput = z.object({ playlistId: id, name });
export const McpRemoveFromPlaylistInput = z.object({
  playlistId: id,
  trackIds: z.array(id).min(1).max(500).describe("Tracks to take out of the playlist"),
});
export const McpDeletePlaylistInput = z.object({
  playlistId: id,
  confirmName: name.describe(
    "The playlist's exact current name, as a check that the right playlist is being deleted",
  ),
});
export const McpSetPlaylistCoverInput = z.object({
  playlistId: id,
  albumId: id.nullable().describe("An album id, or null to clear the cover"),
});
export const McpCreateSmartPlaylistInput = z.object({ name, rules: SmartRules });
export const McpUpdateSmartPlaylistInput = z
  .object({ playlistId: id, name: name.optional(), rules: SmartRules.optional() })
  .refine((v) => v.name !== undefined || v.rules !== undefined, {
    message: "Send name, rules or both",
  });
export const McpFreezeSmartPlaylistInput = z.object({ playlistId: id });
export const McpSaveSuggestionsInput = z.object({
  name,
  seed: RadioSeed,
  limit: z.number().int().min(1).max(100).default(50),
  excludeTrackIds: z.array(id).max(200).optional(),
});
export const McpLikeTracksInput = z.object({ trackIds: idsOf(200) });
export const McpUnlikeTracksInput = z.object({ trackIds: idsOf(200) });
export const McpFollowPodcastInput = z
  .object({
    podcastId: id.optional().describe("A podcast already in the library"),
    feedUrl: z.string().trim().min(1).max(4096).optional().describe("RSS feed of a new show"),
    libraryId: id.optional().describe("Podcast library for a new feed"),
  })
  .refine((v) => (v.podcastId !== undefined) !== (v.feedUrl !== undefined), {
    message: "Send either podcastId or feedUrl",
  });
export const McpUnfollowPodcastInput = z.object({ podcastId: id });
export const McpMarkFinishedInput = z.object({
  kind: z.enum(["book", "sermon", "episode"]),
  id,
});

// --- requests ---------------------------------------------------------------------------------

export const McpSearchAlbumToRequestInput = z.object({ query: z.string().trim().min(2).max(100) });
export const McpRequestAlbumInput = z.object({
  mbid: z.string().trim().min(1).max(64).describe("MusicBrainz release-group id from the search"),
});
export const McpListMyRequestsInput = z.object({
  status: z
    .enum([
      "pending_approval",
      "sent",
      "downloading",
      "imported",
      "available",
      "rejected",
      "cancelled",
      "failed",
      "stalled",
    ])
    .optional(),
  ...page,
});
export const McpCancelRequestInput = z.object({ requestId: z.string().min(1).max(40) });

// --- admin reads (admin:read) ----------------------------------------------------------------

export const McpAdminListUsersInput = z.object({
  inactiveDays: z
    .number()
    .int()
    .min(1)
    .max(3650)
    .optional()
    .describe("Only users with no session activity in this many days"),
  disabled: z.boolean().optional(),
  ...page,
});
export const McpAdminGetUserInput = z.object({ userId: id });
export const McpAdminUsageInput = z.object({
  period: z.enum(["today", "7d", "30d", "all"]).default("30d"),
  ...page,
});
export const McpAdminListLibrariesInput = z.object({ ...page });
export const McpAdminLibraryGrantsInput = z.object({ libraryId: id });
export const McpAdminScanStatusInput = z.object({
  libraryId: id.optional(),
  limit: z.number().int().min(1).max(10).default(3).describe("Runs per library"),
});
export const McpAdminRequestQueueInput = z.object({
  status: z.enum(["pending_approval", "failed", "stalled", "sent", "downloading"]).optional(),
  ...page,
});
export const McpAdminAuditInput = z.object({
  userId: id.optional().describe("Events by or about this user"),
  action: z.string().min(1).max(64).optional().describe("For example login.fail or grant.set"),
  since: z.number().int().min(0).optional().describe("Epoch milliseconds"),
  until: z.number().int().min(0).optional().describe("Epoch milliseconds"),
  ...page,
});
export const McpAdminServerStatusInput = z.object({});

// --- admin writes (admin:write); strict so an unknown field such as isAdmin is refused ---------

export const McpAdminCreateUserInput = z.strictObject({
  username: z.string().trim().min(3).max(32),
  displayName: z.string().trim().max(100).optional(),
  libraryIds: z.array(id).max(50).optional().describe("Libraries to give them (as listeners)"),
  maxStorageBytes: z
    .number()
    .int()
    .min(0)
    .max(2 ** 50)
    .optional(),
  maxLibraries: z.number().int().min(0).max(1000).optional(),
});
export const McpAdminCreateLibraryInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["music", "book", "podcast", "sermon"]),
  prefix: z.string().trim().min(1).max(1024).describe("Folder in the existing media bucket"),
  bookLayout: z
    .enum(["folders", "sermons"])
    .optional()
    .describe(
      "Legacy and optional: pass kind sermon for a sermons library (every audio file is its own sermon and top folders are preachers). bookLayout sermons on a book library is accepted and means kind sermon.",
    ),
  grantTo: z.array(id).max(50).optional().describe("User ids to give access (as listeners)"),
});
export const McpAdminRenameLibraryInput = z.strictObject({
  libraryId: id,
  name: z.string().trim().min(1).max(200),
});
export const McpAdminCreateInviteInput = z.strictObject({
  libraryIds: z.array(id).max(50).optional().describe("Libraries the new member gets"),
  expiresInHours: z
    .number()
    .positive()
    .max(24 * 30)
    .optional(),
  maxUses: z.number().int().min(1).max(100).default(1),
  note: z.string().trim().max(200).optional(),
});
export const McpAdminRevokeInviteInput = z.strictObject({ inviteId: id });
export const McpAdminSetUserDisabledInput = z.strictObject({ userId: id, disabled: z.boolean() });
export const McpAdminSetQuotaInput = z
  .strictObject({
    userId: id,
    maxStorageBytes: z
      .number()
      .int()
      .min(0)
      .max(2 ** 50)
      .optional(),
    maxLibraries: z.number().int().min(0).max(1000).optional(),
  })
  .refine((v) => v.maxStorageBytes !== undefined || v.maxLibraries !== undefined, {
    message: "Send maxStorageBytes, maxLibraries or both",
  });
export const McpAdminEndSessionsInput = z.strictObject({ userId: id });
export const McpAdminSetGrantInput = z.strictObject({
  libraryId: id,
  userId: id,
  canDownload: z.boolean().default(true),
  canUpload: z.boolean().default(false),
});
export const McpAdminRevokeGrantInput = z.strictObject({ libraryId: id, userId: id });
export const McpAdminScanLibraryInput = z.strictObject({
  libraryId: id,
  full: z.boolean().default(false),
});
export const McpAdminListSharesInput = z.strictObject({
  userId: id.optional().describe("Only this member's links"),
  cursor: z.string().min(1).max(200).optional().describe("The nextCursor of the previous page"),
  limit: z.number().int().min(1).max(50).default(20),
});
export const McpAdminShareCacheInput = z.strictObject({});
export const McpAdminRevokeShareInput = z.strictObject({
  shareId: id,
  confirmTitle: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe(
      "The link's exact current title (from admin_list_shares), as a check that the right link is being revoked",
    ),
});
export const McpAdminClearShareCacheInput = z.strictObject({
  shareId: id.optional().describe("One link's id; leave out to clear every link's cached audio"),
});
export const McpAdminApproveRequestInput = z.strictObject({ requestId: id });
export const McpAdminRejectRequestInput = z.strictObject({
  requestId: id,
  reason: z.string().trim().max(200).optional(),
});
export const McpAdminRetryRequestInput = z.strictObject({ requestId: id });

// --- outputs (fragments) --------------------------------------------------------------------------

export const McpArtistRef = z.looseObject({ id: z.string(), name: z.string() });
export const McpTrack = z.looseObject({
  id: z.string(),
  title: z.string(),
  artists: z.array(McpArtistRef),
  albumId: z.string(),
  album: z.string(),
  year: z.number().nullable(),
  durationMs: z.number(),
  liked: z.boolean(),
});
export type McpTrack = z.infer<typeof McpTrack>;
export const McpAlbum = z.looseObject({
  id: z.string(),
  title: z.string(),
  artist: McpArtistRef,
  year: z.number().nullable(),
  trackCount: z.number(),
  durationMs: z.number(),
  url: z.string().optional(),
});
export type McpAlbum = z.infer<typeof McpAlbum>;
export const McpPlaylistRef = z.looseObject({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["manual", "smart", "liked"]),
  trackCount: z.number(),
  durationMs: z.number(),
  coverAlbumId: z.string().nullable().optional(),
  url: z.string().optional(),
});
export type McpPlaylistRef = z.infer<typeof McpPlaylistRef>;
export const McpNextCursor = z.string().nullable();

/** The (loose) shape of every tool's `structuredContent`; each tool narrows it in the server. */
export const McpAnyOutput = z.looseObject({});
