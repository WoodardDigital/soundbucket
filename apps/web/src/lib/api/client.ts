/**
 * Typed fetch wrapper for the SoundBucket HTTP API. Same-origin, cookie sessions. The server checks
 * `Origin` for CSRF; when SB_PUBLIC_URL is unset it wants `X-SoundBucket-Client: web` instead, so the
 * header is always sent (harmless when not needed).
 */
import {
  type AdminLidarrStatus,
  AdminLidarrStatus as AdminLidarrStatusSchema,
  type AdminOAuthConnectionsResponse,
  AdminOAuthConnectionsResponse as AdminOAuthConnectionsResponseSchema,
  type AdminSharesQuery,
  type AdminSharesResponse,
  AdminSharesResponse as AdminSharesResponseSchema,
  type AdminUploadsResponse,
  AdminUploadsResponse as AdminUploadsResponseSchema,
  type AdminUsageResponse,
  type AlbumDetail,
  AlbumDetail as AlbumDetailSchema,
  type AlbumsQuery,
  type AlbumsResponse,
  AlbumsResponse as AlbumsResponseSchema,
  type ArtistDetail,
  ArtistDetail as ArtistDetailSchema,
  type ArtistsQuery,
  type ArtistsResponse,
  ArtistsResponse as ArtistsResponseSchema,
  type CreateDriveConnectionRequest,
  type CreateLibraryRequest,
  type CreateLibraryResponse,
  CreateLibraryResponse as CreateLibraryResponseSchema,
  type CreateRequestResponse,
  CreateRequestResponse as CreateRequestResponseSchema,
  type CreateUploadRequest,
  type DiscoverResponse,
  DiscoverResponse as DiscoverResponseSchema,
  type DriveAuthorizeResponse,
  DriveAuthorizeResponse as DriveAuthorizeResponseSchema,
  type DriveConnectionResponse,
  DriveConnectionResponse as DriveConnectionResponseSchema,
  type DriveConnectionsResponse,
  DriveConnectionsResponse as DriveConnectionsResponseSchema,
  type DriveDisconnectResponse,
  DriveDisconnectResponse as DriveDisconnectResponseSchema,
  type DriveFolderCheck,
  DriveFolderCheck as DriveFolderCheckSchema,
  type DriveLibraryStatus,
  DriveLibraryStatus as DriveLibraryStatusSchema,
  type DriveStatus,
  DriveStatus as DriveStatusSchema,
  type EpisodeAudioState,
  EpisodeAudioState as EpisodeAudioStateSchema,
  type EpisodeDetail,
  EpisodeDetail as EpisodeDetailSchema,
  type EpisodeSegmentsResponse,
  EpisodeSegmentsResponse as EpisodeSegmentsResponseSchema,
  type EpisodeStreamResponse,
  EpisodeStreamResponse as EpisodeStreamResponseSchema,
  type EpisodesResponse,
  EpisodesResponse as EpisodesResponseSchema,
  type ErrorBody,
  type GenreDetail,
  GenreDetail as GenreDetailSchema,
  type GenresResponse,
  GenresResponse as GenresResponseSchema,
  type GenreTrackIds,
  GenreTrackIds as GenreTrackIdsSchema,
  type HomeLayout,
  type HomeLayoutResponse,
  HomeLayoutResponse as HomeLayoutResponseSchema,
  type HomeResponse,
  HomeResponse as HomeResponseSchema,
  type ItemDetail,
  ItemDetail as ItemDetailSchema,
  type ItemsQuery,
  type ItemsResponse,
  ItemsResponse as ItemsResponseSchema,
  type LibrariesResponse,
  type LikeIdsResponse,
  LikeIdsResponse as LikeIdsResponseSchema,
  type LikeResponse,
  LikeResponse as LikeResponseSchema,
  type LikesBulkResponse,
  LikesBulkResponse as LikesBulkResponseSchema,
  type LikesQuery,
  type LikesResponse,
  LikesResponse as LikesResponseSchema,
  type MeResponse,
  MeResponse as MeResponseSchema,
  type MfaRequiredResponse,
  type MusicHomeResponse,
  MusicHomeResponse as MusicHomeResponseSchema,
  type MusicRequestMode,
  type MusicRequestStatus,
  type MusicRequestView,
  type MusicSearchResponse,
  MusicSearchResponse as MusicSearchResponseSchema,
  type OAuthConnectionsResponse,
  OAuthConnectionsResponse as OAuthConnectionsResponseSchema,
  type OAuthConsentBody,
  type OAuthConsentResponse,
  OAuthConsentResponse as OAuthConsentResponseSchema,
  type OAuthRequestView,
  OAuthRequestView as OAuthRequestViewSchema,
  type Pin,
  type PlaylistAddResponse,
  PlaylistAddResponse as PlaylistAddResponseSchema,
  type PlaylistCreateResponse,
  PlaylistCreateResponse as PlaylistCreateResponseSchema,
  type PlaylistDetail,
  PlaylistDetail as PlaylistDetailSchema,
  type PlaylistSummary,
  PlaylistSummary as PlaylistSummarySchema,
  type PlaylistsResponse,
  PlaylistsResponse as PlaylistsResponseSchema,
  type PlayPut,
  type PlayResponse,
  type PodcastCreate,
  type PodcastDetail,
  PodcastDetail as PodcastDetailSchema,
  type PodcastPatch,
  type PodcastSearchResponse,
  PodcastSearchResponse as PodcastSearchResponseSchema,
  type PodcastsResponse,
  PodcastsResponse as PodcastsResponseSchema,
  type PreservedClearResponse,
  ProgressListResponse,
  type ProgressRow,
  type RadioRequest,
  type RadioResponse,
  RadioResponse as RadioResponseSchema,
  type ReportedSegmentsResponse,
  ReportedSegmentsResponse as ReportedSegmentsResponseSchema,
  type RequestListResponse,
  RequestListResponse as RequestListResponseSchema,
  type RequestSearchResponse,
  RequestSearchResponse as RequestSearchResponseSchema,
  type RequestsConfig,
  RequestsConfig as RequestsConfigSchema,
  type ScanRun,
  type SegmentFlagPut,
  type SegmentFlagResponse,
  SegmentFlagResponse as SegmentFlagResponseSchema,
  type SermonDetail,
  SermonDetail as SermonDetailSchema,
  type SermonProgress,
  SermonProgress as SermonProgressSchema,
  type SermonsQuery,
  type SermonsResponse,
  SermonsResponse as SermonsResponseSchema,
  type SessionResponse,
  SessionResponse as SessionResponseSchema,
  type SetupStatus,
  SetupStatus as SetupStatusSchema,
  SHARE_KINDS,
  type ShareCacheClearResponse,
  ShareCacheClearResponse as ShareCacheClearResponseSchema,
  type ShareCacheSummary,
  ShareCacheSummary as ShareCacheSummarySchema,
  type ShareCreate,
  type ShareOut,
  ShareOut as ShareOutSchema,
  type SharesResponse,
  SharesResponse as SharesResponseSchema,
  type SkipPrefsPut,
  type SkipPrefsResponse,
  SkipPrefsResponse as SkipPrefsResponseSchema,
  type SmartPreviewResponse,
  SmartPreviewResponse as SmartPreviewResponseSchema,
  type SmartRules,
  type StorageSummary,
  StorageSummary as StorageSummarySchema,
  type StreamResponse,
  StreamResponse as StreamResponseSchema,
  type SyncRequest,
  type SyncResponse,
  SyncResponse as SyncResponseSchema,
  type TrackStreamsResponse,
  TrackStreamsResponse as TrackStreamsResponseSchema,
  type TracksQuery,
  type TracksResponse,
  TracksResponse as TracksResponseSchema,
  type UnlikeResponse,
  UnlikeResponse as UnlikeResponseSchema,
  type UploadedDeleteResponse,
  UploadedDeleteResponse as UploadedDeleteResponseSchema,
  type UploadedListResponse,
  UploadedListResponse as UploadedListResponseSchema,
  type UploadListResponse,
  UploadListResponse as UploadListResponseSchema,
  type UploadSession,
  UploadSessionResponse as UploadSessionResponseSchema,
  type UserLibrary,
  type UserPreferences,
} from "@soundbucket/api";

export type { ErrorBody };

export type ApiErrorKind = "network" | "http";

/** A failed API call. `kind: "network"` means no HTTP response at all (offline, DNS, reset). */
export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec: number | null;
  /** Set on `already_subscribed`: the id of the show that is already there. */
  podcastId?: string;
  /** The server's `error.details` (for example the caller's numbers on `quota_exceeded`). */
  details?: unknown;
  /** Set on `invalid_range` (snippet sharing): the cap for the kind and the shortest clip, in ms. */
  maxMs?: number;
  /** `playlist_too_long`: the most songs a shared playlist may have. */
  maxTracks?: number;
  minMs?: number;
  /** Set on `already_in_library`: the album that is already there. */
  itemId?: string;
  /** Set on `youtube_not_ready`: `downloading`, `not_downloaded` or `failed`. */
  state?: string;
  /** Set on `youtube_not_ready` when `state` is `failed`: why. */
  reason?: string | null;

  constructor(opts: {
    kind: ApiErrorKind;
    status?: number;
    code?: string;
    message?: string;
    retryAfterSec?: number | null;
  }) {
    super(opts.message ?? opts.code ?? "request failed");
    this.name = "ApiError";
    this.kind = opts.kind;
    this.status = opts.status ?? 0;
    this.code = opts.code ?? (opts.kind === "network" ? "network_error" : "unknown");
    this.retryAfterSec = opts.retryAfterSec ?? null;
  }

  get isNetwork(): boolean {
    return this.kind === "network";
  }
  get isUnauthorized(): boolean {
    return this.status === 401 && this.code === "unauthorized";
  }
}

/** Retry-After in whole seconds, or null when absent or unparsable. */
export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return null;
}

export type ApiHooks = {
  /** Called on every 401 `unauthorized` from a non-public call, once per call. */
  onUnauthorized?: () => void;
  /** Called with true on a network failure and false on any HTTP response. */
  onNetworkState?: (failed: boolean) => void;
};

const hooks: ApiHooks = {};
export function setApiHooks(next: ApiHooks): void {
  hooks.onUnauthorized = next.onUnauthorized;
  hooks.onNetworkState = next.onNetworkState;
}

/** A call made outside `request` (the chunk XHR) got a 401: run the same sign-in hook. */
export function signalUnauthorized(): void {
  hooks.onUnauthorized?.();
}

type Opts = {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  /** Public calls (login, setup, invites) never trigger onUnauthorized. */
  public?: boolean;
  schema?: { safeParse(data: unknown): { success: boolean; data?: unknown } };
  fetchImpl?: typeof fetch;
  /** Extra request headers (for example `If-None-Match`). */
  headers?: Record<string, string>;
  /** A 304 resolves to `null` instead of failing. */
  allowNotModified?: boolean;
  /** Sees the successful response (to read a header such as `ETag`). */
  onResponse?: (res: Response) => void;
};

function buildUrl(path: string, query?: Opts["query"]): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export async function request<T>(path: string, opts: Opts = {}): Promise<T> {
  const doFetch = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    "X-SoundBucket-Client": "web",
    Accept: "application/json",
    ...opts.headers,
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await doFetch(buildUrl(path, opts.query), {
      method: opts.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
      credentials: "same-origin",
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    hooks.onNetworkState?.(true);
    throw new ApiError({ kind: "network", message: "Can't reach the server" });
  }
  hooks.onNetworkState?.(false);
  if (res.status === 304 && opts.allowNotModified) return null as T;

  if (!res.ok) {
    let code = "unknown";
    let message = res.statusText || "request failed";
    let podcastId: string | undefined;
    let details: unknown;
    let itemId: string | undefined;
    let state: string | undefined;
    let reason: string | null | undefined;
    let maxMs: number | undefined;
    let minMs: number | undefined;
    let maxTracks: number | undefined;
    try {
      const data = (await res.json()) as Partial<ErrorBody> & { podcastId?: string };
      if (data?.error) {
        code = data.error.code ?? code;
        message = data.error.message ?? message;
        details = (data.error as { details?: unknown }).details;
        const inItem = (data.error as { itemId?: unknown }).itemId;
        if (typeof inItem === "string") itemId = inItem;
        const inState = (data.error as { state?: unknown }).state;
        if (typeof inState === "string") state = inState;
        const inReason = (data.error as { reason?: unknown }).reason;
        if (typeof inReason === "string" || inReason === null) reason = inReason;
        const inMax = (data.error as { maxMs?: unknown }).maxMs;
        if (typeof inMax === "number") maxMs = inMax;
        const inMin = (data.error as { minMs?: unknown }).minMs;
        if (typeof inMin === "number") minMs = inMin;
        const inTracks = (data.error as { maxTracks?: unknown }).maxTracks;
        if (typeof inTracks === "number") maxTracks = inTracks;
        // `already_subscribed` carries the existing show's id (top level or inside `error`)
        const inner = (data.error as { podcastId?: unknown }).podcastId;
        const id = typeof inner === "string" ? inner : data.podcastId;
        if (typeof id === "string") podcastId = id;
      }
    } catch {
      // non-JSON error body (a proxy page, a 502): keep the defaults
    }
    const err = new ApiError({
      kind: "http",
      status: res.status,
      code,
      message,
      retryAfterSec: parseRetryAfter(res.headers.get("Retry-After")),
    });
    if (podcastId) err.podcastId = podcastId;
    if (details !== undefined) err.details = details;
    if (itemId) err.itemId = itemId;
    if (state) err.state = state;
    if (reason !== undefined) err.reason = reason;
    if (maxMs !== undefined) err.maxMs = maxMs;
    if (minMs !== undefined) err.minMs = minMs;
    if (maxTracks !== undefined) err.maxTracks = maxTracks;
    if (res.status === 401 && !opts.public && code === "unauthorized") hooks.onUnauthorized?.();
    throw err;
  }

  opts.onResponse?.(res);
  if (res.status === 204) return undefined as T;
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new ApiError({
      kind: "http",
      status: res.status,
      code: "bad_response",
      message: "Bad response",
    });
  }
  if (opts.schema) {
    const parsed = opts.schema.safeParse(data);
    if (!parsed.success) {
      throw new ApiError({
        kind: "http",
        status: res.status,
        code: "bad_response",
        message: "Unexpected response from the server",
      });
    }
    return parsed.data as T;
  }
  return data as T;
}

const enc = encodeURIComponent;

/**
 * A list of shares that survives a link kind this app does not know yet (a newer server): the schema
 * is checked with each unknown kind swapped for a known one, then the real kind is put back. The row
 * then draws generically instead of the whole list failing as "Unexpected response".
 */
function tolerateUnknownKinds(schema: NonNullable<Opts["schema"]>): NonNullable<Opts["schema"]> {
  const known = new Set<string>(SHARE_KINDS);
  return {
    safeParse(data) {
      const list = (data as { shares?: unknown } | null)?.shares;
      if (!Array.isArray(list)) return schema.safeParse(data);
      const kinds = list.map((s) => (s as { kind?: unknown } | null)?.kind);
      const swapped = list.map((s, i) =>
        typeof kinds[i] === "string" && !known.has(kinds[i] as string)
          ? { ...(s as object), kind: "track" }
          : s,
      );
      const res = schema.safeParse({ ...(data as object), shares: swapped });
      if (!res.success) return res;
      const out = res.data as { shares: { kind: string }[] };
      out.shares.forEach((s, i) => {
        if (typeof kinds[i] === "string") s.kind = kinds[i] as string;
      });
      return res;
    },
  };
}

/** The status schema plus the `browse` flag (a server that has the folder browser sends it). */
const DriveStatusWithBrowseSchema = DriveStatusSchema.extend({
  browse: DriveStatusSchema.shape.readOnly.optional(),
});

/** `GET /api/drive/status` with the optional `browse` flag. */
export type DriveStatusView = DriveStatus & { browse?: boolean };

/** One row of the folder browser. */
export type DriveFolderEntry = { id: string; name: string; kind: "folder" | "shared_drive" };
/** `GET /api/drive/connections/:id/folders` */
export type DriveFolderList = {
  parent: { id: string; name: string } | null;
  entries: DriveFolderEntry[];
  nextPageToken: string | null;
  sharedDrivesAvailable: boolean;
};

async function requestAction(
  id: string,
  action: "approve" | "reject" | "cancel" | "retry",
  body: unknown = {},
): Promise<MusicRequestView> {
  const r = await request<{ request: MusicRequestView }>(`/api/requests/${enc(id)}/${action}`, {
    method: "POST",
    body,
  });
  return r.request;
}

export type LoginResult = { session: SessionResponse } | { mfa: MfaRequiredResponse };

export const api = {
  setupStatus: () =>
    request<SetupStatus>("/api/setup/status", { public: true, schema: SetupStatusSchema }),
  me: () => request<MeResponse>("/api/me", { public: true, schema: MeResponseSchema }),

  async login(username: string, password: string): Promise<LoginResult> {
    const data = await request<SessionResponse | MfaRequiredResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password, client: "web" },
      public: true,
    });
    if ("mfaRequired" in data) return { mfa: data };
    return { session: SessionResponseSchema.parse(data) };
  },
  loginMfa: (challenge: string, input: { code?: string; recoveryCode?: string }) =>
    request<SessionResponse>("/api/auth/login/mfa", {
      method: "POST",
      body: { challenge, ...input },
      public: true,
      schema: SessionResponseSchema,
    }),
  logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),

  setup: (body: { token: string; username: string; password: string; displayName?: string }) =>
    request<SessionResponse>("/api/setup", {
      method: "POST",
      body: { ...body, client: "web" },
      public: true,
      schema: SessionResponseSchema,
    }),
  createLibrary: (body: {
    name: string;
    kind: "book" | "sermon" | "music" | "podcast";
    prefix: string;
  }) =>
    request<{ library: { id: string }; warnings: string[] }>("/api/admin/libraries", {
      method: "POST",
      body,
    }),

  invite: (code: string) =>
    request<{ valid: boolean; expiresAt: number | null }>(`/api/invites/${enc(code)}`, {
      public: true,
    }),
  acceptInvite: (
    code: string,
    body: { username: string; password: string; displayName?: string },
  ) =>
    request<SessionResponse>(`/api/invites/${enc(code)}/accept`, {
      method: "POST",
      body: { ...body, client: "web" },
      public: true,
      schema: SessionResponseSchema,
    }),

  /** Set a new password from an admin reset link or the new-user link. Does not sign in. */
  resetPassword: (token: string, newPassword: string) =>
    request<{ ok: true }>(`/api/password-resets/${enc(token)}`, {
      method: "POST",
      body: { newPassword },
      public: true,
    }),

  // Phase 9: connecting AI assistants (OAuth consent and connections)
  oauthRequest: (id: string) =>
    request<OAuthRequestView>(`/api/oauth/requests/${enc(id)}`, { schema: OAuthRequestViewSchema }),
  oauthConsent: (body: OAuthConsentBody) =>
    request<OAuthConsentResponse>("/api/oauth/consent", {
      method: "POST",
      body,
      schema: OAuthConsentResponseSchema,
    }),
  myConnections: () =>
    request<OAuthConnectionsResponse>("/api/me/connections", {
      schema: OAuthConnectionsResponseSchema,
    }),
  disconnectConnection: (id: string) =>
    request<{ ok: true }>(`/api/me/connections/${enc(id)}`, { method: "DELETE" }),
  adminConnections: () =>
    request<AdminOAuthConnectionsResponse>("/api/admin/connections", {
      schema: AdminOAuthConnectionsResponseSchema,
    }),
  adminRevokeConnection: (id: string) =>
    request<{ ok: true }>(`/api/admin/connections/${enc(id)}`, { method: "DELETE" }),

  updatePreferences: (patch: UserPreferences) =>
    request<{ preferences: UserPreferences }>("/api/me/preferences", {
      method: "PATCH",
      body: patch,
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true }>("/api/me/password", {
      method: "POST",
      body: { currentPassword, newPassword },
    }),
  totpBegin: (password: string) =>
    request<{ secret: string; otpauthUri: string }>("/api/me/totp/begin", {
      method: "POST",
      body: { password },
    }),
  totpConfirm: (code: string) =>
    request<{ recoveryCodes: string[] }>("/api/me/totp/confirm", {
      method: "POST",
      body: { code },
    }),
  totpDisable: (password: string, code: string) =>
    request<{ ok: true }>("/api/me/totp/disable", { method: "POST", body: { password, code } }),
  recoveryCodes: (password: string) =>
    request<{ recoveryCodes: string[] }>("/api/me/recovery-codes", {
      method: "POST",
      body: { password },
    }),
  sessions: () => request<{ sessions: SessionInfo[] }>("/api/me/sessions"),
  revokeSession: (id: string) =>
    request<{ ok: true }>(`/api/me/sessions/${enc(id)}`, { method: "DELETE" }),

  libraries: () => request<LibrariesResponse>("/api/libraries"),
  storageSummary: () =>
    request<StorageSummary>("/api/storage/summary", { schema: StorageSummarySchema }),

  // ---- admin ----
  adminUsers: () => request<{ users: AdminUser[] }>("/api/admin/users"),
  adminUsage: () => request<AdminUsageResponse>("/api/admin/usage"),
  adminUpdateUser: (
    id: string,
    body: {
      disabled?: boolean;
      displayName?: string | null;
      /** Private admin-only name; null or "" clears it. */
      adminLabel?: string | null;
      maxLibraries?: number;
      maxStorageBytes?: number;
      canUseDrive?: boolean;
      maxDriveLibraries?: number | null;
      /** Phase 7: album requests mode and the per-day override (`null` = server default). */
      musicRequests?: MusicRequestMode;
      musicRequestsPerDay?: number | null;
    },
  ) => request<{ user: AdminUser }>(`/api/admin/users/${enc(id)}`, { method: "PATCH", body }),
  adminResetPassword: (id: string) =>
    request<{ url?: string; code?: string; expiresAt: number }>(
      `/api/admin/users/${enc(id)}/password-reset`,
      { method: "POST" },
    ),
  adminRevokeSessions: (id: string) =>
    request<{ revoked: number }>(`/api/admin/users/${enc(id)}/sessions`, { method: "DELETE" }),
  adminInvites: () => request<{ invites: AdminInvite[] }>("/api/admin/invites"),
  adminCreateInvite: (body: {
    expiresInHours: number;
    grants: { libraryId: string; role: GrantRole; canDownload: boolean; canUpload?: boolean }[];
    maxLibraries?: number;
    maxStorageBytes?: number;
    canUseDrive?: boolean;
    maxDriveLibraries?: number | null;
    musicRequests?: MusicRequestMode;
    musicRequestsPerDay?: number | null;
  }) =>
    request<{ id: string; url?: string; code?: string; expiresAt: number }>("/api/admin/invites", {
      method: "POST",
      body,
    }),
  adminRevokeInvite: (id: string) =>
    request<{ ok: true }>(`/api/admin/invites/${enc(id)}`, { method: "DELETE" }),
  adminLibraries: () => request<{ libraries: AdminLibrary[] }>("/api/admin/libraries"),
  adminUpdateLibrary: (id: string, body: { name?: string }) =>
    request<{ library: AdminLibrary; warnings: string[] }>(`/api/admin/libraries/${enc(id)}`, {
      method: "PATCH",
      body,
    }),
  adminDeleteLibrary: (id: string) =>
    request<{ ok: true; warnings?: string[] }>(`/api/admin/libraries/${enc(id)}`, {
      method: "DELETE",
    }),
  // What a delete would do, remove-only delete for owners, purge ("delete files too") and its progress.
  libraryRemoval: (id: string) => request<LibraryRemoval>(`/api/libraries/${enc(id)}/removal`),
  deleteLibrary: (id: string) =>
    request<{ ok: true; warnings?: string[] }>(`/api/libraries/${enc(id)}`, { method: "DELETE" }),
  purgeLibrary: (id: string) =>
    request<{ purge: LibraryPurgeProgress }>(`/api/libraries/${enc(id)}/purge`, {
      method: "POST",
    }),
  libraryPurgeJob: (jobId: string) =>
    request<{ purge: LibraryPurgeProgress }>(`/api/library-purges/${enc(jobId)}`),
  adminGrants: (libraryId: string) =>
    request<{ grants: AdminGrant[] }>(`/api/admin/libraries/${enc(libraryId)}/grants`),
  adminSetGrant: (
    libraryId: string,
    userId: string,
    role: GrantRole,
    canDownload: boolean,
    canUpload = false,
  ) =>
    request<{ grant: AdminGrant }>(`/api/admin/libraries/${enc(libraryId)}/grants/${enc(userId)}`, {
      method: "PUT",
      body: { role, canDownload, canUpload },
    }),
  adminRemoveGrant: (libraryId: string, userId: string) =>
    request<{ ok: true }>(`/api/admin/libraries/${enc(libraryId)}/grants/${enc(userId)}`, {
      method: "DELETE",
    }),
  /** Incremental by default; `full` re-reads every file. */
  scanLibrary: (id: string, full = false) =>
    request<{ run: { id: string; status: string }; alreadyRunning: boolean }>(
      `/api/libraries/${enc(id)}/scan`,
      { method: "POST", body: full ? { full: true } : {} },
    ),
  adminUploads: () =>
    request<AdminUploadsResponse>("/api/admin/uploads", { schema: AdminUploadsResponseSchema }),
  adminAbortUpload: (id: string) =>
    request<void>(`/api/admin/uploads/${enc(id)}`, { method: "DELETE" }),

  // ---- uploads (phase 5) ----
  createUpload: async (body: CreateUploadRequest): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>("/api/uploads", {
        method: "POST",
        body,
        schema: UploadSessionResponseSchema,
      })
    ).upload,
  upload: async (id: string): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>(`/api/uploads/${enc(id)}`, {
        schema: UploadSessionResponseSchema,
      })
    ).upload,
  uploads: (status: "open" | "completing" | "finished" | "all" = "open", limit = 20) =>
    request<UploadListResponse>("/api/uploads", {
      query: { status, limit },
      schema: UploadListResponseSchema,
    }),
  completeUpload: async (id: string): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>(`/api/uploads/${enc(id)}/complete`, {
        method: "POST",
        body: {},
        schema: UploadSessionResponseSchema,
      })
    ).upload,
  abortUpload: (id: string) => request<void>(`/api/uploads/${enc(id)}`, { method: "DELETE" }),
  cancelUploadFile: (id: string, fileId: string) =>
    request<void>(`/api/uploads/${enc(id)}/files/${enc(fileId)}`, { method: "DELETE" }),
  uploaded: (limit = 50, offset = 0) =>
    request<UploadedListResponse>("/api/uploaded", {
      query: { limit, offset },
      schema: UploadedListResponseSchema,
    }),
  deleteUploadedGroup: (groupId: string) =>
    request<UploadedDeleteResponse>(`/api/uploaded/groups/${enc(groupId)}`, {
      method: "DELETE",
      schema: UploadedDeleteResponseSchema,
    }),
  /** Owner edit of a library the caller owns: its name. The type is fixed at creation. */
  updateUserLibrary: (id: string, body: { name?: string }) =>
    request<{ library: UserLibrary }>(`/api/libraries/${enc(id)}`, { method: "PATCH", body }),
  createUserLibrary: (body: CreateLibraryRequest) =>
    request<CreateLibraryResponse>("/api/libraries", {
      method: "POST",
      body,
      schema: CreateLibraryResponseSchema,
    }),

  // ---- snippet sharing ----
  /** Works with sharing off (`limits.enabled: false`, no shares): the Share entry points hide on it. */
  shares: () =>
    request<SharesResponse>("/api/shares", { schema: tolerateUnknownKinds(SharesResponseSchema) }),
  createShare: (body: ShareCreate) =>
    request<ShareOut>("/api/shares", { method: "POST", body, schema: ShareOutSchema }),
  share: (id: string) => request<ShareOut>(`/api/shares/${enc(id)}`, { schema: ShareOutSchema }),
  revokeShare: (id: string) => request<undefined>(`/api/shares/${enc(id)}`, { method: "DELETE" }),
  adminShares: (q: Partial<AdminSharesQuery> = {}) =>
    request<AdminSharesResponse>("/api/admin/shares", {
      query: q as Record<string, string | number | undefined>,
      schema: tolerateUnknownKinds(AdminSharesResponseSchema),
    }),
  adminShareCache: () =>
    request<ShareCacheSummary>("/api/admin/shares/cache", { schema: ShareCacheSummarySchema }),
  /** One link's cached audio, or every link's when `shareId` is left out. Links are not changed. */
  clearShareCache: (shareId?: string) =>
    request<ShareCacheClearResponse>("/api/admin/shares/cache/clear", {
      method: "POST",
      body: shareId === undefined ? {} : { shareId },
      schema: ShareCacheClearResponseSchema,
    }),

  // ---- album requests (phase 7) ----
  requestsConfig: () =>
    request<RequestsConfig>("/api/requests/config", { schema: RequestsConfigSchema }),
  requestSearch: (q: string, signal?: AbortSignal) =>
    request<RequestSearchResponse>("/api/requests/search", {
      query: { q },
      signal,
      schema: RequestSearchResponseSchema,
    }),
  createRequest: (mbid: string) =>
    request<CreateRequestResponse>("/api/requests", {
      method: "POST",
      body: { mbid },
      schema: CreateRequestResponseSchema,
    }),
  /** `mine` limits an approver to their own and watched requests; members always get just theirs. */
  requests: (
    q: { mine?: boolean; status?: MusicRequestStatus; limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) =>
    request<RequestListResponse>("/api/requests", {
      query: { ...q, mine: q.mine ? 1 : undefined },
      signal,
      schema: RequestListResponseSchema,
    }),
  approveRequest: (id: string) => requestAction(id, "approve"),
  rejectRequest: (id: string, reason?: string) =>
    requestAction(id, "reject", reason ? { reason } : {}),
  cancelRequest: (id: string) => requestAction(id, "cancel"),
  retryRequest: (id: string) => requestAction(id, "retry"),
  /** Remove the request row; nothing changes in Lidarr. */
  deleteRequest: (id: string) =>
    request<undefined>(`/api/requests/${enc(id)}`, { method: "DELETE" }),
  adminLidarr: () =>
    request<AdminLidarrStatus>("/api/admin/lidarr", { schema: AdminLidarrStatusSchema }),

  // ---- google drive (phase 6) ----
  driveStatus: () =>
    request<DriveStatusView>("/api/drive/status", { schema: DriveStatusWithBrowseSchema }),
  driveConnections: async (all = false): Promise<DriveConnectionsResponse["connections"]> =>
    (
      await request<DriveConnectionsResponse>(`/api/drive/connections${all ? "?all=1" : ""}`, {
        schema: DriveConnectionsResponseSchema,
      })
    ).connections,
  driveConnection: async (id: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}`, {
        schema: DriveConnectionResponseSchema,
      })
    ).connection,
  createDriveConnection: async (body: CreateDriveConnectionRequest) =>
    (
      await request<DriveConnectionResponse>("/api/drive/connections", {
        method: "POST",
        body,
        schema: DriveConnectionResponseSchema,
      })
    ).connection,
  /** Step 2 of the OAuth flow: the Google URL the browser must navigate to by a user tap. */
  driveAuthorize: (id: string, replaceAccount = false) =>
    request<DriveAuthorizeResponse>(`/api/drive/connections/${enc(id)}/authorize`, {
      method: "POST",
      body: { replaceAccount },
      schema: DriveAuthorizeResponseSchema,
    }),
  driveTest: async (id: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}/test`, {
        method: "POST",
        body: {},
        schema: DriveConnectionResponseSchema,
      })
    ).connection,
  driveRenameConnection: async (id: string, label: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}`, {
        method: "PATCH",
        body: { label },
        schema: DriveConnectionResponseSchema,
      })
    ).connection,
  driveDisconnect: (id: string) =>
    request<DriveDisconnectResponse>(`/api/drive/connections/${enc(id)}`, {
      method: "DELETE",
      schema: DriveDisconnectResponseSchema,
    }),
  /** Folder browser (one level). `parent` is `root`, `shared` or a folder id. */
  driveListFolders: (connectionId: string, parent: string, pageToken?: string) =>
    request<DriveFolderList>(
      `/api/drive/connections/${enc(connectionId)}/folders?parent=${enc(parent)}${
        pageToken ? `&pageToken=${enc(pageToken)}` : ""
      }`,
    ),
  driveCheckFolder: (connectionId: string, folder: string) =>
    request<DriveFolderCheck>("/api/drive/folders/check", {
      method: "POST",
      body: { connectionId, folder },
      schema: DriveFolderCheckSchema,
    }),
  driveLibrary: (libraryId: string) =>
    request<DriveLibraryStatus>(`/api/libraries/${enc(libraryId)}/drive`, {
      schema: DriveLibraryStatusSchema,
    }),
  /** Owner's sharing (6a.12): listeners only; the path takes the grantee's exact username. */
  libraryGrants: (libraryId: string) =>
    request<{ grants: LibraryGrant[]; allowSharedUploads: boolean }>(
      `/api/libraries/${enc(libraryId)}/grants`,
    ),
  shareLibrary: (libraryId: string, username: string, canDownload: boolean) =>
    request<{ grant: LibraryGrant }>(`/api/libraries/${enc(libraryId)}/grants/${enc(username)}`, {
      method: "PUT",
      body: { canDownload, canUpload: false },
    }),
  unshareLibrary: (libraryId: string, userId: string) =>
    request<{ ok: true }>(`/api/libraries/${enc(libraryId)}/grants/${enc(userId)}`, {
      method: "DELETE",
    }),
  /** Drive rescan: incremental by default; `full` re-lists the whole folder. */
  scanDriveLibrary: (libraryId: string, full = false) =>
    request<{ run: { id: string; status: string }; alreadyRunning: boolean }>(
      `/api/libraries/${enc(libraryId)}/scan`,
      { method: "POST", body: full ? { full: true } : {} },
    ),
  /** Recent scan runs of a library (library admin or server admin). */
  libraryScans: (libraryId: string, limit = 1) =>
    request<{ runs: ScanRun[] }>(`/api/libraries/${enc(libraryId)}/scans?limit=${limit}`),
  /** Scan anyway: a full scan that skips the missing-files safety guard. */
  forceScanLibrary: (libraryId: string) =>
    request<{ run: { id: string; status: string }; alreadyRunning: boolean }>(
      `/api/libraries/${enc(libraryId)}/scan`,
      { method: "POST", body: { full: true, force: true } },
    ),
  /** Owner deletes a Drive library: rows and caches only, never Drive files. */
  deleteDriveLibrary: (libraryId: string) =>
    request<{ ok: true }>(`/api/libraries/${enc(libraryId)}`, { method: "DELETE" }),

  home: () => request<HomeResponse>("/api/home", { schema: HomeResponseSchema }),
  homeLayout: () =>
    request<HomeLayoutResponse>("/api/home/layout", { schema: HomeLayoutResponseSchema }),
  putHomeLayout: (layout: HomeLayout) =>
    request<HomeLayoutResponse>("/api/home/layout", {
      method: "PUT",
      body: { layout },
      schema: HomeLayoutResponseSchema,
    }),
  resetHomeLayout: () => request<void>("/api/home/layout", { method: "DELETE" }),
  pinToHome: (pin: Pin, rowId?: string) =>
    request<HomeLayoutResponse>("/api/home/pins", {
      method: "POST",
      body: rowId ? { pin, rowId } : { pin },
      schema: HomeLayoutResponseSchema,
    }),
  unpinFromHome: (pin: Pin, rowId?: string) =>
    request<HomeLayoutResponse>("/api/home/pins", {
      method: "DELETE",
      body: rowId ? { pin, rowId } : { pin },
      schema: HomeLayoutResponseSchema,
    }),
  items: (q: Partial<ItemsQuery> = {}, signal?: AbortSignal) =>
    request<ItemsResponse>("/api/items", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: ItemsResponseSchema,
    }),
  item: (id: string) => request<ItemDetail>(`/api/items/${enc(id)}`, { schema: ItemDetailSchema }),
  sermons: (q: Partial<SermonsQuery> = {}, signal?: AbortSignal) =>
    request<SermonsResponse>("/api/sermons", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: SermonsResponseSchema,
    }),
  sermon: (id: string) =>
    request<SermonDetail>(`/api/sermons/${enc(id)}`, { schema: SermonDetailSchema }),
  setSermonPlayed: (id: string, played: boolean) =>
    request<SermonProgress>(`/api/sermons/${enc(id)}/played`, {
      method: "POST",
      body: { played },
      schema: SermonProgressSchema,
    }),
  stream: (id: string) =>
    request<StreamResponse>(`/api/items/${enc(id)}/stream`, { schema: StreamResponseSchema }),
  progressSince: async (updatedSince?: number) => {
    const r = await request<{ progress: ProgressRow[] }>("/api/progress", {
      query: { updatedSince },
      schema: ProgressListResponse,
    });
    return r.progress;
  },
  sync: (body: SyncRequest) =>
    request<SyncResponse>("/api/sync", { method: "POST", body, schema: SyncResponseSchema }),

  // ---- music ----
  albums: (q: Partial<AlbumsQuery> = {}, signal?: AbortSignal) =>
    request<AlbumsResponse>("/api/albums", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: AlbumsResponseSchema,
    }),
  album: (id: string) =>
    request<AlbumDetail>(`/api/albums/${enc(id)}`, { schema: AlbumDetailSchema }),
  artists: (q: Partial<ArtistsQuery> = {}, signal?: AbortSignal) =>
    request<ArtistsResponse>("/api/artists", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: ArtistsResponseSchema,
    }),
  artist: (id: string) =>
    request<ArtistDetail>(`/api/artists/${enc(id)}`, { schema: ArtistDetailSchema }),
  genres: (q: { library?: string } = {}, signal?: AbortSignal) =>
    request<GenresResponse>("/api/music/genres", {
      query: q,
      signal,
      schema: GenresResponseSchema,
    }),
  /** The genre, its albums and one page of its songs (`limit` up to 200). */
  genre: (id: string, q: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    request<GenreDetail>(`/api/music/genres/${enc(id)}`, {
      query: q,
      signal,
      schema: GenreDetailSchema,
    }),
  /** Up to 500 track ids of a genre in play order, for "add all to a playlist". */
  genreTrackIds: (id: string) =>
    request<GenreTrackIds>(`/api/music/genres/${enc(id)}/track-ids`, {
      schema: GenreTrackIdsSchema,
    }),
  tracks: (q: Partial<TracksQuery> = {}, signal?: AbortSignal) =>
    request<TracksResponse>("/api/tracks", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: TracksResponseSchema,
    }),
  musicSearch: (q: string, limit = 6, signal?: AbortSignal) =>
    request<MusicSearchResponse>("/api/music/search", {
      query: { q, limit },
      signal,
      schema: MusicSearchResponseSchema,
    }),
  /** Presigned URLs for up to 10 tracks in one round trip. Never stored or shown. */
  trackStreams: (trackIds: string[]) =>
    request<TrackStreamsResponse>("/api/tracks/streams", {
      method: "POST",
      body: { trackIds },
      schema: TrackStreamsResponseSchema,
    }),
  // ---- podcasts ----
  podcasts: (
    q: { library?: string; followed?: boolean; q?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ) =>
    request<PodcastsResponse>("/api/podcasts", {
      query: { ...q, followed: q.followed ? 1 : undefined },
      signal,
      schema: PodcastsResponseSchema,
    }),
  podcast: (id: string) =>
    request<PodcastDetail>(`/api/podcasts/${enc(id)}`, { schema: PodcastDetailSchema }),
  podcastEpisodes: (
    id: string,
    q: {
      sort?: "newest" | "oldest";
      filter?: "all" | "unplayed";
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ) =>
    request<EpisodesResponse>(`/api/podcasts/${enc(id)}/episodes`, {
      query: q,
      signal,
      schema: EpisodesResponseSchema,
    }),
  episodes: (
    q: {
      followed?: boolean;
      unplayed?: boolean;
      sort?: "newest";
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ) =>
    request<EpisodesResponse>("/api/episodes", {
      query: { ...q, followed: q.followed ? 1 : undefined, unplayed: q.unplayed ? 1 : undefined },
      signal,
      schema: EpisodesResponseSchema,
    }),
  episode: (id: string) =>
    request<EpisodeDetail>(`/api/episodes/${enc(id)}`, { schema: EpisodeDetailSchema }),
  podcastSearch: (q: string, limit = 6, signal?: AbortSignal) =>
    request<PodcastSearchResponse>("/api/podcasts/search", {
      query: { q, limit },
      signal,
      schema: PodcastSearchResponseSchema,
    }),
  discoverPodcasts: (q: string, limit = 15, signal?: AbortSignal) =>
    request<DiscoverResponse>("/api/podcasts/discover", {
      query: { q, limit },
      signal,
      schema: DiscoverResponseSchema,
    }),
  createPodcast: (body: PodcastCreate) =>
    request<PodcastDetail>("/api/podcasts", { method: "POST", body, schema: PodcastDetailSchema }),
  patchPodcast: (id: string, body: PodcastPatch) =>
    request<PodcastDetail>(`/api/podcasts/${enc(id)}`, {
      method: "PATCH",
      body,
      schema: PodcastDetailSchema,
    }),
  deletePodcast: (id: string, deletePreserved = false) =>
    request<void>(`/api/podcasts/${enc(id)}`, {
      method: "DELETE",
      query: { deletePreserved: deletePreserved ? 1 : 0 },
    }),
  refreshPodcast: (id: string) =>
    request<{ queued: true }>(`/api/podcasts/${enc(id)}/refresh`, { method: "POST", body: {} }),
  followPodcast: (id: string) =>
    request<void>(`/api/podcasts/${enc(id)}/follow`, { method: "PUT" }),
  unfollowPodcast: (id: string) =>
    request<void>(`/api/podcasts/${enc(id)}/follow`, { method: "DELETE" }),
  // ---- skip segments (YOUTUBE-ADSKIP-SPEC 6 and 8) ----
  /** `null` when `etag` still matches (304). `onEtag` gets the new tag. */
  episodeSegments: (
    id: string,
    opts: { etag?: string | null; onEtag?: (tag: string | null) => void } = {},
  ) =>
    request<EpisodeSegmentsResponse | null>(`/api/episodes/${enc(id)}/segments`, {
      headers: opts.etag ? { "If-None-Match": opts.etag } : undefined,
      allowNotModified: true,
      onResponse: (res) => opts.onEtag?.(res.headers.get("ETag")),
      schema: EpisodeSegmentsResponseSchema,
    }),
  skipPrefs: () =>
    request<SkipPrefsResponse>("/api/skip-prefs", { schema: SkipPrefsResponseSchema }),
  putSkipDefault: (body: SkipPrefsPut) =>
    request<unknown>("/api/skip-prefs/default", { method: "PUT", body }),
  putShowSkip: (itemId: string, body: SkipPrefsPut) =>
    request<unknown>(`/api/skip-prefs/shows/${enc(itemId)}`, { method: "PUT", body }),
  deleteShowSkip: (itemId: string) =>
    request<void>(`/api/skip-prefs/shows/${enc(itemId)}`, { method: "DELETE" }),
  flagSegment: (id: string, body: SegmentFlagPut) =>
    request<SegmentFlagResponse>(`/api/segments/${enc(id)}/flag`, {
      method: "POST",
      body,
      schema: SegmentFlagResponseSchema,
    }),
  unflagSegment: (id: string) =>
    request<unknown>(`/api/segments/${enc(id)}/flag`, { method: "DELETE" }),
  adminReportedSegments: () =>
    request<ReportedSegmentsResponse>("/api/admin/segments/reported", {
      schema: ReportedSegmentsResponseSchema,
    }),
  adminRestoreSegment: (id: string) =>
    request<unknown>(`/api/admin/segments/${enc(id)}/restore`, { method: "POST", body: {} }),
  adminDeleteSegment: (id: string) =>
    request<unknown>(`/api/admin/segments/${enc(id)}`, { method: "DELETE" }),
  adminRefreshSegments: (episodeId: string) =>
    request<unknown>(`/api/admin/episodes/${enc(episodeId)}/segments/refresh`, {
      method: "POST",
      body: {},
    }),
  hideHomeEpisodes: (episodeIds: string[]) =>
    request<void>("/api/home/hidden-episodes", { method: "POST", body: { episodeIds } }),
  unhideHomeEpisode: (episodeId: string) =>
    request<void>(`/api/home/hidden-episodes/${enc(episodeId)}`, { method: "DELETE" }),
  clearPreserved: (id: string, includePinned = false) =>
    request<PreservedClearResponse>(`/api/podcasts/${enc(id)}/preserved/clear`, {
      method: "POST",
      body: { includePinned },
    }),
  pinEpisode: (id: string, pinned: boolean) =>
    request<EpisodeDetail>(`/api/episodes/${enc(id)}/pin`, {
      method: "PUT",
      body: { pinned },
      schema: EpisodeDetailSchema,
    }),
  episodeStream: (id: string) =>
    request<EpisodeStreamResponse>(`/api/episodes/${enc(id)}/stream`, {
      schema: EpisodeStreamResponseSchema,
    }),
  /** Ask the server to extract audio from a video episode (offline copy): 200 ready, 202 preparing. */
  prepareEpisodeAudio: (id: string) =>
    request<EpisodeAudioState>(`/api/episodes/${enc(id)}/audio`, {
      method: "POST",
      body: {},
      schema: EpisodeAudioStateSchema,
    }),
  episodeAudio: (id: string) =>
    request<EpisodeAudioState>(`/api/episodes/${enc(id)}/audio`, {
      schema: EpisodeAudioStateSchema,
    }),
  recordPlay: (body: PlayPut) => request<PlayResponse>("/api/plays", { method: "POST", body }),

  // ---- playlists ----
  /** `system` adds the Liked Songs entry (`kind: "liked"`) first in the list. */
  playlists: (trackId?: string, opts: { system?: boolean } = {}) =>
    request<PlaylistsResponse>("/api/playlists", {
      query: { trackId, system: opts.system ? 1 : undefined },
      schema: PlaylistsResponseSchema,
    }),
  playlist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}`, { schema: PlaylistDetailSchema }),
  createPlaylist: (body: {
    name: string;
    trackIds?: string[];
    albumId?: string;
    albumIds?: string[];
  }) =>
    request<PlaylistCreateResponse>("/api/playlists", {
      method: "POST",
      body,
      schema: PlaylistCreateResponseSchema,
    }),
  renamePlaylist: (id: string, name: string) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: { name },
      schema: PlaylistSummarySchema,
    }),
  deletePlaylist: (id: string) => request<void>(`/api/playlists/${enc(id)}`, { method: "DELETE" }),
  addToPlaylist: (
    id: string,
    body: { trackIds?: string[]; albumId?: string; albumIds?: string[] },
  ) =>
    request<PlaylistAddResponse>(`/api/playlists/${enc(id)}/tracks`, {
      method: "POST",
      body,
      schema: PlaylistAddResponseSchema,
    }),
  removeFromPlaylist: (id: string, trackId: string) =>
    request<void>(`/api/playlists/${enc(id)}/tracks/${enc(trackId)}`, { method: "DELETE" }),
  /** Reorder: the full id list, tracks plus `unavailableIds`. `409 order_mismatch` means refetch. */
  reorderPlaylist: (id: string, trackIds: string[]) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/order`, {
      method: "PUT",
      body: { trackIds },
      schema: PlaylistDetailSchema,
    }),

  // ---- smart playlists (phase 8) ----
  createSmartPlaylist: (name: string, rules: SmartRules) =>
    request<PlaylistCreateResponse>("/api/playlists", {
      method: "POST",
      body: { name, rules },
      schema: PlaylistCreateResponseSchema,
    }),
  /** Rename and/or change the rules of a smart playlist (send at least one). */
  updatePlaylist: (
    id: string,
    patch: { name?: string; rules?: SmartRules; coverAlbumId?: string | null },
  ) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: patch,
      schema: PlaylistSummarySchema,
    }),
  /** Set a playlist's cover to an album's art, or clear it with `null`. */
  setPlaylistCover: (id: string, coverAlbumId: string | null) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: { coverAlbumId },
      schema: PlaylistSummarySchema,
    }),
  /** The count and first tracks the rules would match, without saving anything. */
  previewSmartPlaylist: (rules: SmartRules, signal?: AbortSignal) =>
    request<SmartPreviewResponse>("/api/playlists/preview", {
      method: "POST",
      body: { rules },
      signal,
      schema: SmartPreviewResponseSchema,
    }),
  /** Copy a smart playlist into a new manual one (201). */
  freezePlaylist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/freeze`, {
      method: "POST",
      body: {},
      schema: PlaylistDetailSchema,
    }),
  reshufflePlaylist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/reshuffle`, {
      method: "POST",
      body: {},
      schema: PlaylistDetailSchema,
    }),

  // ---- likes, home rows, radio (phase 8) ----
  likeTrack: (id: string) =>
    request<LikeResponse>(`/api/tracks/${enc(id)}/like`, {
      method: "PUT",
      schema: LikeResponseSchema,
    }),
  unlikeTrack: (id: string) =>
    request<UnlikeResponse>(`/api/tracks/${enc(id)}/like`, {
      method: "DELETE",
      schema: UnlikeResponseSchema,
    }),
  /** Like or unlike up to 500 tracks at once. */
  bulkLike: (trackIds: string[], liked: boolean) =>
    request<LikesBulkResponse>("/api/likes", {
      method: "POST",
      body: { trackIds, liked },
      schema: LikesBulkResponseSchema,
    }),
  listLikes: (q: Partial<LikesQuery> = {}, signal?: AbortSignal) =>
    request<LikesResponse>("/api/likes", {
      query: q as Record<string, string | number | undefined>,
      signal,
      schema: LikesResponseSchema,
    }),
  likeIds: (signal?: AbortSignal) =>
    request<LikeIdsResponse>("/api/likes/ids", { signal, schema: LikeIdsResponseSchema }),
  musicHome: (signal?: AbortSignal) =>
    request<MusicHomeResponse>("/api/music/home", { signal, schema: MusicHomeResponseSchema }),
  radio: (body: RadioRequest, signal?: AbortSignal) =>
    request<RadioResponse>("/api/music/radio", {
      method: "POST",
      body,
      signal,
      schema: RadioResponseSchema,
    }),
};

export type GrantRole = "listener" | "library_admin";
export type AdminUser = {
  id: string;
  username: string;
  displayName: string | null;
  /** Private name only admins see (admin endpoints only). Optional for older payloads. */
  adminLabel?: string | null;
  isAdmin: boolean;
  disabled: boolean;
  totpEnabled: boolean;
  createdAt: number;
  /** Phase 5 allowances. Optional so older payloads still work; read with `?? 0`. */
  maxLibraries?: number;
  maxStorageBytes?: number;
  usedBytes?: number;
  ownedLibraries?: number;
  /** Phase 6: may connect Google Drive (admins always may). Optional for older payloads. */
  canUseDrive?: boolean;
  /** Phase 6: Drive library cap; `null` means the server default applies. */
  maxDriveLibraries?: number | null;
  driveLibraries?: number;
  /** Phase 7: album requests mode and per-day override. Optional for older payloads. */
  musicRequests?: MusicRequestMode;
  musicRequestsPerDay?: number | null;
};
export type AdminInvite = {
  id: string;
  status: "ok" | "expired" | "revoked" | "used_up";
  expiresAt: number;
  grants: { libraryId: string; role: GrantRole; canDownload: boolean; canUpload?: boolean }[];
  makeAdmin: boolean;
  maxLibraries?: number;
  maxStorageBytes?: number;
  canUseDrive?: boolean;
  maxDriveLibraries?: number | null;
};
export type AdminLibrary = {
  id: string;
  name: string;
  kind: "book" | "sermon" | "music" | "podcast";
  prefix: string;
  owner?: { id: string; username: string } | null;
  /** Set while a purge runs, or after one failed and can be retried. */
  purge?: LibraryPurgeState | null;
};
export type PurgeCount = { objects: number; bytes: number };
export type LibraryPurgeState = {
  state: "running" | "purge_failed";
  jobId: string;
  total: PurgeCount;
  deleted: PurgeCount;
  remaining: PurgeCount;
  failedObjects: number;
  error: string | null;
};
export type LibraryPurgeProgress = {
  jobId: string;
  libraryId: string;
  libraryName: string;
  state: "running" | "done" | "purge_failed";
  total: PurgeCount;
  deleted: PurgeCount;
  remaining: PurgeCount;
  failedObjects: number;
  error: string | null;
};
/** Why "Delete files too" is not offered. */
export type PurgeBlock = "read_only" | "not_writable" | "overlap";
export type LibraryRemoval = {
  library: { id: string; name: string; kind: string; owned: boolean };
  purge: {
    available: boolean;
    reason: PurgeBlock | null;
    objects: number;
    bytes: number;
    skipped: number;
    uploadsActive: number;
  };
  state: LibraryPurgeState | null;
  warnings: string[];
};
export type LibraryGrant = {
  userId: string;
  username: string;
  role: GrantRole;
  canDownload: boolean;
  canUpload: boolean;
  createdAt: number;
};
export type AdminGrant = {
  libraryId: string;
  userId: string;
  role: GrantRole;
  canDownload: boolean;
  canUpload?: boolean;
};

export type SessionInfo = {
  id: string;
  kind: "web" | "device";
  deviceName: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: number;
  lastSeenAt: number;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
  current: boolean;
};

export function coverUrl(
  id: string,
  hash: string | null,
  size: "thumb" | "full" = "thumb",
): string | null {
  if (!hash) return null;
  return `/api/items/${enc(id)}/cover?size=${size}&v=${enc(hash)}`;
}
