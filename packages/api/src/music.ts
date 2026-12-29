/**
 * Phase 3 (music) wire types: albums, artists, tracks, playlists, plays, music search and the
 * stream/batch responses. Names are stable; change them only compatibly.
 */
import { z } from "zod";

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ArtistRef = z.object({ id: z.string(), name: z.string() });
export type ArtistRef = z.infer<typeof ArtistRef>;

export const GenreRef = z.object({ id: z.string(), name: z.string() });
export type GenreRef = z.infer<typeof GenreRef>;

export const AlbumType = z.enum(["album", "compilation", "single", "ep", "other"]);
export type AlbumType = z.infer<typeof AlbumType>;

export const AlbumSummary = z.object({
  kind: z.literal("album"),
  id: z.string(),
  libraryId: z.string(),
  title: z.string(),
  albumArtist: ArtistRef,
  year: z.number().nullable(),
  type: AlbumType,
  trackCount: z.number(),
  durationMs: z.number(),
  coverHash: z.string().nullable(),
  addedAt: z.number(),
});
export type AlbumSummary = z.infer<typeof AlbumSummary>;

export const TrackSummary = z.object({
  id: z.string(),
  albumId: z.string(),
  albumTitle: z.string(),
  libraryId: z.string(),
  disc: z.number(),
  number: z.number().nullable(),
  title: z.string(),
  artists: z.array(ArtistRef),
  albumArtist: ArtistRef,
  durationMs: z.number(),
  size: z.number(),
  mime: z.string(),
  coverHash: z.string().nullable(),
  canDownload: z.boolean(),
  /** The track's genres in tag order. Optional so older cached copies and older servers still parse. */
  genres: z.array(GenreRef).optional(),
});
export type TrackSummary = z.infer<typeof TrackSummary>;

export const AlbumDetail = AlbumSummary.extend({
  discCount: z.number(),
  sizeBytes: z.number(),
  canDownload: z.boolean(),
  /** Every genre of the album's tracks, most tracks first. */
  genres: z.array(GenreRef),
  tracks: z.array(TrackSummary),
});
export type AlbumDetail = z.infer<typeof AlbumDetail>;

export const ArtistSummary = z.object({
  id: z.string(),
  libraryId: z.string(),
  name: z.string(),
  albumCount: z.number(),
  trackCount: z.number(),
  /** Album whose cover stands in for an artist photo; null when no visible album has art. */
  coverAlbumId: z.string().nullable().optional(),
  coverHash: z.string().nullable().optional(),
});
export type ArtistSummary = z.infer<typeof ArtistSummary>;

export const ArtistDetail = z.object({
  artist: ArtistSummary,
  albums: z.array(AlbumSummary),
  appearsOn: z.array(AlbumSummary),
});
export type ArtistDetail = z.infer<typeof ArtistDetail>;

export const GenreSummary = z.object({
  id: z.string(),
  libraryId: z.string(),
  name: z.string(),
  albumCount: z.number(),
  trackCount: z.number(),
});
export type GenreSummary = z.infer<typeof GenreSummary>;

/** A genre with its albums (every album that has a track in it) and one page of its tracks. */
export const GenreDetail = z.object({
  genre: GenreSummary,
  albums: z.array(AlbumSummary),
  tracks: z.array(TrackSummary),
  /** Visible tracks in the genre (`tracks` is a slice of them). */
  total: z.number(),
});
export type GenreDetail = z.infer<typeof GenreDetail>;

/** Equals the most track ids one playlist request accepts. */
export const GENRE_TRACK_IDS_MAX = 500;
/** Up to `GENRE_TRACK_IDS_MAX` track ids of a genre in play order, for play all and add all. */
export const GenreTrackIds = z.object({
  trackIds: z.array(z.string()),
  total: z.number(),
});
export type GenreTrackIds = z.infer<typeof GenreTrackIds>;

export const PlaylistSummary = z.object({
  id: z.string(),
  name: z.string(),
  trackCount: z.number(),
  durationMs: z.number(),
  updatedAt: z.number(),
  containsTrack: z.boolean().optional(),
  /** Phase 8: `manual` (default), `smart` (rules) or `liked` (the Liked Songs system entry). */
  kind: z.enum(["manual", "smart", "liked"]).optional(),
  /** The album chosen as the cover, and its art hash while it is still in the caller's scope. */
  coverAlbumId: z.string().nullable().optional(),
  coverHash: z.string().nullable().optional(),
});
export type PlaylistSummary = z.infer<typeof PlaylistSummary>;

export const PlaylistDetail = PlaylistSummary.extend({
  createdAt: z.number(),
  unavailableCount: z.number(),
  unavailableIds: z.array(z.string()),
  /** Phase 8, smart playlists only: the rules and a hash of the ordered track ids. */
  rules: z.lazy(() => SmartRules).optional(),
  contentHash: z.string().optional(),
  /** The owner lets other members play this playlist from an NFC tag: true (on) or false (turned off). Left out until the owner sets it once. Owner reads only. */
  tagPlay: z.boolean().optional(),
  tracks: z.array(TrackSummary),
});
export type PlaylistDetail = z.infer<typeof PlaylistDetail>;

/** `GET /api/playlists/:id/tag-play`: the songs a tag tap plays for this caller. No owner, no count of what was left out. */
export const PlaylistTagPlay = z.object({
  id: z.string(),
  name: z.string(),
  tracks: z.array(TrackSummary),
});
export type PlaylistTagPlay = z.infer<typeof PlaylistTagPlay>;

/** `POST /api/playlists` answers with the detail plus how many requested tracks were skipped. */
export const PlaylistCreateResponse = PlaylistDetail.extend({ skipped: z.number() });
export type PlaylistCreateResponse = z.infer<typeof PlaylistCreateResponse>;

// --- list responses ---------------------------------------------------------------------------

export const AlbumsResponse = z.object({ albums: z.array(AlbumSummary), total: z.number() });
export type AlbumsResponse = z.infer<typeof AlbumsResponse>;
export const ArtistsResponse = z.object({ artists: z.array(ArtistSummary), total: z.number() });
export type ArtistsResponse = z.infer<typeof ArtistsResponse>;
export const TracksResponse = z.object({ tracks: z.array(TrackSummary), total: z.number() });
export type TracksResponse = z.infer<typeof TracksResponse>;
export const GenresResponse = z.object({ genres: z.array(GenreSummary) });
export type GenresResponse = z.infer<typeof GenresResponse>;
export const PlaylistsResponse = z.object({ playlists: z.array(PlaylistSummary) });
export type PlaylistsResponse = z.infer<typeof PlaylistsResponse>;

export const MusicSearchResponse = z.object({
  albums: z.array(AlbumSummary),
  artists: z.array(ArtistSummary),
  tracks: z.array(TrackSummary),
  playlists: z.array(PlaylistSummary),
  /** Genres whose name contains the query. */
  genres: z.array(GenreSummary).optional(),
});
export type MusicSearchResponse = z.infer<typeof MusicSearchResponse>;

// --- queries ----------------------------------------------------------------------------------

const paging = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
};

export const AlbumsQuery = z.object({
  library: z.string().min(1).max(100).optional(),
  artist: z.string().min(1).max(100).optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(["added", "title", "artist", "year"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  ...paging,
});
export type AlbumsQuery = z.infer<typeof AlbumsQuery>;

export const ArtistsQuery = z.object({
  library: z.string().min(1).max(100).optional(),
  q: z.string().max(200).optional(),
  ...paging,
});
export type ArtistsQuery = z.infer<typeof ArtistsQuery>;

export const TracksQuery = z.object({
  library: z.string().min(1).max(100).optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(["title", "artist", "album", "added"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  ...paging,
});
export type TracksQuery = z.infer<typeof TracksQuery>;

export const GenresQuery = z.object({ library: z.string().min(1).max(100).optional() });
export type GenresQuery = z.infer<typeof GenresQuery>;

export const GenreDetailQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type GenreDetailQuery = z.infer<typeof GenreDetailQuery>;

// --- track playback ---------------------------------------------------------------------------

export const TrackStreamResponse = z.object({
  expiresAt: z.number(),
  url: z.string(),
  mime: z.string(),
  durationMs: z.number(),
});
export type TrackStreamResponse = z.infer<typeof TrackStreamResponse>;

export const TrackStreamsRequest = z.object({
  trackIds: z.array(z.string().min(1).max(100)).min(1).max(10),
});
export type TrackStreamsRequest = z.infer<typeof TrackStreamsRequest>;

export const TrackStreamsResponse = z.object({
  expiresAt: z.number(),
  tracks: z.array(
    z.object({ trackId: z.string(), url: z.string(), mime: z.string(), durationMs: z.number() }),
  ),
  unavailable: z.array(z.string()),
});
export type TrackStreamsResponse = z.infer<typeof TrackStreamsResponse>;

// --- plays ------------------------------------------------------------------------------------

export const PlayContextType = z.enum(["album", "playlist", "liked", "radio"]);
export const PlayPut = z.object({
  clientId: z.string().min(1).max(100),
  trackId: z.string().min(1).max(100),
  contextType: PlayContextType.nullable(),
  contextId: z.string().min(1).max(100).nullable(),
  startedAt: ms,
  listenedMs: ms,
  deviceId: z.string().min(1).max(100),
  /** `false` when the track was played from a downloaded offline copy; missing means `true`. */
  streamed: z.boolean().optional(),
});
export type PlayPut = z.infer<typeof PlayPut>;
export const PlayResponse = z.object({ recorded: z.boolean() });
export type PlayResponse = z.infer<typeof PlayResponse>;

export const SyncPlayResult = z.object({
  clientId: z.string(),
  recorded: z.boolean(),
  error: z.object({ code: z.string() }).nullable(),
});
export type SyncPlayResult = z.infer<typeof SyncPlayResult>;

// --- playlist requests ------------------------------------------------------------------------

const playlistName = z.string().trim().min(1).max(100);
const trackIds = z.array(z.string().min(1).max(100)).max(500);
const albumIds = z.array(z.string().min(1).max(100)).max(100);

export const PlaylistCreate = z
  .object({
    name: playlistName,
    trackIds: trackIds.optional(),
    albumId: z.string().min(1).max(100).optional(),
    albumIds: albumIds.optional(),
    /** Phase 8: creates a smart playlist; mutually exclusive with the track and album fields. */
    rules: z.lazy(() => SmartRules).optional(),
  })
  .refine((v) => [v.trackIds, v.albumId, v.albumIds, v.rules].filter(Boolean).length <= 1, {
    message: "Send at most one of trackIds, albumId, albumIds and rules",
  });
export type PlaylistCreate = z.infer<typeof PlaylistCreate>;

export const PlaylistRename = z.object({ name: playlistName });
export type PlaylistRename = z.infer<typeof PlaylistRename>;

export const PlaylistAddTracks = z
  .object({
    trackIds: trackIds.optional(),
    albumId: z.string().min(1).max(100).optional(),
    albumIds: albumIds.optional(),
  })
  .refine((v) => [v.trackIds, v.albumId, v.albumIds].filter(Boolean).length === 1, {
    message: "Send exactly one of trackIds, albumId and albumIds",
  });
export type PlaylistAddTracks = z.infer<typeof PlaylistAddTracks>;
export const PlaylistAddResponse = z.object({ added: z.number(), skipped: z.number() });
export type PlaylistAddResponse = z.infer<typeof PlaylistAddResponse>;

/** Matches the largest value `SB_PLAYLIST_MAX_TRACKS` accepts, so a raised cap never blocks a reorder. */
export const PLAYLIST_MAX_TRACKS_LIMIT = 100_000;
export const PlaylistOrder = z.object({
  trackIds: z.array(z.string().min(1).max(100)).max(PLAYLIST_MAX_TRACKS_LIMIT),
});
export type PlaylistOrder = z.infer<typeof PlaylistOrder>;

export const PlaylistsQuery = z.object({ trackId: z.string().min(1).max(100).optional() });
export type PlaylistsQuery = z.infer<typeof PlaylistsQuery>;

// --- home -------------------------------------------------------------------------------------

export const ShortcutTile = z.object({
  kind: z.enum(["book", "sermon", "album", "playlist", "liked"]),
  id: z.string(),
  title: z.string(),
  coverHash: z.string().nullable(),
  /** Playlist tiles: the album whose art `coverHash` is (`/api/items/<coverAlbumId>/cover`). */
  coverAlbumId: z.string().nullable().optional(),
});
export type ShortcutTile = z.infer<typeof ShortcutTile>;

// --- phase 8: likes, home rows, smart playlists, radio -----------------------------------------

export const LikeResponse = z.object({ liked: z.literal(true), likedAt: z.number() });
export type LikeResponse = z.infer<typeof LikeResponse>;
/** `DELETE /api/tracks/:id/like` (idempotent). */
export const UnlikeResponse = z.object({ liked: z.literal(false) });
export type UnlikeResponse = z.infer<typeof UnlikeResponse>;
/** `POST /api/likes`: like or unlike up to 500 tracks at once. */
export const LikesBulk = z.object({
  trackIds: z.array(z.string().min(1).max(100)).min(1).max(500),
  liked: z.boolean(),
});
export type LikesBulk = z.infer<typeof LikesBulk>;
export const LikesBulkResponse = z.object({
  /** Tracks whose state changed. */
  changed: z.number(),
  /** Requested ids that were not reachable (likes only; an unlike never skips). */
  skipped: z.number(),
  updatedAt: z.number().nullable(),
});
export type LikesBulkResponse = z.infer<typeof LikesBulkResponse>;
export const LikesQuery = z.object({
  sort: z.enum(["liked", "title", "artist", "album"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  ...paging,
});
export type LikesQuery = z.infer<typeof LikesQuery>;
export const LikesResponse = z.object({
  tracks: z.array(TrackSummary),
  total: z.number(),
  unavailableCount: z.number(),
  updatedAt: z.number().nullable(),
  durationMs: z.number(),
});
export type LikesResponse = z.infer<typeof LikesResponse>;
export const LikeIdsResponse = z.object({
  ids: z.array(z.string()),
  updatedAt: z.number().nullable(),
});
export type LikeIdsResponse = z.infer<typeof LikeIdsResponse>;

export const PlaylistsSystemQuery = z.object({
  trackId: z.string().min(1).max(100).optional(),
  system: z.enum(["0", "1"]).optional(),
});
export type PlaylistsSystemQuery = z.infer<typeof PlaylistsSystemQuery>;

export const ContextTile = z.object({
  kind: z.enum(["album", "playlist", "liked", "smart"]),
  id: z.string(),
  title: z.string(),
  coverHash: z.string().nullable(),
  /** Playlist tiles: the album whose art `coverHash` is (`/api/items/<coverAlbumId>/cover`). */
  coverAlbumId: z.string().nullable().optional(),
  lastPlayedAt: z.number(),
});
export type ContextTile = z.infer<typeof ContextTile>;
export const MusicHomeRow = z.discriminatedUnion("id", [
  z.object({
    id: z.literal("recent"),
    title: z.literal("Recently played"),
    items: z.array(ContextTile),
  }),
  z.object({
    id: z.literal("jump_back"),
    title: z.literal("Jump back in"),
    items: z.array(AlbumSummary),
  }),
  z.object({
    id: z.literal("top_month"),
    title: z.literal("Most played this month"),
    items: z.array(TrackSummary),
    playAll: z.literal(true),
  }),
  z.object({
    id: z.literal("added"),
    title: z.literal("Recently added"),
    items: z.array(AlbumSummary),
  }),
  z.object({
    id: z.literal("rediscover"),
    title: z.literal("Rediscover"),
    items: z.array(TrackSummary),
    playAll: z.literal(true),
  }),
]);
export type MusicHomeRow = z.infer<typeof MusicHomeRow>;
export const MusicHomeResponse = z.object({ rows: z.array(MusicHomeRow) });
export type MusicHomeResponse = z.infer<typeof MusicHomeResponse>;

const ruleText = z.string().max(10_000);
const ruleNum = z.number().finite().min(-1e9).max(1e9);
const ruleDays = z.number().int().min(1).max(3650);
export const SmartRule = z.union([
  z.strictObject({
    field: z.enum(["genre", "artist", "albumArtist", "album", "title"]),
    op: z.enum(["is", "isNot", "contains", "notContains"]),
    value: ruleText,
  }),
  z.strictObject({
    field: z.enum(["year", "plays", "durationSec"]),
    op: z.enum(["eq", "lt", "gt"]),
    value: ruleNum,
  }),
  z.strictObject({
    field: z.enum(["year", "plays", "durationSec"]),
    op: z.literal("between"),
    value: z.tuple([ruleNum, ruleNum]),
  }),
  z.strictObject({
    field: z.enum(["added", "lastPlayed"]),
    op: z.enum(["inLastDays", "notInLastDays"]),
    value: ruleDays,
  }),
  z.strictObject({ field: z.literal("lastPlayed"), op: z.literal("never") }),
  z.strictObject({ field: z.literal("liked"), op: z.literal("is"), value: z.boolean() }),
  z.strictObject({
    field: z.literal("library"),
    op: z.enum(["is", "isNot"]),
    value: z.string().min(1).max(100),
  }),
  z.strictObject({
    field: z.literal("albumType"),
    op: z.enum(["is", "isNot"]),
    value: z.enum(["album", "ep", "single", "compilation"]),
  }),
]);
export type SmartRule = z.infer<typeof SmartRule>;
export const SMART_SORT_FIELDS = [
  "added",
  "title",
  "artist",
  "album",
  "year",
  "plays",
  "lastPlayed",
  "liked",
  "random",
] as const;
export const SMART_MAX_TRACKS = 500;
export const SmartRules = z.strictObject({
  match: z.enum(["all", "any"]),
  rules: z.array(SmartRule).min(1).max(20),
  sort: z.strictObject({
    field: z.enum(SMART_SORT_FIELDS),
    order: z.enum(["asc", "desc"]),
  }),
  limit: z.number().int().min(1).max(SMART_MAX_TRACKS).default(100),
});
export type SmartRules = z.infer<typeof SmartRules>;
/** `POST /api/playlists/preview`. */
export const SmartPreviewRequest = z.object({ rules: SmartRules });
export type SmartPreviewRequest = z.infer<typeof SmartPreviewRequest>;
export const SmartPreviewResponse = z.object({
  total: z.number(),
  tracks: z.array(TrackSummary),
});
export type SmartPreviewResponse = z.infer<typeof SmartPreviewResponse>;
export const PlaylistPatch = z
  .object({
    name: playlistName.optional(),
    rules: SmartRules.optional(),
    /** An album id sets the cover; `null` clears it. */
    coverAlbumId: z.string().min(1).max(100).nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.rules !== undefined || v.coverAlbumId !== undefined, {
    message: "Send name, rules or coverAlbumId",
  });
export type PlaylistPatch = z.infer<typeof PlaylistPatch>;

export const RadioSeed = z.object({
  type: z.enum(["track", "album", "artist", "genre", "liked", "tracks"]),
  id: z.string().min(1).max(100).optional(),
  ids: z.array(z.string().min(1).max(100)).min(1).max(10).optional(),
});
export type RadioSeed = z.infer<typeof RadioSeed>;
export const RadioRequest = z.object({
  seed: RadioSeed,
  exclude: z.array(z.string().min(1).max(100)).max(1000).optional(),
  limit: z.number().int().min(1).max(50).default(25),
  session: z.string().min(1).max(200).optional(),
});
export type RadioRequest = z.input<typeof RadioRequest>;
export const RadioResponse = z.object({
  tracks: z.array(TrackSummary),
  session: z.string(),
  seedTitle: z.string(),
});
export type RadioResponse = z.infer<typeof RadioResponse>;
