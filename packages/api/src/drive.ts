/**
 * Phase 6 wire types: Google Drive connections, folder checks and the Drive status of one library.
 * Nothing here carries a token, a client secret, a service-account key, a folder or file id, a
 * permission id or a URL from Google (PHASE6-SPEC 6a.13). The account email is owner/admin only.
 */
import { z } from "zod";

export const DriveMode = z.enum(["byo", "service_account", "server"]);
export type DriveMode = z.infer<typeof DriveMode>;

export const DriveScopeLevel = z.enum(["read", "write", "file"]);
export type DriveScopeLevel = z.infer<typeof DriveScopeLevel>;

export const DriveConnectionStatus = z.enum(["pending", "connected", "needs_reconnect", "revoked"]);
export type DriveConnectionStatus = z.infer<typeof DriveConnectionStatus>;

export const DriveReconnectReason = z.enum(["grant_revoked", "client", "secret_key_changed"]);
export type DriveReconnectReason = z.infer<typeof DriveReconnectReason>;

export const DriveWriteBlockedReason = z.enum([
  "read_only_scope",
  "server_read_only",
  "service_account_needs_shared_drive",
  "folder_read_only",
]);
export type DriveWriteBlockedReason = z.infer<typeof DriveWriteBlockedReason>;

/** `GET /api/drive/status` (the caller's view). */
export const DriveServerApp = z.object({
  available: z.boolean(),
  scopeLevel: DriveScopeLevel,
});
export const DriveStatus = z.object({
  enabled: z.boolean(),
  canConnect: z.boolean(),
  modes: z.array(DriveMode),
  serverApp: DriveServerApp.nullable(),
  redirectUri: z.string().nullable(),
  /** `null` for admins (unlimited). */
  maxLibraries: z.number().nullable(),
  ownedLibraries: z.number(),
  readOnly: z.boolean(),
  pickerAvailable: z.boolean(),
});
export type DriveStatus = z.infer<typeof DriveStatus>;

/** The `drive` block on `GET /api/me`. */
export const MeDrive = z.object({
  enabled: z.boolean(),
  canConnect: z.boolean(),
  connections: z.number(),
});
export type MeDrive = z.infer<typeof MeDrive>;

export const DriveConnection = z.object({
  id: z.string(),
  mode: DriveMode,
  label: z.string(),
  scopeLevel: z.string(),
  status: z.string(),
  statusDetail: z.string().nullable(),
  accountEmail: z.string().nullable(),
  saEmail: z.string().nullable(),
  connectedAt: z.number().nullable(),
  lastOkAt: z.number().nullable(),
  libraries: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** The Drive folder id the library is rooted at; absent on older servers. */
      rootId: z.string().optional(),
    }),
  ),
  owner: z.object({ id: z.string(), username: z.string() }),
});
export type DriveConnection = z.infer<typeof DriveConnection>;

export const DriveConnectionsResponse = z.object({ connections: z.array(DriveConnection) });
export type DriveConnectionsResponse = z.infer<typeof DriveConnectionsResponse>;
export const DriveConnectionResponse = z.object({ connection: DriveConnection });
export type DriveConnectionResponse = z.infer<typeof DriveConnectionResponse>;

/** `POST /api/drive/connections`: the body the wizard sends. Secrets are sent once and never echoed. */
export const CreateDriveConnectionRequest = z.object({
  mode: DriveMode,
  label: z.string().max(200).optional(),
  scopeLevel: z.enum(["read", "write"]).optional(),
  clientId: z.string().max(300).optional(),
  clientSecret: z.string().max(300).optional(),
  serviceAccountKey: z
    .union([z.string().max(65_536), z.record(z.string(), z.unknown())])
    .optional(),
});
export type CreateDriveConnectionRequest = z.infer<typeof CreateDriveConnectionRequest>;

/** `PATCH /api/drive/connections/:id`: rename a connection (the label is only a name for the owner). */
export const RenameDriveConnectionRequest = z.object({
  label: z.string().trim().min(1).max(200),
});
export type RenameDriveConnectionRequest = z.infer<typeof RenameDriveConnectionRequest>;

export const DriveAuthorizeResponse = z.object({ authUrl: z.string() });
export type DriveAuthorizeResponse = z.infer<typeof DriveAuthorizeResponse>;

export const DriveDisconnectResponse = z.object({
  revoked: z.boolean(),
  affectedLibraries: z.array(z.object({ id: z.string(), name: z.string() })),
  affectedGrantees: z.array(z.object({ username: z.string() })),
});
export type DriveDisconnectResponse = z.infer<typeof DriveDisconnectResponse>;

/** `POST /api/drive/folders/check`: what the wizard shows before anything is created. */
export const DriveFolderCheckRequest = z.object({
  connectionId: z.string().min(1).max(64),
  folder: z.string().min(1).max(2048),
});
export type DriveFolderCheckRequest = z.infer<typeof DriveFolderCheckRequest>;

export const DriveFolderCheck = z.object({
  name: z.string(),
  driveType: z.enum(["my", "shared"]),
  writable: z.boolean(),
  writeBlockedReason: DriveWriteBlockedReason.nullable(),
  /** Podcast libraries can be created here (writable). Absent on older servers: do not offer Podcasts. */
  podcastAllowed: z.boolean().optional(),
});
export type DriveFolderCheck = z.infer<typeof DriveFolderCheck>;

/** `GET /api/libraries/:id/drive` (owner and admins). */
export const DriveLibraryStatus = z.object({
  status: z.string(),
  statusDetail: z.string().nullable().optional(),
  accountEmail: z.string().nullable(),
  rootName: z.string().nullable(),
  scopeLevel: DriveScopeLevel,
  writable: z.boolean(),
  writeBlockedReason: DriveWriteBlockedReason.nullable(),
  lastScanAt: z.number().nullable(),
  lastChangesAt: z.number().nullable(),
  nodes: z.number(),
});
export type DriveLibraryStatus = z.infer<typeof DriveLibraryStatus>;

/** Why a Drive library cannot take uploads (`uploads.reason` in the library list, 6a.10). */
export const DriveUploadsReason = z.enum([
  "drive_disabled",
  "drive_read_only",
  "drive_needs_reconnect",
  "drive_read_scope",
  "service_account_needs_shared_drive",
  "folder_read_only",
  "drive_storage_full",
  "file_scope_no_root",
]);
export type DriveUploadsReason = z.infer<typeof DriveUploadsReason>;
