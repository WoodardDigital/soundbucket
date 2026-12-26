/**
 * Typed fetch wrapper for the SoundBucket HTTP API. Same-origin, cookie sessions. The server checks
 * `Origin` for CSRF; when SB_PUBLIC_URL is unset it wants `X-SoundBucket-Client: web` instead, so the
 * header is always sent (harmless when not needed).
 */
import type {
  AdminLidarrStatus,
  AdminOAuthConnectionsResponse,
  AdminSharesQuery,
  AdminSharesResponse,
  AdminUploadsResponse,
  AdminUsageResponse,
  AlbumDetail,
  AlbumsQuery,
  AlbumsResponse,
  ArtistDetail,
  ArtistsQuery,
  ArtistsResponse,
  CreateDriveConnectionRequest,
  CreateLibraryRequest,
  CreateLibraryResponse,
  CreateRequestResponse,
  CreateUploadRequest,
  DiscoverResponse,
  DriveAuthorizeResponse,
  DriveConnectionResponse,
  DriveConnectionsResponse,
  DriveDisconnectResponse,
  DriveFolderCheck,
  DriveLibraryStatus,
  DriveStatus,
  EpisodeAudioState,
  EpisodeDetail,
  EpisodeSegmentsResponse,
  EpisodeStreamResponse,
  EpisodesResponse,
  ErrorBody,
  GenreDetail,
  GenresResponse,
  GenreTrackIds,
  HomeLayout,
  HomeLayoutResponse,
  HomeResponse,
  ItemDetail,
  ItemsQuery,
  ItemsResponse,
  LibrariesResponse,
  LikeIdsResponse,
  LikeResponse,
  LikesBulkResponse,
  LikesQuery,
  LikesResponse,
  MeResponse,
  MfaRequiredResponse,
  MusicHomeResponse,
  MusicRequestMode,
  MusicRequestStatus,
  MusicRequestView,
  MusicSearchResponse,
  OAuthConnectionsResponse,
  OAuthConsentBody,
  OAuthConsentResponse,
  OAuthRequestView,
  Pin,
  PlaylistAddResponse,
  PlaylistCreateResponse,
  PlaylistDetail,
  PlaylistSummary,
  PlaylistsResponse,
  PlayPut,
  PlayResponse,
  PodcastCreate,
  PodcastDetail,
  PodcastPatch,
  PodcastSearchResponse,
  PodcastsResponse,
  PreservedClearResponse,
  ProgressRow,
  RadioRequest,
  RadioResponse,
  ReportedSegmentsResponse,
  RequestListResponse,
  RequestSearchResponse,
  RequestsConfig,
  ScanRun,
  SegmentFlagPut,
  SegmentFlagResponse,
  SermonDetail,
  SermonProgress,
  SermonsQuery,
  SermonsResponse,
  SessionResponse,
  SetupStatus,
  ShareCacheClearResponse,
  ShareCacheSummary,
  ShareCreate,
  ShareOut,
  SharesResponse,
  SkipPrefsPut,
  SkipPrefsResponse,
  SmartPreviewResponse,
  SmartRules,
  StepUpFields,
  StorageSummary,
  StreamResponse,
  SyncRequest,
  SyncResponse,
  TrackStreamsResponse,
  TracksQuery,
  TracksResponse,
  UnlikeResponse,
  UploadedDeleteResponse,
  UploadedListResponse,
  UploadListResponse,
  UploadSession,
  UserLibrary,
  UserPreferences,
} from "@soundbucket/api";

import { readPreferences } from "./shared";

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
  /** Set on 403 `step_up_required` / `step_up_failed`: what to ask for (`password`, `totp`, `passkey`). */
  factors?: string[];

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
  /**
   * Top-level keys the response must have: `name` must be present, `name[]` must be an array. A
   * response that is not an object or misses one fails as `bad_response`. This is the cheap stand-in
   * for schema validation (the app ships the types only): it catches a mismatched server before a
   * page dereferences a missing list.
   */
  expect?: readonly string[];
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

/** True when `data` is an object with every key `expect` names (see `Opts.expect`). */
export function fitsShape(data: unknown, expect: readonly string[]): boolean {
  if (typeof data !== "object" || data === null) return false;
  const rec = data as Record<string, unknown>;
  for (const key of expect) {
    if (key.endsWith("[]")) {
      if (!Array.isArray(rec[key.slice(0, -2)])) return false;
    } else if (rec[key] === undefined || rec[key] === null) {
      return false;
    }
  }
  return true;
}

function badResponse(status: number): ApiError {
  return new ApiError({
    kind: "http",
    status,
    code: "bad_response",
    message: "Unexpected response from the server",
  });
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
    let factors: string[] | undefined;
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
        const inFactors = (data.error as { factors?: unknown }).factors;
        if (Array.isArray(inFactors)) factors = inFactors.filter((f) => typeof f === "string");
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
    if (factors) err.factors = factors;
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
  if (opts.expect && !fitsShape(data, opts.expect)) throw badResponse(res.status);
  return data as T;
}

const enc = encodeURIComponent;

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
  setupStatus: () => request<SetupStatus>("/api/setup/status", { public: true, expect: [] }),
  async me(): Promise<MeResponse> {
    const me = await request<MeResponse>("/api/me", { public: true, expect: ["libraries[]"] });
    return me.preferences === undefined
      ? me
      : { ...me, preferences: readPreferences(me.preferences) };
  },

  async login(username: string, password: string): Promise<LoginResult> {
    const data = await request<SessionResponse | MfaRequiredResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password, client: "web" },
      public: true,
    });
    if ("mfaRequired" in data) return { mfa: data };
    if (!fitsShape(data, ["user"])) throw badResponse(200);
    return { session: data };
  },
  loginMfa: (challenge: string, input: { code?: string; recoveryCode?: string }) =>
    request<SessionResponse>("/api/auth/login/mfa", {
      method: "POST",
      body: { challenge, ...input },
      public: true,
      expect: ["user"],
    }),
  logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),

  setup: (body: { token: string; username: string; password: string; displayName?: string }) =>
    request<SessionResponse>("/api/setup", {
      method: "POST",
      body: { ...body, client: "web" },
      public: true,
      expect: ["user"],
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
      expect: ["user"],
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
    request<OAuthRequestView>(`/api/oauth/requests/${enc(id)}`, {
      expect: ["scopes[]", "requiredScopes[]"],
    }),
  oauthConsent: (body: OAuthConsentBody) =>
    request<OAuthConsentResponse>("/api/oauth/consent", {
      method: "POST",
      body,
      expect: [],
    }),
  myConnections: () =>
    request<OAuthConnectionsResponse>("/api/me/connections", {
      expect: ["connections[]"],
    }),
  disconnectConnection: (id: string) =>
    request<{ ok: true }>(`/api/me/connections/${enc(id)}`, { method: "DELETE" }),
  adminConnections: () =>
    request<AdminOAuthConnectionsResponse>("/api/admin/connections", {
      expect: ["connections[]"],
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
  /** `code` is a current authenticator code; the server needs it when two-factor is on. */
  recoveryCodes: (password: string, code?: string) =>
    request<{ recoveryCodes: string[] }>("/api/me/recovery-codes", {
      method: "POST",
      body: code ? { password, code } : { password },
      expect: ["recoveryCodes[]"],
    }),
  sessions: () => request<{ sessions: SessionInfo[] }>("/api/me/sessions"),
  revokeSession: (id: string) =>
    request<{ ok: true }>(`/api/me/sessions/${enc(id)}`, { method: "DELETE" }),

  libraries: () => request<LibrariesResponse>("/api/libraries"),
  storageSummary: () =>
    request<StorageSummary>("/api/storage/summary", { expect: ["libraries[]"] }),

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
      /** Promoting to admin needs a step-up (see `withStepUp`). */
      isAdmin?: boolean;
    } & StepUpFields,
  ) =>
    request<{ user: AdminUser }>(`/api/admin/users/${enc(id)}`, {
      method: "PATCH",
      body,
      expect: ["user"],
    }),
  /** Needs a step-up: call through `withStepUp` and pass `proofFields(proof)`. */
  adminResetPassword: (id: string, step?: StepUpFields) =>
    request<{ url?: string; code?: string; expiresAt: number }>(
      `/api/admin/users/${enc(id)}/password-reset`,
      {
        method: "POST",
        body: step && Object.keys(step).length > 0 ? step : undefined,
        expect: ["expiresAt"],
      },
    ),
  /** Turns off a member's two-factor sign-in. Needs a step-up. */
  adminResetTotp: (id: string, step?: StepUpFields) =>
    request<{ ok: true }>(`/api/admin/users/${enc(id)}/totp-reset`, {
      method: "POST",
      body: step && Object.keys(step).length > 0 ? step : undefined,
    }),
  /** Creates a member (needs a step-up when `isAdmin` is true). */
  adminCreateUser: (
    body: {
      username: string;
      password: string;
      displayName?: string;
      isAdmin?: boolean;
    } & StepUpFields,
  ) => request<{ user: AdminUser }>("/api/admin/users", { method: "POST", body, expect: ["user"] }),
  adminRevokeSessions: (id: string) =>
    request<{ revoked: number }>(`/api/admin/users/${enc(id)}/sessions`, { method: "DELETE" }),
  adminInvites: () => request<{ invites: AdminInvite[] }>("/api/admin/invites"),
  adminCreateInvite: (
    body: {
      expiresInHours: number;
      grants: { libraryId: string; role: GrantRole; canDownload: boolean; canUpload?: boolean }[];
      maxLibraries?: number;
      maxStorageBytes?: number;
      canUseDrive?: boolean;
      maxDriveLibraries?: number | null;
      musicRequests?: MusicRequestMode;
      musicRequestsPerDay?: number | null;
      /** The invitee becomes an admin: needs a step-up. */
      makeAdmin?: boolean;
    } & StepUpFields,
  ) =>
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
    request<AdminUploadsResponse>("/api/admin/uploads", { expect: ["uploads[]"] }),
  adminAbortUpload: (id: string) =>
    request<void>(`/api/admin/uploads/${enc(id)}`, { method: "DELETE" }),

  // ---- uploads (phase 5) ----
  createUpload: async (body: CreateUploadRequest): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>("/api/uploads", {
        method: "POST",
        body,
        expect: ["upload"],
      })
    ).upload,
  upload: async (id: string): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>(`/api/uploads/${enc(id)}`, {
        expect: ["upload"],
      })
    ).upload,
  uploads: (status: "open" | "completing" | "finished" | "all" = "open", limit = 20) =>
    request<UploadListResponse>("/api/uploads", {
      query: { status, limit },
      expect: ["uploads[]"],
    }),
  completeUpload: async (id: string): Promise<UploadSession> =>
    (
      await request<{ upload: UploadSession }>(`/api/uploads/${enc(id)}/complete`, {
        method: "POST",
        body: {},
        expect: ["upload"],
      })
    ).upload,
  abortUpload: (id: string) => request<void>(`/api/uploads/${enc(id)}`, { method: "DELETE" }),
  cancelUploadFile: (id: string, fileId: string) =>
    request<void>(`/api/uploads/${enc(id)}/files/${enc(fileId)}`, { method: "DELETE" }),
  uploaded: (limit = 50, offset = 0) =>
    request<UploadedListResponse>("/api/uploaded", {
      query: { limit, offset },
      expect: ["groups[]"],
    }),
  deleteUploadedGroup: (groupId: string) =>
    request<UploadedDeleteResponse>(`/api/uploaded/groups/${enc(groupId)}`, {
      method: "DELETE",
      expect: ["failed[]"],
    }),
  /** Owner edit of a library the caller owns: its name. The type is fixed at creation. */
  updateUserLibrary: (id: string, body: { name?: string }) =>
    request<{ library: UserLibrary }>(`/api/libraries/${enc(id)}`, { method: "PATCH", body }),
  createUserLibrary: (body: CreateLibraryRequest) =>
    request<CreateLibraryResponse>("/api/libraries", {
      method: "POST",
      body,
      expect: ["library"],
    }),

  // ---- snippet sharing ----
  /** Works with sharing off (`limits.enabled: false`, no shares): the Share entry points hide on it. */
  shares: () => request<SharesResponse>("/api/shares", { expect: ["limits", "shares[]"] }),
  createShare: (body: ShareCreate) =>
    request<ShareOut>("/api/shares", { method: "POST", body, expect: [] }),
  share: (id: string) => request<ShareOut>(`/api/shares/${enc(id)}`, { expect: [] }),
  revokeShare: (id: string) => request<undefined>(`/api/shares/${enc(id)}`, { method: "DELETE" }),
  adminShares: (q: Partial<AdminSharesQuery> = {}) =>
    request<AdminSharesResponse>("/api/admin/shares", {
      query: q as Record<string, string | number | undefined>,
      expect: ["shares[]"],
    }),
  adminShareCache: () =>
    request<ShareCacheSummary>("/api/admin/shares/cache", { expect: ["links[]"] }),
  /** One link's cached audio, or every link's when `shareId` is left out. Links are not changed. */
  clearShareCache: (shareId?: string) =>
    request<ShareCacheClearResponse>("/api/admin/shares/cache/clear", {
      method: "POST",
      body: shareId === undefined ? {} : { shareId },
      expect: [],
    }),

  // ---- album requests (phase 7) ----
  requestsConfig: () => request<RequestsConfig>("/api/requests/config", { expect: [] }),
  requestSearch: (q: string, signal?: AbortSignal) =>
    request<RequestSearchResponse>("/api/requests/search", {
      query: { q },
      signal,
      expect: ["results[]"],
    }),
  createRequest: (mbid: string) =>
    request<CreateRequestResponse>("/api/requests", {
      method: "POST",
      body: { mbid },
      expect: ["request"],
    }),
  /** `mine` limits an approver to their own and watched requests; members always get just theirs. */
  requests: (
    q: { mine?: boolean; status?: MusicRequestStatus; limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) =>
    request<RequestListResponse>("/api/requests", {
      query: { ...q, mine: q.mine ? 1 : undefined },
      signal,
      expect: ["requests[]"],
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
    request<AdminLidarrStatus>("/api/admin/lidarr", {
      expect: ["qualityProfile", "metadataProfile"],
    }),

  // ---- google drive (phase 6) ----
  driveStatus: () => request<DriveStatusView>("/api/drive/status", { expect: ["modes[]"] }),
  driveConnections: async (all = false): Promise<DriveConnectionsResponse["connections"]> =>
    (
      await request<DriveConnectionsResponse>(`/api/drive/connections${all ? "?all=1" : ""}`, {
        expect: ["connections[]"],
      })
    ).connections,
  driveConnection: async (id: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}`, {
        expect: ["connection"],
      })
    ).connection,
  createDriveConnection: async (body: CreateDriveConnectionRequest) =>
    (
      await request<DriveConnectionResponse>("/api/drive/connections", {
        method: "POST",
        body,
        expect: ["connection"],
      })
    ).connection,
  /** Step 2 of the OAuth flow: the Google URL the browser must navigate to by a user tap. */
  driveAuthorize: (id: string, replaceAccount = false) =>
    request<DriveAuthorizeResponse>(`/api/drive/connections/${enc(id)}/authorize`, {
      method: "POST",
      body: { replaceAccount },
      expect: [],
    }),
  driveTest: async (id: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}/test`, {
        method: "POST",
        body: {},
        expect: ["connection"],
      })
    ).connection,
  driveRenameConnection: async (id: string, label: string) =>
    (
      await request<DriveConnectionResponse>(`/api/drive/connections/${enc(id)}`, {
        method: "PATCH",
        body: { label },
        expect: ["connection"],
      })
    ).connection,
  driveDisconnect: (id: string) =>
    request<DriveDisconnectResponse>(`/api/drive/connections/${enc(id)}`, {
      method: "DELETE",
      expect: ["affectedLibraries[]", "affectedGrantees[]"],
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
      expect: [],
    }),
  driveLibrary: (libraryId: string) =>
    request<DriveLibraryStatus>(`/api/libraries/${enc(libraryId)}/drive`, {
      expect: [],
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

  async home(): Promise<HomeResponse> {
    const r = await request<HomeResponse>("/api/home", {
      expect: ["continueListening[]", "recentlyAdded[]"],
    });
    // what the schema's defaults used to fill in
    return { ...r, shortcuts: r.shortcuts ?? [], newEpisodes: r.newEpisodes ?? [] };
  },
  homeLayout: () => request<HomeLayoutResponse>("/api/home/layout", { expect: ["layout"] }),
  putHomeLayout: (layout: HomeLayout) =>
    request<HomeLayoutResponse>("/api/home/layout", {
      method: "PUT",
      body: { layout },
      expect: ["layout"],
    }),
  resetHomeLayout: () => request<void>("/api/home/layout", { method: "DELETE" }),
  pinToHome: (pin: Pin, rowId?: string) =>
    request<HomeLayoutResponse>("/api/home/pins", {
      method: "POST",
      body: rowId ? { pin, rowId } : { pin },
      expect: ["layout"],
    }),
  unpinFromHome: (pin: Pin, rowId?: string) =>
    request<HomeLayoutResponse>("/api/home/pins", {
      method: "DELETE",
      body: rowId ? { pin, rowId } : { pin },
      expect: ["layout"],
    }),
  items: (q: Partial<ItemsQuery> = {}, signal?: AbortSignal) =>
    request<ItemsResponse>("/api/items", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["items[]"],
    }),
  item: (id: string) =>
    request<ItemDetail>(`/api/items/${enc(id)}`, {
      expect: ["authors[]", "narrators[]", "series[]", "files[]", "chapters[]", "bookmarks[]"],
    }),
  sermons: (q: Partial<SermonsQuery> = {}, signal?: AbortSignal) =>
    request<SermonsResponse>("/api/sermons", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["items[]", "facets"],
    }),
  sermon: (id: string) => request<SermonDetail>(`/api/sermons/${enc(id)}`, { expect: ["files[]"] }),
  setSermonPlayed: (id: string, played: boolean) =>
    request<SermonProgress>(`/api/sermons/${enc(id)}/played`, {
      method: "POST",
      body: { played },
      expect: [],
    }),
  stream: (id: string) =>
    request<StreamResponse>(`/api/items/${enc(id)}/stream`, { expect: ["files[]"] }),
  progressSince: async (updatedSince?: number) => {
    const r = await request<{ progress: ProgressRow[] }>("/api/progress", {
      query: { updatedSince },
      expect: ["progress[]"],
    });
    return r.progress;
  },
  sync: (body: SyncRequest) =>
    request<SyncResponse>("/api/sync", {
      method: "POST",
      body,
      expect: ["progress[]", "bookmarks[]"],
    }),

  // ---- music ----
  albums: (q: Partial<AlbumsQuery> = {}, signal?: AbortSignal) =>
    request<AlbumsResponse>("/api/albums", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["albums[]"],
    }),
  album: (id: string) =>
    request<AlbumDetail>(`/api/albums/${enc(id)}`, {
      expect: ["albumArtist", "genres[]", "tracks[]"],
    }),
  artists: (q: Partial<ArtistsQuery> = {}, signal?: AbortSignal) =>
    request<ArtistsResponse>("/api/artists", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["artists[]"],
    }),
  artist: (id: string) =>
    request<ArtistDetail>(`/api/artists/${enc(id)}`, {
      expect: ["artist", "albums[]", "appearsOn[]"],
    }),
  genres: (q: { library?: string } = {}, signal?: AbortSignal) =>
    request<GenresResponse>("/api/music/genres", {
      query: q,
      signal,
      expect: ["genres[]"],
    }),
  /** The genre, its albums and one page of its songs (`limit` up to 200). */
  genre: (id: string, q: { limit?: number; offset?: number } = {}, signal?: AbortSignal) =>
    request<GenreDetail>(`/api/music/genres/${enc(id)}`, {
      query: q,
      signal,
      expect: ["genre", "albums[]", "tracks[]"],
    }),
  /** Up to 500 track ids of a genre in play order, for "add all to a playlist". */
  genreTrackIds: (id: string) =>
    request<GenreTrackIds>(`/api/music/genres/${enc(id)}/track-ids`, {
      expect: ["trackIds[]"],
    }),
  tracks: (q: Partial<TracksQuery> = {}, signal?: AbortSignal) =>
    request<TracksResponse>("/api/tracks", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["tracks[]"],
    }),
  musicSearch: (q: string, limit = 6, signal?: AbortSignal) =>
    request<MusicSearchResponse>("/api/music/search", {
      query: { q, limit },
      signal,
      expect: ["albums[]", "artists[]", "tracks[]", "playlists[]"],
    }),
  /** Presigned URLs for up to 10 tracks in one round trip. Never stored or shown. */
  trackStreams: (trackIds: string[]) =>
    request<TrackStreamsResponse>("/api/tracks/streams", {
      method: "POST",
      body: { trackIds },
      expect: ["tracks[]", "unavailable[]"],
    }),
  // ---- podcasts ----
  podcasts: (
    q: { library?: string; followed?: boolean; q?: string; limit?: number; offset?: number } = {},
    signal?: AbortSignal,
  ) =>
    request<PodcastsResponse>("/api/podcasts", {
      query: { ...q, followed: q.followed ? 1 : undefined },
      signal,
      expect: ["podcasts[]", "capabilities"],
    }),
  podcast: (id: string) =>
    request<PodcastDetail>(`/api/podcasts/${enc(id)}`, { expect: ["retention"] }),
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
      expect: ["episodes[]"],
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
      expect: ["episodes[]"],
    }),
  episode: (id: string) => request<EpisodeDetail>(`/api/episodes/${enc(id)}`, { expect: [] }),
  podcastSearch: (q: string, limit = 6, signal?: AbortSignal) =>
    request<PodcastSearchResponse>("/api/podcasts/search", {
      query: { q, limit },
      signal,
      expect: ["podcasts[]", "episodes[]"],
    }),
  discoverPodcasts: (q: string, limit = 15, signal?: AbortSignal) =>
    request<DiscoverResponse>("/api/podcasts/discover", {
      query: { q, limit },
      signal,
      expect: ["results[]"],
    }),
  createPodcast: (body: PodcastCreate) =>
    request<PodcastDetail>("/api/podcasts", { method: "POST", body, expect: ["retention"] }),
  patchPodcast: (id: string, body: PodcastPatch) =>
    request<PodcastDetail>(`/api/podcasts/${enc(id)}`, {
      method: "PATCH",
      body,
      expect: ["retention"],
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
      expect: ["segments[]"],
    }),
  skipPrefs: () => request<SkipPrefsResponse>("/api/skip-prefs", { expect: ["default", "shows"] }),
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
      expect: [],
    }),
  unflagSegment: (id: string) =>
    request<unknown>(`/api/segments/${enc(id)}/flag`, { method: "DELETE" }),
  adminReportedSegments: () =>
    request<ReportedSegmentsResponse>("/api/admin/segments/reported", {
      expect: ["segments[]"],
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
      expect: [],
    }),
  episodeStream: (id: string) =>
    request<EpisodeStreamResponse>(`/api/episodes/${enc(id)}/stream`, {
      expect: [],
    }),
  /** Ask the server to extract audio from a video episode (offline copy): 200 ready, 202 preparing. */
  prepareEpisodeAudio: (id: string) =>
    request<EpisodeAudioState>(`/api/episodes/${enc(id)}/audio`, {
      method: "POST",
      body: {},
      expect: [],
    }),
  episodeAudio: (id: string) =>
    request<EpisodeAudioState>(`/api/episodes/${enc(id)}/audio`, {
      expect: [],
    }),
  recordPlay: (body: PlayPut) => request<PlayResponse>("/api/plays", { method: "POST", body }),

  // ---- playlists ----
  /** `system` adds the Liked Songs entry (`kind: "liked"`) first in the list. */
  playlists: (trackId?: string, opts: { system?: boolean } = {}) =>
    request<PlaylistsResponse>("/api/playlists", {
      query: { trackId, system: opts.system ? 1 : undefined },
      expect: ["playlists[]"],
    }),
  playlist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}`, {
      expect: ["unavailableIds[]", "tracks[]"],
    }),
  createPlaylist: (body: {
    name: string;
    trackIds?: string[];
    albumId?: string;
    albumIds?: string[];
  }) =>
    request<PlaylistCreateResponse>("/api/playlists", {
      method: "POST",
      body,
      expect: ["unavailableIds[]", "tracks[]"],
    }),
  renamePlaylist: (id: string, name: string) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: { name },
      expect: [],
    }),
  deletePlaylist: (id: string) => request<void>(`/api/playlists/${enc(id)}`, { method: "DELETE" }),
  addToPlaylist: (
    id: string,
    body: { trackIds?: string[]; albumId?: string; albumIds?: string[] },
  ) =>
    request<PlaylistAddResponse>(`/api/playlists/${enc(id)}/tracks`, {
      method: "POST",
      body,
      expect: [],
    }),
  removeFromPlaylist: (id: string, trackId: string) =>
    request<void>(`/api/playlists/${enc(id)}/tracks/${enc(trackId)}`, { method: "DELETE" }),
  /** Reorder: the full id list, tracks plus `unavailableIds`. `409 order_mismatch` means refetch. */
  reorderPlaylist: (id: string, trackIds: string[]) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/order`, {
      method: "PUT",
      body: { trackIds },
      expect: ["unavailableIds[]", "tracks[]"],
    }),

  // ---- smart playlists (phase 8) ----
  createSmartPlaylist: (name: string, rules: SmartRules) =>
    request<PlaylistCreateResponse>("/api/playlists", {
      method: "POST",
      body: { name, rules },
      expect: ["unavailableIds[]", "tracks[]"],
    }),
  /** Rename and/or change the rules of a smart playlist (send at least one). */
  updatePlaylist: (
    id: string,
    patch: { name?: string; rules?: SmartRules; coverAlbumId?: string | null },
  ) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: patch,
      expect: [],
    }),
  /** Set a playlist's cover to an album's art, or clear it with `null`. */
  setPlaylistCover: (id: string, coverAlbumId: string | null) =>
    request<PlaylistSummary>(`/api/playlists/${enc(id)}`, {
      method: "PATCH",
      body: { coverAlbumId },
      expect: [],
    }),
  /** The count and first tracks the rules would match, without saving anything. */
  previewSmartPlaylist: (rules: SmartRules, signal?: AbortSignal) =>
    request<SmartPreviewResponse>("/api/playlists/preview", {
      method: "POST",
      body: { rules },
      signal,
      expect: ["tracks[]"],
    }),
  /** Copy a smart playlist into a new manual one (201). */
  freezePlaylist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/freeze`, {
      method: "POST",
      body: {},
      expect: ["unavailableIds[]", "tracks[]"],
    }),
  reshufflePlaylist: (id: string) =>
    request<PlaylistDetail>(`/api/playlists/${enc(id)}/reshuffle`, {
      method: "POST",
      body: {},
      expect: ["unavailableIds[]", "tracks[]"],
    }),

  // ---- likes, home rows, radio (phase 8) ----
  likeTrack: (id: string) =>
    request<LikeResponse>(`/api/tracks/${enc(id)}/like`, {
      method: "PUT",
      expect: [],
    }),
  unlikeTrack: (id: string) =>
    request<UnlikeResponse>(`/api/tracks/${enc(id)}/like`, {
      method: "DELETE",
      expect: [],
    }),
  /** Like or unlike up to 500 tracks at once. */
  bulkLike: (trackIds: string[], liked: boolean) =>
    request<LikesBulkResponse>("/api/likes", {
      method: "POST",
      body: { trackIds, liked },
      expect: [],
    }),
  listLikes: (q: Partial<LikesQuery> = {}, signal?: AbortSignal) =>
    request<LikesResponse>("/api/likes", {
      query: q as Record<string, string | number | undefined>,
      signal,
      expect: ["tracks[]"],
    }),
  likeIds: (signal?: AbortSignal) =>
    request<LikeIdsResponse>("/api/likes/ids", { signal, expect: ["ids[]"] }),
  musicHome: (signal?: AbortSignal) =>
    request<MusicHomeResponse>("/api/music/home", { signal, expect: ["rows[]"] }),
  radio: (body: RadioRequest, signal?: AbortSignal) =>
    request<RadioResponse>("/api/music/radio", {
      method: "POST",
      body,
      signal,
      expect: ["tracks[]"],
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
  /** Passkeys of the user (other hosts' included). Optional for older payloads. */
  passkeyCount?: number;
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

// The worker imports it from ./urls directly; existing callers keep importing it from here.
export { coverUrl } from "./urls";
