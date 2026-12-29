import { sql } from "drizzle-orm";
import {
  blob,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const BACKUP_RUN_KINDS = ["backup", "verify", "restore", "prune"] as const;
export type BackupRunKind = (typeof BACKUP_RUN_KINDS)[number];

export const backupRuns = sqliteTable("backup_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: BACKUP_RUN_KINDS }).notNull(),
  reason: text("reason"),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  name: text("name"),
  sizeBytes: integer("size_bytes"),
  sha256: text("sha256"),
  error: text("error"),
});

export type BackupRun = typeof backupRuns.$inferSelect;
export type NewBackupRun = typeof backupRuns.$inferInsert;

// ---------------------------------------------------------------------------------------------
// Phase 1: users, auth, invites, library sharing. All timestamps are epoch milliseconds.
// ---------------------------------------------------------------------------------------------

export const MUSIC_REQUEST_MODES = ["off", "approval", "auto"] as const;
export type MusicRequestMode = (typeof MUSIC_REQUEST_MODES)[number];

export const SESSION_KINDS = ["web", "device"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];
export const LIBRARY_KINDS = ["book", "music", "podcast", "sermon"] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];
/** Library kinds a scanner (and uploads) can work on; podcasts are fed by RSS instead. */
export const isScannable = (kind: LibraryKind): boolean =>
  kind === "book" || kind === "music" || kind === "sermon";
export const LIBRARY_ROLES = ["listener", "library_admin"] as const;
export type LibraryRole = (typeof LIBRARY_ROLES)[number];

// `username` is declared `COLLATE NOCASE` by hand in the migration (drizzle-kit cannot express it).
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  displayName: text("display_name"),
  passwordHash: text("password_hash").notNull(),
  isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
  disabledAt: integer("disabled_at"),
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabledAt: integer("totp_enabled_at"),
  totpLastStep: integer("totp_last_step"),
  /** Encrypted secret of an enrolment that has not been confirmed yet. */
  totpPendingEnc: text("totp_pending_enc"),
  passwordChangedAt: integer("password_changed_at").notNull(),
  /** Phase 5 allowances (ignored for admins). Start at zero: upgrading grants no upload power. */
  maxLibraries: integer("max_libraries").notNull().default(0),
  maxStorageBytes: integer("max_storage_bytes").notNull().default(0),
  /** Phase 6: may connect Google Drive (admins always may). Off by default: upgrading grants nothing. */
  canUseDrive: integer("can_use_drive", { mode: "boolean" }).notNull().default(false),
  /** Phase 6: cap on owned Drive libraries; null = SB_DRIVE_MAX_LIBRARIES_PER_USER. */
  maxDriveLibraries: integer("max_drive_libraries"),
  /** Phase 7: album requests through Lidarr. `off` by default; admins are always `auto`. */
  musicRequests: text("music_requests", { enum: MUSIC_REQUEST_MODES }).notNull().default("off"),
  /** Phase 7: per-day override of SB_LIDARR_REQUESTS_PER_DAY; null = the server default. */
  musicRequestsPerDay: integer("music_requests_per_day"),
  /** Default views (JSON of the UserPreferences shape); null = nothing chosen, today's behaviour. */
  preferences: text("preferences"),
  /** Private name only server admins see (for cryptic usernames); never in non-admin responses. */
  adminLabel: text("admin_label"),
  /** Phase 8: when Liked Songs last changed (a like or an unlike); null until the first like. */
  likesUpdatedAt: integer("likes_updated_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const recoveryCodes = sqliteTable(
  "recovery_codes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHmac: text("code_hmac").notNull(),
    usedAt: integer("used_at"),
  },
  (t) => [index("recovery_codes_user_id_idx").on(t.userId)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    kind: text("kind", { enum: SESSION_KINDS }).notNull(),
    deviceName: text("device_name"),
    userAgent: text("user_agent"),
    ip: text("ip"),
    mfaPending: integer("mfa_pending", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    idleExpiresAt: integer("idle_expires_at").notNull(),
    absoluteExpiresAt: integer("absolute_expires_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_absolute_expires_at_idx").on(t.absoluteExpiresAt),
  ],
);

export const loginChallenges = sqliteTable(
  "login_challenges",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SESSION_KINDS }).notNull(),
    deviceName: text("device_name"),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("login_challenges_user_id_idx").on(t.userId)],
);

/** `backed_up`-eligible credentials are `multi_device` (synced passkeys). */
export const PASSKEY_DEVICE_TYPES = ["single_device", "multi_device"] as const;
export type PasskeyDeviceType = (typeof PASSKEY_DEVICE_TYPES)[number];

/**
 * WebAuthn credentials (passkeys). Every one was registered and is used with user verification, so
 * no per-row flag is stored for it. `user_handle` is random and shared by all of a user's rows.
 * `rp_id` is the host the passkey was made for: rows of another host never sign anyone in.
 */
export const passkeys = sqliteTable(
  "passkeys",
  {
    /** The only id used in URLs, logs and audit details. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** base64url credential id: one credential, one account, across all users. */
    credentialId: text("credential_id").notNull().unique(),
    /** COSE public key bytes. */
    publicKey: blob("public_key", { mode: "buffer" }).notNull(),
    signCount: integer("sign_count").notNull().default(0),
    /** JSON array of transport hints, or null. */
    transports: text("transports"),
    aaguid: text("aaguid").notNull(),
    deviceType: text("device_type", { enum: PASSKEY_DEVICE_TYPES }).notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    /** base64url of 32 random bytes; never the username or the user id. */
    userHandle: text("user_handle").notNull(),
    rpId: text("rp_id").notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [index("passkeys_user_id_idx").on(t.userId)],
);

export const invites = sqliteTable(
  "invites",
  {
    id: text("id").primaryKey(),
    codeHash: text("code_hash").notNull().unique(),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    maxUses: integer("max_uses").notNull().default(1),
    uses: integer("uses").notNull().default(0),
    makeAdmin: integer("make_admin", { mode: "boolean" }).notNull().default(false),
    grantsJson: text("grants_json").notNull().default("[]"),
    maxLibraries: integer("max_libraries").notNull().default(0),
    maxStorageBytes: integer("max_storage_bytes").notNull().default(0),
    /** Phase 6: copied to the new user on accept (ignored for `makeAdmin`). */
    canUseDrive: integer("can_use_drive", { mode: "boolean" }).notNull().default(false),
    maxDriveLibraries: integer("max_drive_libraries"),
    /** Phase 7: copied to the new user on accept (ignored for `makeAdmin`). */
    musicRequests: text("music_requests", { enum: MUSIC_REQUEST_MODES }).notNull().default("off"),
    musicRequestsPerDay: integer("music_requests_per_day"),
    revokedAt: integer("revoked_at"),
    note: text("note"),
  },
  (t) => [index("invites_created_by_idx").on(t.createdBy)],
);

export const passwordResets = sqliteTable(
  "password_resets",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Null when created from the CLI. */
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (t) => [
    index("password_resets_user_id_idx").on(t.userId),
    index("password_resets_created_by_idx").on(t.createdBy),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 6: Google Drive credentials and libraries. Secret columns hold `v1:` envelopes sealed under
// the drive-credentials key with AAD `drive:<id>:<userId>:<field>`; nothing here is ever returned.
// ---------------------------------------------------------------------------------------------

export const DRIVE_MODE_VALUES = ["byo", "service_account", "server"] as const;
export const DRIVE_SCOPE_LEVELS = ["read", "write", "file"] as const;
export type DriveScopeLevel = (typeof DRIVE_SCOPE_LEVELS)[number];
export const DRIVE_CREDENTIAL_STATUSES = [
  "pending",
  "connected",
  "needs_reconnect",
  "revoked",
  "error",
] as const;
export type DriveCredentialStatus = (typeof DRIVE_CREDENTIAL_STATUSES)[number];
export const BOOK_LAYOUTS = ["folders", "sermons"] as const;
export type BookLayout = (typeof BOOK_LAYOUTS)[number];

export const STORAGE_TYPES = ["s3", "gdrive"] as const;
export type StorageType = (typeof STORAGE_TYPES)[number];

export const driveCredentials = sqliteTable(
  "drive_credentials",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mode: text("mode", { enum: DRIVE_MODE_VALUES }).notNull(),
    label: text("label").notNull(),
    scopeLevel: text("scope_level", { enum: DRIVE_SCOPE_LEVELS }).notNull(),
    clientEnc: text("client_enc"),
    refreshEnc: text("refresh_enc"),
    saEmail: text("sa_email"),
    accountEmail: text("account_email"),
    /** Google `permissionId` of the connected account. Never returned by the API. */
    accountId: text("account_id"),
    status: text("status", { enum: DRIVE_CREDENTIAL_STATUSES }).notNull(),
    statusDetail: text("status_detail"),
    grantedScopes: text("granted_scopes"),
    connectedAt: integer("connected_at"),
    lastOkAt: integer("last_ok_at"),
    lastErrorAt: integer("last_error_at"),
    lastErrorCode: text("last_error_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("drive_credentials_user_id_idx").on(t.userId)],
);

export type DriveCredential = typeof driveCredentials.$inferSelect;

export const driveOauthStates = sqliteTable(
  "drive_oauth_states",
  {
    stateHash: text("state_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: text("credential_id")
      .notNull()
      .references(() => driveCredentials.id, { onDelete: "cascade" }),
    /** Sealed `{verifier, replaceAccount}`. */
    verifierEnc: text("verifier_enc").notNull(),
    /** Where the callback sends the browser: the web page (`web`) or the native app (`app`). */
    client: text("client", { enum: ["web", "app"] })
      .notNull()
      .default("web"),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("drive_oauth_states_expires_at_idx").on(t.expiresAt),
    index("drive_oauth_states_user_id_idx").on(t.userId),
    index("drive_oauth_states_credential_id_idx").on(t.credentialId),
  ],
);

/**
 * A grant from an app-started OAuth flow (`client: "app"`) waiting for the owner to confirm it with
 * `POST /api/drive/connections/:id/confirm`. Until then the credential is untouched, so the grant is
 * unusable. One per credential; expired rows are discarded (and a first connect's grant revoked).
 */
export const driveOauthPending = sqliteTable(
  "drive_oauth_pending",
  {
    /** SHA-256 of the one-time confirm code handed to the app in the redirect. */
    confirmHash: text("confirm_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: text("credential_id")
      .notNull()
      .references(() => driveCredentials.id, { onDelete: "cascade" }),
    /** Sealed `{refreshToken, accountEmail, accountId, grantedScopes, replaceAccount}`. */
    grantEnc: text("grant_enc").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("drive_oauth_pending_expires_at_idx").on(t.expiresAt),
    index("drive_oauth_pending_credential_id_idx").on(t.credentialId),
    index("drive_oauth_pending_user_id_idx").on(t.userId),
  ],
);

export const libraries = sqliteTable(
  "libraries",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull().unique(),
    kind: text("kind", { enum: LIBRARY_KINDS }).notNull(),
    /** Key prefix inside the media bucket; always ends with `/`. */
    prefix: text("prefix").notNull(),
    /** Phase 5: user-created libraries. */
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Null means the media bucket (every library before phase 5). */
    bucket: text("bucket"),
    /** Phase 6: where the bytes live. Everything above storage only sees keys. */
    storageType: text("storage_type", { enum: STORAGE_TYPES }).notNull().default("s3"),
    credentialId: text("credential_id").references(() => driveCredentials.id, {
      onDelete: "set null",
    }),
    /** Phase 6: no secrets. */
    storageConfigJson: text("storage_config_json"),
    /**
     * Book libraries only: `folders` = a folder is a book. `sermons` is a legacy value: sermon
     * libraries are `kind = 'sermon'` now (migration 0032), the column holds `folders` for them.
     */
    bookLayout: text("book_layout", { enum: BOOK_LAYOUTS }).notNull().default("folders"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("libraries_owner_user_id_idx").on(t.ownerUserId),
    index("libraries_credential_id_idx").on(t.credentialId),
    // Invariant `gdrive => owner_user_id and credential_id not null` (at insert) is enforced by the
    // triggers in migration 0008 (drizzle-kit would express a CHECK as a table rebuild, and SQLite's DROP
    // TABLE inside the migrator's transaction would cascade into every child table). The `ON DELETE SET
    // NULL` of `credential_id` is implemented by a trigger in migration 0009 for the same reason.
  ],
);

/** Mirror of a Drive tree: keys are computed from it (PHASE6-SPEC 6a.5). Filled by the scan batch. */
export const driveNodes = sqliteTable(
  "drive_nodes",
  {
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    fileId: text("file_id").notNull(),
    parentId: text("parent_id"),
    name: text("name").notNull(),
    mime: text("mime").notNull(),
    size: integer("size"),
    md5: text("md5"),
    modified: integer("modified"),
    created: integer("created"),
    trashed: integer("trashed", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.libraryId, t.fileId] }),
    index("drive_nodes_library_parent_idx").on(t.libraryId, t.parentId),
  ],
);

export const driveSyncState = sqliteTable("drive_sync_state", {
  libraryId: text("library_id")
    .primaryKey()
    .references(() => libraries.id, { onDelete: "cascade" }),
  startPageToken: text("start_page_token"),
  lastChangesAt: integer("last_changes_at"),
  lastFullAt: integer("last_full_at"),
  lastError: text("last_error"),
  pendingScopeJson: text("pending_scope_json"),
});

/** 6c only; created now so the schema does not change again. */
export const drivePicks = sqliteTable(
  "drive_picks",
  {
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    fileId: text("file_id").notNull(),
    name: text("name").notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.libraryId, t.fileId] })],
);

export const libraryGrants = sqliteTable(
  "library_grants",
  {
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: LIBRARY_ROLES }).notNull(),
    canDownload: integer("can_download", { mode: "boolean" }).notNull().default(true),
    canUpload: integer("can_upload", { mode: "boolean" }).notNull().default(false),
    grantedBy: text("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.libraryId, t.userId] }),
    index("library_grants_user_id_idx").on(t.userId),
    index("library_grants_granted_by_idx").on(t.grantedBy),
  ],
);

// No foreign keys: the audit trail must outlive the rows it refers to.
export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    at: integer("at").notNull(),
    actorUserId: text("actor_user_id"),
    targetUserId: text("target_user_id"),
    action: text("action").notNull(),
    ip: text("ip"),
    detailsJson: text("details_json"),
  },
  (t) => [index("audit_events_at_idx").on(t.at)],
);

export type User = typeof users.$inferSelect;
export type LoginChallenge = typeof loginChallenges.$inferSelect;
export type Passkey = typeof passkeys.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type Invite = typeof invites.$inferSelect;
export type Library = typeof libraries.$inferSelect;
export type LibraryGrant = typeof libraryGrants.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Phase 2: audiobooks. All timestamps are epoch milliseconds. `item_search` (FTS5) is created by
// hand in the migration SQL (drizzle-kit cannot express virtual tables).
// ---------------------------------------------------------------------------------------------

export const ART_SOURCES = ["folder", "embedded", "audnexus", "caa", "feed"] as const;
export const PROBE_STATUSES = ["pending", "ok", "failed"] as const;
export type ProbeStatus = (typeof PROBE_STATUSES)[number];
export const SCAN_TRIGGERS = [
  "schedule",
  "manual",
  "startup",
  "upload",
  "poll",
  "full",
  "lidarr",
] as const;
export type ScanTrigger = (typeof SCAN_TRIGGERS)[number];
export const SCAN_STATUSES = ["running", "ok", "failed", "interrupted"] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];
export const PEOPLE_ROLES = ["author", "narrator"] as const;
export type PersonRole = (typeof PEOPLE_ROLES)[number];
export const PROGRESS_TARGETS = ["book", "episode"] as const;
export const PLAY_TARGETS = ["book", "episode", "track"] as const;
export const ITEM_KINDS = ["book", "album", "podcast", "sermon"] as const;

export const art = sqliteTable("art", {
  id: text("id").primaryKey(),
  hash: text("hash").notNull().unique(),
  source: text("source", { enum: ART_SOURCES }).notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const files = sqliteTable(
  "files",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    etag: text("etag"),
    size: integer("size").notNull(),
    lastModified: integer("last_modified"),
    mime: text("mime"),
    durationMs: integer("duration_ms"),
    codec: text("codec"),
    bitrate: integer("bitrate"),
    sampleRate: integer("sample_rate"),
    channels: integer("channels"),
    probeStatus: text("probe_status", { enum: PROBE_STATUSES }).notNull().default("pending"),
    probeError: text("probe_error"),
    probeAttemptedAt: integer("probe_attempted_at"),
    probedAt: integer("probed_at"),
    firstSeenAt: integer("first_seen_at").notNull(),
    missingSince: integer("missing_since"),
  },
  (t) => [
    unique("files_library_key_uq").on(t.libraryId, t.key),
    index("files_library_missing_idx").on(t.libraryId, t.missingSince),
  ],
);

export const items = sqliteTable(
  "items",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ITEM_KINDS }).notNull(),
    /** Folder prefix (ends `/`) or, for a loose file at the library root, its key. */
    sourceKey: text("source_key").notNull(),
    title: text("title").notNull(),
    sortTitle: text("sort_title").notNull(),
    coverArtId: text("cover_art_id").references(() => art.id, { onDelete: "set null" }),
    durationMs: integer("duration_ms").notNull().default(0),
    fingerprint: text("fingerprint").notNull(),
    addedAt: integer("added_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    missingSince: integer("missing_since"),
  },
  (t) => [
    unique("items_library_source_key_uq").on(t.libraryId, t.sourceKey),
    index("items_library_kind_added_idx").on(t.libraryId, t.kind, t.addedAt),
    index("items_library_missing_title_idx").on(t.libraryId, t.missingSince, t.sortTitle),
    index("items_cover_art_id_idx").on(t.coverArtId),
  ],
);

export const books = sqliteTable("books", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => items.id, { onDelete: "cascade" }),
  subtitle: text("subtitle"),
  description: text("description"),
  publishYear: integer("publish_year"),
  /** Sermons only: `YYYY`, `YYYY-MM` or `YYYY-MM-DD` as read from the file name or tags. */
  preachedOn: text("preached_on"),
  asin: text("asin"),
  isbn: text("isbn"),
  language: text("language"),
  explicit: integer("explicit", { mode: "boolean" }).notNull().default(false),
  metadataSource: text("metadata_source", { enum: ["scan", "audnexus"] })
    .notNull()
    .default("scan"),
});

export const bookFiles = sqliteTable(
  "book_files",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    offsetMs: integer("offset_ms").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.idx] }), unique("book_files_file_id_uq").on(t.fileId)],
);

export const chapters = sqliteTable(
  "chapters",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    title: text("title").notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.idx] })],
);

export const people = sqliteTable("people", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  sortName: text("sort_name").notNull(),
});

export const itemPeople = sqliteTable(
  "item_people",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    role: text("role", { enum: PEOPLE_ROLES }).notNull(),
    idx: integer("idx").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.role, t.idx] }),
    index("item_people_person_id_idx").on(t.personId),
  ],
);

export const series = sqliteTable("series", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
});

export const itemSeries = sqliteTable(
  "item_series",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    seriesId: text("series_id")
      .notNull()
      .references(() => series.id, { onDelete: "cascade" }),
    sequence: text("sequence"),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.seriesId] }),
    index("item_series_series_id_idx").on(t.seriesId),
  ],
);

// No foreign key on target_id: progress survives item removal, re-grouping and ABS import before a scan.
export const progress = sqliteTable(
  "progress",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    targetType: text("target_type", { enum: PROGRESS_TARGETS }).notNull(),
    targetId: text("target_id").notNull(),
    positionMs: integer("position_ms").notNull(),
    durationMs: integer("duration_ms").notNull(),
    isFinished: integer("is_finished", { mode: "boolean" }).notNull().default(false),
    finishedAt: integer("finished_at"),
    clientUpdatedAt: integer("client_updated_at").notNull(),
    serverUpdatedAt: integer("server_updated_at").notNull(),
    deviceId: text("device_id"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.targetType, t.targetId] }),
    index("progress_user_updated_idx").on(t.userId, t.clientUpdatedAt),
  ],
);

// The key is (user_id, id): a client-generated id from another user never collides or leaks.
// No foreign key on book_item_id (same reason as progress).
export const bookmarks = sqliteTable(
  "bookmarks",
  {
    id: text("id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    bookItemId: text("book_item_id").notNull(),
    positionMs: integer("position_ms").notNull(),
    note: text("note").notNull().default(""),
    createdAt: integer("created_at").notNull(),
    /** Client time (last write wins). */
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    /** Server time of the last insert, update or tombstone (pull cursor for `GET /api/bookmarks`). */
    serverUpdatedAt: integer("server_updated_at"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("bookmarks_user_book_idx").on(t.userId, t.bookItemId),
  ],
);

export const playHistory = sqliteTable(
  "play_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    targetType: text("target_type", { enum: PLAY_TARGETS }).notNull(),
    targetId: text("target_id").notNull(),
    startedAt: integer("started_at").notNull(),
    listenedMs: integer("listened_ms").notNull(),
    deviceId: text("device_id"),
    /** Phase 3: `album` or `playlist` for a track play; the context may have been unreachable (null). */
    contextType: text("context_type", { enum: ["album", "playlist", "liked", "radio"] }),
    contextId: text("context_id"),
    /** Client UUID that makes a replayed play idempotent. */
    clientId: text("client_id"),
    /**
     * Snapshot of the media at play time, so the row outlives the track, book, episode or library
     * (no foreign key anywhere). Null where unknown. Written by `progress/play-snapshot.ts`.
     */
    title: text("title"),
    artist: text("artist"),
    album: text("album"),
    albumArtist: text("album_artist"),
    genre: text("genre"),
    durationMs: integer("duration_ms"),
    libraryId: text("library_id"),
  },
  (t) => [
    index("play_history_user_started_idx").on(t.userId, t.startedAt),
    index("play_history_user_target_idx").on(t.userId, t.targetType, t.targetId, t.startedAt),
    index("play_history_target_idx").on(t.targetType, t.targetId),
    uniqueIndex("play_history_user_client_uq")
      .on(t.userId, t.clientId)
      .where(sql`${t.clientId} is not null`),
  ],
);

export const scanRuns = sqliteTable(
  "scan_runs",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: SCAN_TRIGGERS }).notNull(),
    full: integer("full", { mode: "boolean" }).notNull().default(false),
    status: text("status", { enum: SCAN_STATUSES }).notNull(),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    listed: integer("listed"),
    filesNew: integer("files_new"),
    filesChanged: integer("files_changed"),
    filesUnchanged: integer("files_unchanged"),
    filesMissing: integer("files_missing"),
    filesPurged: integer("files_purged"),
    probed: integer("probed"),
    probeFailed: integer("probe_failed"),
    /** Books re-linked to a missing item after a rename or move (step 6a). */
    relinked: integer("relinked").notNull().default(0),
    /** Music files re-keyed after a rename or move (3a.4 step 6b). */
    filesRelinked: integer("files_relinked").notNull().default(0),
    itemsTotal: integer("items_total"),
    error: text("error"),
    warningsJson: text("warnings_json"),
    /** Targeted scans (phase 5): JSON array of library-relative folder prefixes; null = full run. */
    scopeJson: text("scope_json"),
  },
  (t) => [index("scan_runs_library_started_idx").on(t.libraryId, t.startedAt)],
);

export type Item = typeof items.$inferSelect;
export type FileRow = typeof files.$inferSelect;
export type ScanRunRow = typeof scanRuns.$inferSelect;
export type ProgressRow = typeof progress.$inferSelect;
export type BookmarkRow = typeof bookmarks.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Phase 3: music. `music_search` (FTS5) and the NOCASE playlist name index are hand-written in the
// migration SQL.
// ---------------------------------------------------------------------------------------------

export const ALBUM_TYPES = ["album", "compilation", "single", "ep", "other"] as const;
export type AlbumType = (typeof ALBUM_TYPES)[number];
export const MB_STATUSES = ["pending", "matched", "nomatch", "error"] as const;
export type MbStatus = (typeof MB_STATUSES)[number];

export const artists = sqliteTable(
  "artists",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Lower-cased, diacritics folded, whitespace collapsed. */
    normName: text("norm_name").notNull(),
    sortName: text("sort_name").notNull(),
    mbid: text("mbid"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    unique("artists_library_norm_name_uq").on(t.libraryId, t.normName),
    index("artists_library_sort_name_idx").on(t.libraryId, t.sortName),
  ],
);

export const albums = sqliteTable(
  "albums",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => items.id, { onDelete: "cascade" }),
    albumArtistId: text("album_artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "restrict" }),
    year: integer("year"),
    type: text("type", { enum: ALBUM_TYPES }),
    compilation: integer("compilation", { mode: "boolean" }).notNull().default(false),
    discCount: integer("disc_count").notNull().default(1),
    mbidRelease: text("mbid_release"),
    mbidReleaseGroup: text("mbid_release_group"),
    mbStatus: text("mb_status", { enum: MB_STATUSES }).notNull().default("pending"),
    mbAttemptedAt: integer("mb_attempted_at"),
    /** JSON array of MusicBrainz genre names. NULL = not fetched yet; `[]` = fetched, none. */
    mbGenres: text("mb_genres"),
    metadataSource: text("metadata_source", { enum: ["scan", "musicbrainz"] })
      .notNull()
      .default("scan"),
    /** `MERGE_VERSION` the album was merged with; an older one makes the next scan re-merge it. */
    mergeVersion: integer("merge_version").notNull().default(1),
  },
  (t) => [index("albums_album_artist_id_idx").on(t.albumArtistId)],
);

export const tracks = sqliteTable(
  "tracks",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    albumItemId: text("album_item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    disc: integer("disc").notNull().default(1),
    number: integer("number"),
    title: text("title").notNull(),
    sortTitle: text("sort_title").notNull(),
    durationMs: integer("duration_ms").notNull(),
    mbidRecording: text("mbid_recording"),
    addedAt: integer("added_at").notNull(),
    /** `TAGS_VERSION` the track's tags were read with; an older one makes the next scan re-read them. */
    tagsVersion: integer("tags_version").notNull().default(1),
    /** True when the file's own tags carry a genre; those are never replaced by MusicBrainz genres. */
    hasTagGenres: integer("has_tag_genres", { mode: "boolean" }).notNull().default(false),
    /**
     * Guest-album fold (`scan/music-guest.ts`): the album item of the track's own folder when the
     * track is shown under another (main) album, which then sits in `album_item_id`. NULL = the
     * track is shown under its own folder's album. The scan's file/folder bookkeeping uses
     * `coalesce(origin_item_id, album_item_id)`. No foreign key: the scan's cleanup keeps an item
     * that is still some track's origin.
     */
    originItemId: text("origin_item_id"),
    /**
     * `artists.sort_name` of the track's first credited artist (`track_artists.idx` lowest), so
     * Songs sorted by artist need no per-row subquery. Kept by triggers on `track_artists` (migration
     * 0035; drizzle-kit cannot express triggers): a rebuild of `track_artists` must recreate them.
     * Artist sort names are written once, when the artist row is created.
     */
    firstArtistSort: text("first_artist_sort"),
  },
  (t) => [
    unique("tracks_file_id_uq").on(t.fileId),
    index("tracks_origin_item_idx").on(t.originItemId).where(sql`origin_item_id IS NOT NULL`),
    index("tracks_library_sort_title_idx").on(t.libraryId, t.sortTitle),
    // `id` last: with (library_id, added_at) alone the planner (no ANALYZE statistics) preferred a
    // library scan over primary-key lookups for small `t.id IN (...)` lists.
    index("tracks_library_added_idx").on(t.libraryId, t.addedAt, t.id),
    index("tracks_library_first_artist_idx").on(t.libraryId, t.firstArtistSort),
    index("tracks_album_order_idx").on(t.albumItemId, t.disc, t.number),
  ],
);

export const trackArtists = sqliteTable(
  "track_artists",
  {
    trackId: text("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    artistId: text("artist_id")
      .notNull()
      .references(() => artists.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.trackId, t.idx] }),
    index("track_artists_artist_id_idx").on(t.artistId),
  ],
);

export const genres = sqliteTable(
  "genres",
  {
    id: text("id").primaryKey(),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    /** Display name (the first spelling seen). */
    name: text("name").notNull(),
    /** Lower-cased, diacritics folded, whitespace collapsed (same rule as artists). */
    normName: text("norm_name").notNull(),
  },
  (t) => [unique("genres_library_norm_name_uq").on(t.libraryId, t.normName)],
);

export const trackGenres = sqliteTable(
  "track_genres",
  {
    trackId: text("track_id")
      .notNull()
      .references(() => tracks.id, { onDelete: "cascade" }),
    genreId: text("genre_id")
      .notNull()
      .references(() => genres.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.trackId, t.idx] }),
    index("track_genres_genre_id_idx").on(t.genreId),
  ],
);

export const playlists = sqliteTable(
  "playlists",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Phase 8: `smart` playlists keep `rules_json` and never have `playlist_tracks` rows. */
    kind: text("kind", { enum: ["manual", "smart"] })
      .notNull()
      .default("manual"),
    rulesJson: text("rules_json"),
    /** The album whose art is the cover. No foreign key: a rescan or purge must not touch user data. */
    coverAlbumId: text("cover_album_id"),
    /**
     * The owner allows other members to play this playlist from an NFC tag (they still only get songs they can see).
     * Null: never set. False: the owner turned it off. True: on.
     */
    tagPlay: integer("tag_play", { mode: "boolean" }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("playlists_user_name_uq").on(t.userId, sql`${t.name} COLLATE NOCASE`)],
);

// No foreign key on track_id: a purged track must not shrink a playlist, and a restore plus scan
// must not cascade-delete user data (same reasoning as progress).
export const playlistTracks = sqliteTable(
  "playlist_tracks",
  {
    playlistId: text("playlist_id")
      .notNull()
      .references(() => playlists.id, { onDelete: "cascade" }),
    trackId: text("track_id").notNull(),
    position: integer("position").notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.playlistId, t.trackId] }),
    index("playlist_tracks_position_idx").on(t.playlistId, t.position),
  ],
);

// Phase 8: likes. No foreign key on track_id (same reason as playlist_tracks).
export const trackLikes = sqliteTable(
  "track_likes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    trackId: text("track_id").notNull(),
    likedAt: integer("liked_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.trackId] }),
    index("track_likes_user_liked_idx").on(t.userId, t.likedAt),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 4: podcasts. A podcast is an `items` row of kind `podcast`; episodes are their own table.
// `podcast_search` (FTS5) is hand-written in the migration SQL.
// ---------------------------------------------------------------------------------------------

export const STORAGE_MODES = ["stream", "preserve"] as const;
export type StorageModeValue = (typeof STORAGE_MODES)[number];
export const RETENTION_KINDS = ["all", "last_n", "days"] as const;
export type RetentionKindValue = (typeof RETENTION_KINDS)[number];
export const FEED_STATUSES = ["pending", "ok", "error", "gone"] as const;
export type FeedStatusValue = (typeof FEED_STATUSES)[number];
export const EPISODE_TYPES = ["full", "trailer", "bonus"] as const;
export const MEDIA_KINDS = ["audio", "video"] as const;
export const PRESERVE_STATES = ["none", "queued", "running", "done", "failed"] as const;
export type PreserveStateValue = (typeof PRESERVE_STATES)[number];

export const podcasts = sqliteTable(
  "podcasts",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => items.id, { onDelete: "cascade" }),
    feedUrl: text("feed_url").notNull(),
    feedUrlHash: text("feed_url_hash").notNull(),
    coverUrl: text("cover_url"),
    siteUrl: text("site_url"),
    author: text("author"),
    description: text("description"),
    language: text("language"),
    explicit: integer("explicit", { mode: "boolean" }).notNull().default(false),
    storageMode: text("storage_mode", { enum: STORAGE_MODES }).notNull().default("stream"),
    retentionKind: text("retention_kind", { enum: RETENTION_KINDS }).notNull().default("all"),
    retentionValue: integer("retention_value"),
    keepVideo: integer("keep_video", { mode: "boolean" }).notNull().default(false),
    pollIntervalMinutes: integer("poll_interval_minutes").notNull().default(60),
    etag: text("etag"),
    lastModified: text("last_modified"),
    lastPolledAt: integer("last_polled_at"),
    lastSuccessAt: integer("last_success_at"),
    nextPollAt: integer("next_poll_at"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastError: text("last_error"),
    feedStatus: text("feed_status", { enum: FEED_STATUSES }).notNull().default("pending"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Who added the feed: may manage it, and its preserved bytes count against their allowance. Null: admins only. */
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("podcasts_next_poll_at_idx").on(t.nextPollAt),
    index("podcasts_created_by_idx").on(t.createdBy),
    index("podcasts_added_by_idx").on(t.addedBy),
  ],
);

export const episodes = sqliteTable(
  "episodes",
  {
    id: text("id").primaryKey(),
    podcastItemId: text("podcast_item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    guid: text("guid").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    pubDate: integer("pub_date").notNull(),
    season: integer("season"),
    number: integer("number"),
    episodeType: text("episode_type", { enum: EPISODE_TYPES }).notNull().default("full"),
    explicit: integer("explicit", { mode: "boolean" }).notNull().default(false),
    enclosureUrl: text("enclosure_url").notNull(),
    enclosureType: text("enclosure_type"),
    enclosureSize: integer("enclosure_size"),
    mediaKind: text("media_kind", { enum: MEDIA_KINDS }).notNull(),
    durationMs: integer("duration_ms"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    fileId: text("file_id").references(() => files.id, { onDelete: "set null" }),
    preserveState: text("preserve_state", { enum: PRESERVE_STATES }).notNull().default("none"),
    preserveAttempts: integer("preserve_attempts").notNull().default(0),
    preserveNextAt: integer("preserve_next_at"),
    preserveError: text("preserve_error"),
    retentionExpiredAt: integer("retention_expired_at"),
    firstSeenAt: integer("first_seen_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    unique("episodes_podcast_guid_uq").on(t.podcastItemId, t.guid),
    unique("episodes_file_id_uq").on(t.fileId),
    index("episodes_podcast_pub_date_idx").on(t.podcastItemId, t.pubDate),
    index("episodes_preserve_idx").on(t.preserveState, t.preserveNextAt),
    index("episodes_retention_expired_idx")
      .on(t.retentionExpiredAt)
      .where(sql`${t.retentionExpiredAt} is not null`),
  ],
);

export const podcastFollows = sqliteTable(
  "podcast_follows",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    podcastItemId: text("podcast_item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.podcastItemId] }),
    index("podcast_follows_podcast_idx").on(t.podcastItemId),
  ],
);

/** The member's customized Home rows (one JSON document per user; absent = the default layout). */
export const homeLayouts = sqliteTable("home_layouts", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  layoutJson: text("layout_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** Episodes a user removed from Home (hidden, not marked played). See `GET /api/home`. */
export const homeHiddenEpisodes = sqliteTable(
  "home_hidden_episodes",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    episodeId: text("episode_id")
      .notNull()
      .references(() => episodes.id, { onDelete: "cascade" }),
    hiddenAt: integer("hidden_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.episodeId] }),
    index("home_hidden_episodes_episode_idx").on(t.episodeId),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 5: uploads and the quota ledger.
// ---------------------------------------------------------------------------------------------

export const UPLOAD_STATUSES = [
  "open",
  "completing",
  "complete",
  "partial",
  "failed",
  "aborted",
  "expired",
] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];
export const UPLOAD_FILE_STATUSES = [
  "pending",
  "uploading",
  "uploaded",
  "verifying",
  "committed",
  "rejected",
  "cancelled",
  "expired",
] as const;
export type UploadFileStatus = (typeof UPLOAD_FILE_STATUSES)[number];
export const UPLOAD_SCAN_STATES = ["pending", "running", "done", "failed"] as const;
export const UPLOAD_FILE_KINDS = ["audio", "cover"] as const;
export const LEDGER_DELETE_REASONS = ["user", "admin", "scan", "reconcile"] as const;
export type LedgerDeleteReason = (typeof LEDGER_DELETE_REASONS)[number];

export const uploads = sqliteTable(
  "uploads",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    libraryId: text("library_id")
      .notNull()
      .references(() => libraries.id, { onDelete: "cascade" }),
    status: text("status", { enum: UPLOAD_STATUSES }).notNull(),
    hintsJson: text("hints_json").notNull().default("{}"),
    chunkBytes: integer("chunk_bytes").notNull(),
    declaredBytes: integer("declared_bytes").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    completedAt: integer("completed_at"),
    error: text("error"),
    scanState: text("scan_state", { enum: UPLOAD_SCAN_STATES }),
  },
  (t) => [
    index("uploads_user_id_idx").on(t.userId),
    index("uploads_library_id_idx").on(t.libraryId),
    index("uploads_user_status_idx").on(t.userId, t.status),
    index("uploads_status_expires_idx").on(t.status, t.expiresAt),
  ],
);

export const uploadFiles = sqliteTable(
  "upload_files",
  {
    id: text("id").primaryKey(),
    uploadId: text("upload_id")
      .notNull()
      .references(() => uploads.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    name: text("name").notNull(),
    kind: text("kind", { enum: UPLOAD_FILE_KINDS }).notNull(),
    size: integer("size").notNull(),
    bucket: text("bucket").notNull(),
    stagingKey: text("staging_key").notNull(),
    s3UploadId: text("s3_upload_id"),
    contentType: text("content_type").notNull(),
    status: text("status", { enum: UPLOAD_FILE_STATUSES }).notNull(),
    rejectCode: text("reject_code"),
    finalKey: text("final_key"),
    groupId: text("group_id"),
    /** Phase 6: Drive file id of the staged file, sealed resumable session URI, bytes Drive has. */
    remoteId: text("remote_id"),
    remoteSessionEnc: text("remote_session_enc"),
    receivedBytes: integer("received_bytes").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    unique("upload_files_upload_idx_unique").on(t.uploadId, t.idx),
    index("upload_files_upload_status_idx").on(t.uploadId, t.status),
  ],
);

// `library_id` has deliberately NO foreign key: deleting a library never deletes bucket objects, so
// the bytes keep counting against the uploader (PHASE5-SPEC 5a.3).
export const uploadedObjects = sqliteTable(
  "uploaded_objects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    libraryId: text("library_id").notNull(),
    groupId: text("group_id").notNull(),
    key: text("key").notNull(),
    size: integer("size").notNull(),
    kind: text("kind", { enum: UPLOAD_FILE_KINDS }).notNull(),
    createdAt: integer("created_at").notNull(),
    deletedAt: integer("deleted_at"),
    deletedReason: text("deleted_reason", { enum: LEDGER_DELETE_REASONS }),
    /** Bucket the object was committed to (the library row, and its bucket, may be gone later). */
    bucket: text("bucket"),
    /** Phase 6: Drive file id (Drive rows do not count toward the S3 quota). */
    remoteId: text("remote_id"),
    countsTowardQuota: integer("counts_toward_quota", { mode: "boolean" }).notNull().default(true),
  },
  (t) => [
    unique("uploaded_objects_library_key_unique").on(t.libraryId, t.key),
    index("uploaded_objects_user_deleted_idx").on(t.userId, t.deletedAt),
    index("uploaded_objects_group_id_idx").on(t.groupId),
    index("uploaded_objects_library_deleted_idx").on(t.libraryId, t.deletedAt),
  ],
);

export const PURGE_STATES = ["running", "purge_failed"] as const;
export type PurgeState = (typeof PURGE_STATES)[number];

/**
 * A library whose bucket objects are being (or failed to be) deleted. One row per library; it goes
 * with the library when the purge succeeds. `purge_failed` is the retryable state, with what is left.
 */
export const libraryPurges = sqliteTable("library_purges", {
  libraryId: text("library_id")
    .primaryKey()
    .references(() => libraries.id, { onDelete: "cascade" }),
  jobId: text("job_id").notNull(),
  status: text("status", { enum: PURGE_STATES }).notNull(),
  requestedBy: text("requested_by").references(() => users.id, { onDelete: "set null" }),
  totalObjects: integer("total_objects").notNull(),
  totalBytes: integer("total_bytes").notNull(),
  deletedObjects: integer("deleted_objects").notNull().default(0),
  deletedBytes: integer("deleted_bytes").notNull().default(0),
  failedObjects: integer("failed_objects").notNull().default(0),
  lastError: text("last_error"),
  startedAt: integer("started_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const USAGE_SOURCES = [
  "stream_proxied",
  "download",
  "podcast_proxy",
  "stream_estimated",
] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

/** Bandwidth per user, UTC day and source (admin-only reporting; pruned after 400 days). */
export const usageDaily = sqliteTable(
  "usage_daily",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** UTC calendar day, `YYYY-MM-DD`. */
    day: text("day").notNull(),
    source: text("source", { enum: USAGE_SOURCES }).notNull(),
    bytes: integer("bytes").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.day, t.source] }),
    index("usage_daily_day_idx").on(t.day),
  ],
);

// ---------------------------------------------------------------------------------------------
// Phase 7: Lidarr album requests (PHASE7-SPEC 7a.3).
// ---------------------------------------------------------------------------------------------

export const MUSIC_REQUEST_STATUSES = [
  "pending_approval",
  "rejected",
  "sent",
  "downloading",
  "imported",
  "available",
  "stalled",
  "failed",
  "cancelled",
] as const;
export type MusicRequestStatus = (typeof MUSIC_REQUEST_STATUSES)[number];
/** Statuses that still need attention: an album may have at most one request in these. */
export const OPEN_REQUEST_STATUSES = [
  "pending_approval",
  "sent",
  "downloading",
  "imported",
  "stalled",
] as const satisfies readonly MusicRequestStatus[];

export const musicRequests = sqliteTable(
  "music_requests",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    mbidReleaseGroup: text("mbid_release_group").notNull(),
    title: text("title").notNull(),
    artistName: text("artist_name").notNull(),
    year: integer("year"),
    albumType: text("album_type"),
    coverUrl: text("cover_url"),
    status: text("status", { enum: MUSIC_REQUEST_STATUSES }).notNull(),
    lidarrAlbumId: integer("lidarr_album_id"),
    itemId: text("item_id").references(() => items.id, { onDelete: "set null" }),
    decidedBy: text("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: integer("decided_at"),
    reason: text("reason"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    sentAt: integer("sent_at"),
    availableAt: integer("available_at"),
  },
  (t) => [
    // One open request per album (a failed, rejected, cancelled or available one frees the album).
    uniqueIndex("music_requests_open_mbid_idx")
      .on(t.mbidReleaseGroup)
      .where(sql`status IN ('pending_approval','sent','downloading','imported','stalled')`),
    index("music_requests_user_id_idx").on(t.userId),
    index("music_requests_status_idx").on(t.status),
    index("music_requests_item_id_idx").on(t.itemId),
    index("music_requests_decided_by_idx").on(t.decidedBy),
  ],
);

export const musicRequestWatchers = sqliteTable(
  "music_request_watchers",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => musicRequests.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.userId] }),
    index("music_request_watchers_user_id_idx").on(t.userId),
  ],
);

export type MusicRequest = typeof musicRequests.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Phase 9a: SoundBucket as an OAuth 2.1 authorization server for its MCP endpoint. Public clients
// only. Codes and tokens are stored as SHA-256 hashes. All timestamps are epoch milliseconds.
// ---------------------------------------------------------------------------------------------

export const OAUTH_TOKEN_KINDS = ["access", "refresh"] as const;
export type OAuthTokenKind = (typeof OAUTH_TOKEN_KINDS)[number];

export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUrisJson: text("redirect_uris_json").notNull(),
  /** Set for Client ID Metadata Document clients (the id is then this https URL). */
  metadataUrl: text("metadata_url"),
  createdAt: integer("created_at").notNull(),
  lastUsedAt: integer("last_used_at"),
});

/** A connection: one active grant per (user, client). */
export const oauthGrants = sqliteTable(
  "oauth_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    /** Space separated. */
    scopes: text("scopes").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    index("oauth_grants_user_id_idx").on(t.userId),
    index("oauth_grants_client_id_idx").on(t.clientId),
  ],
);

export const oauthCodes = sqliteTable(
  "oauth_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    /** Scopes this code was approved with (the grant may change before it is redeemed). */
    scopes: text("scopes").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (t) => [index("oauth_codes_grant_id_idx").on(t.grantId)],
);

export const oauthTokens = sqliteTable(
  "oauth_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: OAUTH_TOKEN_KINDS }).notNull(),
    /** Refresh rotation family; access tokens carry the family of the refresh token they came with. */
    familyId: text("family_id").notNull(),
    /** Absolute limit of a refresh family (access tokens: null). */
    familyExpiresAt: integer("family_expires_at"),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("oauth_tokens_grant_id_idx").on(t.grantId),
    index("oauth_tokens_family_id_idx").on(t.familyId),
    index("oauth_tokens_expires_at_idx").on(t.expiresAt),
  ],
);

export type OAuthClient = typeof oauthClients.$inferSelect;
export type OAuthGrant = typeof oauthGrants.$inferSelect;

// ---------------------------------------------------------------------------------------------
// YouTube and ad-skip spec, Stage 1: skip segments (non-destructive; audio is never cut).
// A segment belongs to one `files` row and dies with it (hard rule 2).
// ---------------------------------------------------------------------------------------------

export const SEGMENT_CATEGORIES = ["sponsor", "selfpromo", "intro", "outro"] as const;
export type SegmentCategory = (typeof SEGMENT_CATEGORIES)[number];
export const SEGMENT_SOURCES = ["sponsorblock", "ai"] as const;
export type SegmentSource = (typeof SEGMENT_SOURCES)[number];
export const SEGMENT_STATUSES = ["active", "suppressed", "deleted"] as const;
export type SegmentStatus = (typeof SEGMENT_STATUSES)[number];
export const SKIP_MODES = ["auto", "button", "off"] as const;
export type SkipMode = (typeof SKIP_MODES)[number];
export const SEGMENT_FLAG_KINDS = ["off", "report"] as const;
export type SegmentFlagKind = (typeof SEGMENT_FLAG_KINDS)[number];
export const SEGMENT_REPORT_REASONS = [
  "wrong_place",
  "not_an_ad",
  "too_long",
  "too_short",
  "other",
] as const;
export type SegmentReportReason = (typeof SEGMENT_REPORT_REASONS)[number];
export const SPONSORBLOCK_CACHE_STATUSES = ["found", "none", "error"] as const;

export const mediaSegments = sqliteTable(
  "media_segments",
  {
    id: text("id").primaryKey(),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    category: text("category", { enum: SEGMENT_CATEGORIES }).notNull(),
    source: text("source", { enum: SEGMENT_SOURCES }).notNull(),
    confidence: real("confidence").notNull(),
    /** SponsorBlock segment UUID, so a refresh can match what it already stored. */
    upstreamId: text("upstream_id"),
    status: text("status", { enum: SEGMENT_STATUSES }).notNull().default("active"),
    /** AI: short model note, at most 120 characters. */
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("media_segments_file_idx").on(t.fileId, t.startMs),
    uniqueIndex("media_segments_upstream_uq")
      .on(t.fileId, t.upstreamId)
      .where(sql`${t.upstreamId} IS NOT NULL`),
  ],
);

/** SHA-256 of a preserved file, computed once at preserve time (Stage 3 fills older files lazily). */
export const fileHashes = sqliteTable(
  "file_hashes",
  {
    fileId: text("file_id")
      .primaryKey()
      .references(() => files.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("file_hashes_sha_idx").on(t.sha256)],
);

export const skipPrefs = sqliteTable(
  "skip_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `default`, or a podcast item id (no foreign key, like progress). */
    scope: text("scope").notNull(),
    category: text("category", { enum: SEGMENT_CATEGORIES }).notNull(),
    mode: text("mode", { enum: SKIP_MODES }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.scope, t.category] })],
);

export const segmentFlags = sqliteTable(
  "segment_flags",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => mediaSegments.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SEGMENT_FLAG_KINDS }).notNull(),
    reason: text("reason", { enum: SEGMENT_REPORT_REASONS }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.segmentId, t.kind] }),
    // Deleting a segment cascades here; without it each delete scans the table.
    index("segment_flags_segment_idx").on(t.segmentId),
  ],
);

export const sponsorblockCache = sqliteTable("sponsorblock_cache", {
  videoId: text("video_id").primaryKey(),
  status: text("status", { enum: SPONSORBLOCK_CACHE_STATUSES }).notNull(),
  videoDurationMs: integer("video_duration_ms"),
  /** JSON, at most 64 KiB: only this video's own entry (found), or `{"attempts":n}` (error). */
  body: text("body"),
  fetchedAt: integer("fetched_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

// --- YouTube sources (YOUTUBE-ADSKIP-SPEC Stage 2, migration 0028_youtube) -----------------------

export const YOUTUBE_BACKENDS = ["ytdlp_local", "ytdlp_remote", "invidious"] as const;
export type YoutubeBackendId = (typeof YOUTUBE_BACKENDS)[number];
export const YOUTUBE_SOURCE_KINDS = ["channel", "playlist"] as const;
export type YoutubeSourceKind = (typeof YOUTUBE_SOURCE_KINDS)[number];
export const YOUTUBE_VIDEO_STATUSES = [
  "new",
  "kept",
  "skipped_short",
  "skipped_long",
  "skipped_live",
  "unavailable",
] as const;
export type YoutubeVideoStatus = (typeof YOUTUBE_VIDEO_STATUSES)[number];
export const YOUTUBE_BACKEND_STATUSES = ["ok", "blocked", "degraded"] as const;
export const YOUTUBE_JOB_STATES = [
  "queued",
  "leased",
  "uploading",
  "done",
  "failed",
  "cancelled",
] as const;

/** A show that follows a YouTube channel or playlist. */
export const youtubeSources = sqliteTable(
  "youtube_sources",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => items.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: YOUTUBE_SOURCE_KINDS }).notNull(),
    /** `UC...` or `PL...`. */
    sourceId: text("source_id").notNull(),
    /** `@name`, display only. */
    handle: text("handle"),
    audioOnly: integer("audio_only", { mode: "boolean" }).notNull().default(true),
    maxMinutes: integer("max_minutes"),
    skipShorts: integer("skip_shorts", { mode: "boolean" }).notNull().default(true),
    backfillCount: integer("backfill_count").notNull().default(10),
    lastListedAt: integer("last_listed_at"),
    listError: text("list_error"),
  },
  (t) => [index("youtube_sources_kind_id_idx").on(t.kind, t.sourceId)],
);

/** Every video ever seen for a show, kept or skipped. */
export const youtubeVideos = sqliteTable(
  "youtube_videos",
  {
    videoId: text("video_id").notNull(),
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    episodeId: text("episode_id").references(() => episodes.id, { onDelete: "set null" }),
    status: text("status", { enum: YOUTUBE_VIDEO_STATUSES }).notNull(),
    durationMs: integer("duration_ms"),
    isShort: integer("is_short", { mode: "boolean" }),
    liveStatus: text("live_status"),
    /** Epoch ms of the upload. From a flat listing it is approximate; `uploadedExact` once the video's own metadata gave it. */
    uploadedAt: integer("uploaded_at"),
    uploadedExact: integer("uploaded_exact", { mode: "boolean" }).notNull().default(false),
    segmentsCheckedAt: integer("segments_checked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.videoId] }),
    index("youtube_videos_episode_idx").on(t.episodeId),
  ],
);

export const youtubeBackendState = sqliteTable("youtube_backend_state", {
  backend: text("backend", { enum: YOUTUBE_BACKENDS }).primaryKey(),
  status: text("status", { enum: YOUTUBE_BACKEND_STATUSES }).notNull().default("ok"),
  /** bot_check | rate_limited | extractor_broken | unreachable */
  reason: text("reason"),
  blockedUntil: integer("blocked_until"),
  consecutive: integer("consecutive").notNull().default(0),
  ytdlpVersion: text("ytdlp_version"),
  updatedAt: integer("updated_at").notNull(),
});

export const youtubeJobs = sqliteTable(
  "youtube_jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["audio", "list"] }).notNull(),
    episodeId: text("episode_id").references(() => episodes.id, { onDelete: "cascade" }),
    itemId: text("item_id").references(() => items.id, { onDelete: "cascade" }),
    videoId: text("video_id"),
    backend: text("backend", { enum: YOUTUBE_BACKENDS }).notNull(),
    state: text("state", { enum: YOUTUBE_JOB_STATES }).notNull().default("queued"),
    leaseId: text("lease_id"),
    workerId: text("worker_id"),
    leaseExpiresAt: integer("lease_expires_at"),
    attempts: integer("attempts").notNull().default(0),
    botRetries: integer("bot_retries").notNull().default(0),
    nextAt: integer("next_at").notNull(),
    errorCode: text("error_code"),
    receivedBytes: integer("received_bytes").notNull().default(0),
    /** When the current lease was first taken (the hard timeout counts from here). */
    claimedAt: integer("claimed_at"),
    /** `list` jobs: what to list (JSON). Audio jobs read their options from the show at claim time. */
    payload: text("payload"),
    /** `list` jobs: the sanitised answer of the worker (JSON). */
    result: text("result"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("youtube_jobs_due_idx").on(t.state, t.nextAt),
    // Cascading deletes from episodes and items, and the per-show and per-episode lookups.
    index("youtube_jobs_episode_idx").on(t.episodeId),
    index("youtube_jobs_item_kind_idx").on(t.itemId, t.kind),
  ],
);

/** Remote fetch workers (YOUTUBE-ADSKIP-SPEC 10): only the sha256 of the token is stored. */
export const fetchWorkers = sqliteTable("fetch_workers", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  /** sha256 of the bearer token; the token itself is never stored. */
  tokenHash: text("token_hash").notNull().unique(),
  scope: text("scope").notNull().default("youtube_fetch"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at"),
  version: text("version"),
  ytdlpVersion: text("ytdlp_version"),
  revokedAt: integer("revoked_at"),
});

// ---------------------------------------------------------------------------------------------
// Snippet sharing (SHARES-SPEC): a link to a short, server-cut clip of a track, episode or book.
// ---------------------------------------------------------------------------------------------

export const SHARE_TARGET_TYPES = ["track", "episode", "book", "playlist"] as const;
export type ShareTargetType = (typeof SHARE_TARGET_TYPES)[number];
export const SHARE_ITEM_KINDS = ["track", "episode", "book", "sermon", "playlist"] as const;

export const shares = sqliteTable(
  "shares",
  {
    id: text("id").primaryKey(),
    /**
     * 128 random bits, base64url. Stored in clear on purpose: the link is a public address the sharer
     * hands out, and "My shares" must be able to show it again.
     */
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Null for a playlist share: its tracks can come from several libraries (see `share_tracks`). */
    libraryId: text("library_id").references(() => libraries.id, { onDelete: "cascade" }),
    /** `book` covers audiobooks and sermons, as in progress. No foreign key: four tables. */
    targetType: text("target_type", { enum: SHARE_TARGET_TYPES }).notNull(),
    targetId: text("target_id").notNull(),
    /** What people see; from `items.kind` for books and sermons. */
    kind: text("kind", { enum: SHARE_ITEM_KINDS }).notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** Snapshots at creation. */
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    playCount: integer("play_count").notNull().default(0),
    lastPlayedAt: integer("last_played_at"),
    /** When a clip was first built. A link never built (still being built, or failed) is not yet a real one. */
    builtAt: integer("built_at"),
    /** Failure code of the first build (create time). Later rebuild failures are not stored. */
    buildError: text("build_error"),
  },
  (t) => [
    index("shares_user_created_idx").on(t.userId, t.createdAt),
    index("shares_expires_idx").on(t.expiresAt),
    index("shares_library_idx").on(t.libraryId),
  ],
);

export type Share = typeof shares.$inferSelect;

/**
 * The snapshot of a playlist share (SHARES-PLAYLIST-SPEC 1): one row per shared song, in order. No
 * foreign key on `track_id` or `library_id`: the song may go away, and the link then says so.
 */
export const shareTracks = sqliteTable(
  "share_tracks",
  {
    shareId: text("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    /** 0-based position. */
    idx: integer("idx").notNull(),
    trackId: text("track_id").notNull(),
    /** The track's library at creation. */
    libraryId: text("library_id").notNull(),
    title: text("title").notNull(),
    /** Artists. */
    subtitle: text("subtitle"),
    /** The song. */
    durationMs: integer("duration_ms").notNull(),
    /** `min(duration, music cap at creation)`: the clip is `0..end_ms`. */
    endMs: integer("end_ms").notNull(),
    /** When this track's clip was first cut. */
    builtAt: integer("built_at"),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.idx] })],
);

export type ShareTrack = typeof shareTracks.$inferSelect;
