/**
 * Shared Zod 4 schemas and inferred types for the HTTP API: the phase 2 DTOs and the few phase 1
 * DTOs the PWA needs. The server validates request bodies with these and its tests assert that
 * responses parse against them.
 */
import { z } from "zod";
import { MeDrive } from "./drive.js";
import { HomeResolvedRow } from "./home.js";
import { AlbumSummary, PlayPut, ShortcutTile, SyncPlayResult } from "./music.js";
import { MePasskeys } from "./passkeys.js";
import { EpisodeSummary } from "./podcasts.js";
import { SermonSummary } from "./sermons.js";
import { QuotaView, UploadsAvailability } from "./uploads.js";

export * from "./auth.js";
export * from "./client-errors.js";
export * from "./drive.js";
export * from "./home.js";
export * from "./mcp.js";
export * from "./music.js";
export * from "./oauth.js";
export * from "./passkeys.js";
export * from "./podcasts.js";
export * from "./requests.js";
export * from "./sermons.js";
export * from "./shares.js";
export * from "./skip.js";
export * from "./storage.js";
export * from "./uploads.js";
export * from "./youtube.js";

// --- phase 1 ---------------------------------------------------------------------------------

export const SessionUser = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string().nullable(),
  isAdmin: z.boolean(),
  totpEnabled: z.boolean(),
});
export type SessionUser = z.infer<typeof SessionUser>;

export const SessionResponse = z.object({
  user: SessionUser,
  mfaSetupRequired: z.boolean(),
  expiresAt: z.number(),
  token: z.string().optional(),
});
export type SessionResponse = z.infer<typeof SessionResponse>;

export const MfaRequiredResponse = z.object({
  mfaRequired: z.literal(true),
  challenge: z.string(),
});
export type MfaRequiredResponse = z.infer<typeof MfaRequiredResponse>;

export const LibraryRole = z.enum(["listener", "library_admin"]);
export const LibraryKind = z.enum(["book", "music", "podcast", "sermon"]);
/**
 * Book libraries: `folders` = a folder is a book. `sermons` is the legacy way to ask for a sermons
 * library (`{ kind: "book", bookLayout: "sermons" }`): the server turns it into kind `sermon`. The
 * server only ever sends `folders` now; sermons libraries have `kind: "sermon"`.
 */
export const BookLayout = z.enum(["folders", "sermons"]);
export type BookLayout = z.infer<typeof BookLayout>;

export const MeLibrary = z.object({
  id: z.string(),
  name: z.string(),
  kind: LibraryKind,
  /** Absent on older servers (treat as `folders`). */
  bookLayout: BookLayout.optional(),
  role: LibraryRole,
  canDownload: z.boolean(),
  /** Phase 5. Optional so older fixtures still parse; the server always sends them. */
  canUpload: z.boolean().optional(),
  owned: z.boolean().optional(),
  /** Phase 6: where the bytes live. Absent on older servers (treat as `s3`). */
  storageType: z.enum(["s3", "gdrive"]).optional(),
  /** Phase 6: a Drive library is visible to its owner and admins only (plus grantees). */
  private: z.boolean().optional(),
  sharedBy: z.string().nullable().optional(),
  /** Phase 6: Drive libraries only. `reason` says why uploads are off (see `DriveUploadsReason`). */
  uploads: z.object({ available: z.boolean(), reason: z.string().nullable() }).optional(),
});

/**
 * Per-account default views and theme. Every key is optional (absent = today's behaviour). A library
 * id is stored as given; `null` means "All libraries". Podcasts have no library switcher, so there is
 * no `podcastsLibrary`. `theme` picks the look (absent = `modern`); `classicScheme` is the Classic
 * theme's light/dark choice (absent = `system`).
 */
export const UserPreferences = z.strictObject({
  homeFilter: z.enum(["all", "books", "music", "podcasts"]).optional(),
  booksLibrary: z.string().min(1).max(64).nullable().optional(),
  musicLibrary: z.string().min(1).max(64).nullable().optional(),
  musicView: z.enum(["overview", "playlists", "artists", "genres", "songs"]).optional(),
  theme: z.enum(["modern", "classic"]).optional(),
  classicScheme: z.enum(["light", "dark", "system"]).optional(),
  /** Phase 8: start similar music when an album or playlist ends (absent = on). */
  musicAutoplay: z.boolean().optional(),
  /**
   * Libraries this member switched off for their own account (absent = none hidden). Whole-list
   * replace in `PATCH /api/me/preferences`. Hiding only removes the library from this account's
   * listening views; it changes no access right and nothing other members see.
   */
  hiddenLibraries: z.array(z.string().min(1).max(64)).max(200).optional(),
});
export type UserPreferences = z.infer<typeof UserPreferences>;
/** `PATCH /api/me/preferences`: a partial update; unknown keys are rejected. */
export type UserPreferencesPatch = UserPreferences;

/**
 * Preferences written before the themes were renamed used `theme: "spotify" | "gmusic"` and
 * `gmusicScheme`. Map them to `modern` / `classic` / `classicScheme`; the new key wins if both are
 * present. Anything that is not a plain object passes through untouched (and fails validation).
 */
export function normalizeLegacyPreferences(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const { gmusicScheme, ...rest } = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest };
  if (out.theme === "spotify") out.theme = "modern";
  else if (out.theme === "gmusic") out.theme = "classic";
  if (gmusicScheme !== undefined && !("classicScheme" in out)) out.classicScheme = gmusicScheme;
  return out;
}

/** What `PATCH /api/me/preferences` accepts, and how stored rows are read: old names are normalised. */
export const UserPreferencesPatch = z.preprocess(normalizeLegacyPreferences, UserPreferences);

export const MeResponse = SessionUser.extend({
  /** Default views; libraries that are gone or no longer accessible are already read as `null`. */
  preferences: z.preprocess(normalizeLegacyPreferences, UserPreferences).optional(),
  mfaSetupRequired: z.boolean(),
  /** The libraries this member listens to: reachable and not hidden (`hiddenLibraries`). */
  libraries: z.array(MeLibrary),
  /**
   * Libraries the caller can still reach but hid for their own account. Same shape as `libraries`
   * (at least id, name and kind) so the settings screen can list them and the management screens
   * (uploads, Drive) keep working for a hidden library. Absent on older servers.
   */
  hiddenLibraries: z.array(MeLibrary).optional(),
  /**
   * `SB_PLAY_MIN_SECONDS`: a play counts after `min(playMinSeconds, half the track)` of listening.
   * The server always sends it; optional so older fixtures still parse.
   */
  playMinSeconds: z.number().int().optional(),
  /** Phase 5: `null` in a restricted session. */
  quota: QuotaView.nullable().optional(),
  uploads: UploadsAvailability.optional(),
  /** Phase 6: present when the server knows about Drive (`enabled` may be false). */
  drive: MeDrive.optional(),
  /** Passkey availability and this user's count. Absent on older servers: treat as unavailable. */
  passkeys: MePasskeys.optional(),
});
export type MeResponse = z.infer<typeof MeResponse>;

export const ScanCounts = z.object({
  listed: z.number(),
  new: z.number(),
  changed: z.number(),
  unchanged: z.number(),
  missing: z.number(),
  purged: z.number(),
  probed: z.number(),
  probeFailed: z.number(),
  relinked: z.number(),
  filesRelinked: z.number().optional(),
  items: z.number(),
});
export type ScanCounts = z.infer<typeof ScanCounts>;

export const ScanRun = z.object({
  id: z.string(),
  libraryId: z.string(),
  trigger: z.enum(["schedule", "manual", "startup", "upload", "poll", "full", "lidarr"]),
  /** Library-relative folders of a targeted scan; `null` for a full run. */
  scope: z.array(z.string()).nullable().optional(),
  full: z.boolean(),
  status: z.enum(["running", "ok", "failed", "interrupted"]),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  counts: ScanCounts,
  error: z.string().nullable(),
  /** Stable code for a failure a user can override with a forced scan (`missing_guard`). */
  errorCode: z.enum(["missing_guard"]).nullable().optional(),
  warnings: z.array(z.string()),
});
export type ScanRun = z.infer<typeof ScanRun>;

export const LibrarySummary = MeLibrary.extend({
  itemCount: z.number(),
  lastScan: z.object({ at: z.number(), status: z.string() }).optional(),
});
export type LibrarySummary = z.infer<typeof LibrarySummary>;
export const LibrariesResponse = z.object({ libraries: z.array(LibrarySummary) });

export const SetupStatus = z.object({ setupRequired: z.boolean() });
export type SetupStatus = z.infer<typeof SetupStatus>;

/** `GET /api/web-config` (public): tells the service worker whether to skip all app caching. */
export const WebConfig = z.object({ devNoCache: z.boolean() });
export type WebConfig = z.infer<typeof WebConfig>;

// --- items -----------------------------------------------------------------------------------

export const PersonRef = z.object({ id: z.string(), name: z.string() });

export const ItemProgress = z.object({
  positionMs: z.number(),
  durationMs: z.number(),
  isFinished: z.boolean(),
  updatedAt: z.number(),
});

export const Bookmark = z.object({
  id: z.string(),
  itemId: z.string(),
  positionMs: z.number(),
  note: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Bookmark = z.infer<typeof Bookmark>;

export const ItemSummary = z.object({
  id: z.string(),
  libraryId: z.string(),
  kind: z.literal("book"),
  title: z.string(),
  subtitle: z.string().nullable(),
  authors: z.array(PersonRef),
  narrators: z.array(PersonRef),
  series: z.array(z.object({ id: z.string(), name: z.string(), sequence: z.string().nullable() })),
  durationMs: z.number(),
  coverHash: z.string().nullable(),
  addedAt: z.number(),
  /** Absent on older servers. Used to order sermons (newest first). */
  publishYear: z.number().nullable().optional(),
  /** Only on a sermon's offline copy (never sent by the server): `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  preachedOn: z.string().nullable().optional(),
  progress: ItemProgress.nullable(),
});
export type ItemSummary = z.infer<typeof ItemSummary>;

export const ItemFile = z.object({
  id: z.string(),
  idx: z.number(),
  offsetMs: z.number(),
  durationMs: z.number(),
  size: z.number(),
  mime: z.string().nullable(),
  codec: z.string().nullable(),
  bitrate: z.number().nullable(),
  downloadPath: z.string(),
});

export const Chapter = z.object({
  idx: z.number(),
  startMs: z.number(),
  endMs: z.number(),
  title: z.string(),
});

export const ItemDetail = ItemSummary.extend({
  description: z.string().nullable(),
  publishYear: z.number().nullable(),
  language: z.string().nullable(),
  isbn: z.string().nullable(),
  asin: z.string().nullable(),
  files: z.array(ItemFile),
  chapters: z.array(Chapter),
  bookmarks: z.array(Bookmark),
  canDownload: z.boolean(),
});
export type ItemDetail = z.infer<typeof ItemDetail>;

export const ItemsResponse = z.object({ items: z.array(ItemSummary), total: z.number() });
export type ItemsResponse = z.infer<typeof ItemsResponse>;

/** A sermon in Continue Listening: the sermon summary under `kind: "sermon"`. */
export const SermonHomeCard = SermonSummary.extend({ kind: z.literal("sermon") });
export type SermonHomeCard = z.infer<typeof SermonHomeCard>;

export const HomeResponse = z.object({
  /** Books and episodes, newest progress first (never albums). */
  continueListening: z.array(z.union([ItemSummary, EpisodeSummary, SermonHomeCard])),
  recentlyAdded: z.array(z.union([ItemSummary, AlbumSummary])),
  shortcuts: z.array(ShortcutTile).default([]),
  /** Phase 4: unfinished, unstarted episodes of followed shows inside the 30-day window. */
  newEpisodes: z.array(EpisodeSummary).default([]),
  /** The member's customizable Home rows, in order, hidden rows left out. */
  rows: z.array(HomeResolvedRow).optional(),
});
export type HomeResponse = z.infer<typeof HomeResponse>;

export const ItemsQuery = z.object({
  kind: z.literal("book").default("book"),
  library: z.string().min(1).max(100).optional(),
  /**
   * `books` (the default) leaves out sermons-layout libraries; `sermons` lists only those; `all` lists
   * both (global search).
   */
  layout: z.enum(["books", "sermons", "all"]).default("books"),
  q: z.string().max(200).optional(),
  sort: z.enum(["added", "title", "author", "progress"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  status: z.enum(["inprogress", "notstarted", "finished"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ItemsQuery = z.infer<typeof ItemsQuery>;

// --- playback --------------------------------------------------------------------------------

export const StreamResponse = z.object({
  expiresAt: z.number(),
  files: z.array(
    z.object({
      fileId: z.string(),
      idx: z.number(),
      url: z.string(),
      offsetMs: z.number(),
      durationMs: z.number(),
      mime: z.string(),
    }),
  ),
});
export type StreamResponse = z.infer<typeof StreamResponse>;

// --- scans -----------------------------------------------------------------------------------

export const ScanRequest = z.object({
  full: z.boolean().optional(),
  force: z.boolean().optional(),
});
export type ScanRequest = z.infer<typeof ScanRequest>;

export const ScanStartResponse = z.object({ run: ScanRun, alreadyRunning: z.boolean() });
export const ScansResponse = z.object({ runs: z.array(ScanRun) });

// --- progress, bookmarks, sync ---------------------------------------------------------------

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ProgressPut = z.object({
  positionMs: ms,
  durationMs: ms,
  isFinished: z.boolean(),
  clientUpdatedAt: ms,
  deviceId: z.string().min(1).max(100),
  listenedMs: ms.optional(),
  /**
   * Did the client stream this from the server or bucket (`true`), or play a downloaded offline
   * copy (`false`)? Only used for the admin bandwidth estimate. Missing means `true` (old clients).
   */
  streamed: z.boolean().optional(),
});
export type ProgressPut = z.infer<typeof ProgressPut>;

export const ProgressRow = z.object({
  targetType: z.enum(["book", "episode"]),
  targetId: z.string(),
  positionMs: z.number(),
  durationMs: z.number(),
  isFinished: z.boolean(),
  finishedAt: z.number().nullable(),
  clientUpdatedAt: z.number(),
  /**
   * Server time (ms) of the last applied write: the pull cursor for `updatedSince`. The server
   * always sends it; it is optional here only so older web fixtures and queued rows still parse.
   */
  serverUpdatedAt: z.number().optional(),
});
export type ProgressRow = z.infer<typeof ProgressRow>;

export const ProgressPutResponse = z.object({ applied: z.boolean(), progress: ProgressRow });
export const ProgressListResponse = z.object({ progress: z.array(ProgressRow) });

export const BookmarkPut = z.object({
  itemId: z.string().min(1).max(100),
  positionMs: ms,
  note: z.string().max(500).default(""),
  clientUpdatedAt: ms,
});
export type BookmarkPut = z.infer<typeof BookmarkPut>;

export const BookmarkPutResponse = z.object({ applied: z.boolean(), bookmark: Bookmark });
export const BookmarksResponse = z.object({ bookmarks: z.array(Bookmark) });

/** One row of `GET /api/bookmarks`: a bookmark or, with `deletedAt` set, its tombstone. */
export const BookmarkSyncRow = Bookmark.extend({
  deletedAt: z.number().nullable(),
  serverUpdatedAt: z.number(),
});
export type BookmarkSyncRow = z.infer<typeof BookmarkSyncRow>;
export const BookmarkSyncResponse = z.object({ bookmarks: z.array(BookmarkSyncRow) });
export type BookmarkSyncResponse = z.infer<typeof BookmarkSyncResponse>;

export const SyncRequest = z.object({
  progress: z
    .array(
      ProgressPut.extend({
        itemId: z.string().min(1).max(100),
        targetType: z.enum(["book", "episode"]).default("book"),
      }),
    )
    .max(200)
    .default([]),
  bookmarks: z
    .array(
      z.discriminatedUnion("op", [
        BookmarkPut.extend({ op: z.literal("upsert"), id: z.string().min(1).max(100) }),
        z.object({
          op: z.literal("delete"),
          id: z.string().min(1).max(100),
          clientUpdatedAt: ms,
        }),
      ]),
    )
    .max(200)
    .default([]),
  plays: z.array(PlayPut).max(200).default([]),
});
export type SyncRequest = z.infer<typeof SyncRequest>;

const EntryError = z.object({ code: z.string() });
export const SyncResponse = z.object({
  progress: z.array(
    z.object({
      itemId: z.string(),
      targetType: z.enum(["book", "episode"]).default("book"),
      applied: z.boolean(),
      progress: ProgressRow.nullable(),
      error: EntryError.nullable(),
    }),
  ),
  bookmarks: z.array(
    z.object({
      id: z.string(),
      applied: z.boolean(),
      bookmark: Bookmark.nullable(),
      error: EntryError.nullable(),
    }),
  ),
  plays: z.array(SyncPlayResult).default([]),
});
export type SyncResponse = z.infer<typeof SyncResponse>;

// --- admin bandwidth usage -------------------------------------------------------------------

/** Where bytes were counted: three exact meters and one estimate for direct plays from the bucket. */
export const UsageSource = z.enum([
  "stream_proxied",
  "download",
  "podcast_proxy",
  "stream_estimated",
]);
export type UsageSource = z.infer<typeof UsageSource>;

const bytes = z.number().int().min(0);
export const UsageBySource = z.object({
  stream_proxied: bytes,
  download: bytes,
  podcast_proxy: bytes,
  stream_estimated: bytes,
});
export type UsageBySource = z.infer<typeof UsageBySource>;

/** Bytes in UTC calendar windows; `bySource` is the split of the last 30 days. */
export const UsageTotals = z.object({
  today: bytes,
  last7d: bytes,
  last30d: bytes,
  allTime: bytes,
  bySource: UsageBySource,
});
export type UsageTotals = z.infer<typeof UsageTotals>;

export const AdminUsageResponse = z.object({
  generatedAt: z.number().int(),
  overall: UsageTotals,
  /** The last 30 UTC days, oldest first, zero-filled. */
  daily: z.array(z.object({ day: z.string(), bytes })),
  /** Every account, most bytes in the last 30 days first. */
  users: z.array(
    UsageTotals.extend({
      userId: z.string(),
      username: z.string(),
      adminLabel: z.string().nullable(),
    }),
  ),
});
export type AdminUsageResponse = z.infer<typeof AdminUsageResponse>;

export const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type ErrorBody = z.infer<typeof ErrorBody>;
export type LibrariesResponse = z.infer<typeof LibrariesResponse>;
export type Chapter = z.infer<typeof Chapter>;
export type ItemFile = z.infer<typeof ItemFile>;
