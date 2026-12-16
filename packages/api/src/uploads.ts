/**
 * Phase 5 wire types: upload sessions, the uploaded-content ledger views, quota and user libraries.
 * No schema here ever carries a bucket, a key, an ETag or a prefix (PHASE5-SPEC hard rule 4).
 */
import { z } from "zod";

export const UploadLibraryKind = z.enum(["book", "music"]);
export type UploadLibraryKind = z.infer<typeof UploadLibraryKind>;

/** Typed batch hints (trimmed strings up to 200 characters; unknown keys are a 400). */
const Hint = z.string().trim().max(200);
export const UploadHints = z
  .object({
    author: Hint.optional(),
    title: Hint.optional(),
    series: Hint.optional(),
    sequence: Hint.optional(),
    narrator: Hint.optional(),
    year: Hint.optional(),
    artist: Hint.optional(),
    album: Hint.optional(),
  })
  .strict();
export type UploadHints = z.infer<typeof UploadHints>;

export const UploadFileInput = z.object({
  name: z.string().min(1).max(512),
  size: z.number().int().min(1),
});
export type UploadFileInput = z.infer<typeof UploadFileInput>;

/** `POST /api/uploads` */
export const CreateUploadRequest = z.object({
  libraryId: z.string().min(1),
  files: z.array(UploadFileInput).min(1),
  hints: UploadHints.optional(),
});
export type CreateUploadRequest = z.infer<typeof CreateUploadRequest>;

export const UploadSessionStatus = z.enum([
  "open",
  "completing",
  "complete",
  "partial",
  "failed",
  "aborted",
  "expired",
]);
export type UploadSessionStatus = z.infer<typeof UploadSessionStatus>;

export const UploadFileStatus = z.enum([
  "pending",
  "uploading",
  "uploaded",
  "verifying",
  "committed",
  "rejected",
  "cancelled",
  "expired",
]);
export type UploadFileStatus = z.infer<typeof UploadFileStatus>;

export const UploadRejectCode = z.enum([
  "unsupported_type",
  "not_audio",
  "not_image",
  "unplayable_codec",
  "probe_failed",
  "size_mismatch",
  "incomplete",
  "destination_exists",
  "duplicate_cover",
  "ambiguous_cover",
  "quota_exceeded",
  "upload_forbidden",
  "storage_error",
]);
export type UploadRejectCode = z.infer<typeof UploadRejectCode>;

export const UploadFile = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["audio", "cover"]),
  size: z.number(),
  chunkCount: z.number(),
  status: UploadFileStatus,
  rejectCode: UploadRejectCode.nullable(),
  /** Sorted part numbers S3 already holds (`ListParts`); only for files in `uploading`. */
  receivedParts: z.array(z.number()).optional(),
  /** Drive libraries: bytes Google has committed for this file (a part may be partly received). */
  receivedBytes: z.number().optional(),
  /** Library-relative destination folder once committed (`Homer/The Odyssey/`). */
  folder: z.string().nullable(),
  /** Book or album id once the targeted scan produced it. */
  itemId: z.string().nullable(),
});
export type UploadFile = z.infer<typeof UploadFile>;

export const UploadScanState = z.enum(["pending", "running", "done", "failed"]);

export const UploadSession = z.object({
  id: z.string(),
  libraryId: z.string(),
  status: UploadSessionStatus,
  chunkBytes: z.number(),
  declaredBytes: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  expiresAt: z.number(),
  hints: UploadHints,
  scan: UploadScanState.nullable(),
  files: z.array(UploadFile),
  /** Drive libraries only: no SoundBucket quota applies (`null`), and parts of one file go in order. */
  quota: z.null().optional(),
  maxParallelParts: z.number().optional(),
});
export type UploadSession = z.infer<typeof UploadSession>;

export const UploadSessionResponse = z.object({ upload: UploadSession });
export type UploadSessionResponse = z.infer<typeof UploadSessionResponse>;
export const UploadListResponse = z.object({ uploads: z.array(UploadSession) });
export type UploadListResponse = z.infer<typeof UploadListResponse>;
/** `PUT /api/uploads/:id/files/:fileId/parts/:n` */
export const UploadPartResponse = z.object({ part: z.number(), bytes: z.number() });
export type UploadPartResponse = z.infer<typeof UploadPartResponse>;

/** The caller's own numbers, in the `details` of a `413 quota_exceeded`. */
export const QuotaExceededDetails = z.object({
  maxBytes: z.number(),
  usedBytes: z.number(),
  reservedBytes: z.number(),
  requestedBytes: z.number(),
});
export type QuotaExceededDetails = z.infer<typeof QuotaExceededDetails>;

// --- quota / availability on GET /api/me ------------------------------------------------------

export const QuotaView = z.object({
  /** `null` for admins (unlimited). */
  maxLibraries: z.number().nullable(),
  ownedLibraries: z.number(),
  maxStorageBytes: z.number().nullable(),
  usedBytes: z.number(),
  unlimited: z.boolean(),
});
export type QuotaView = z.infer<typeof QuotaView>;

export const UploadsAvailability = z.object({
  available: z.boolean(),
  unavailableReason: z.enum(["read_only", "disabled"]).nullable(),
  canCreateLibraries: z.boolean(),
  createUnavailableReason: z
    .enum(["read_only", "disabled", "not_configured", "no_allowance", "limit_reached"])
    .nullable(),
  chunkBytes: z.number(),
  maxFileBytes: z.number(),
  maxFiles: z.number(),
});
export type UploadsAvailability = z.infer<typeof UploadsAvailability>;

// --- uploaded content ("Your uploads") --------------------------------------------------------

export const UploadedGroup = z.object({
  id: z.string(),
  libraryId: z.string(),
  folder: z.string(),
  title: z.string(),
  itemId: z.string().nullable(),
  files: z.number(),
  bytes: z.number(),
  uploadedAt: z.number(),
  /** Only shown to library admins and server admins. */
  uploader: z.object({ id: z.string(), name: z.string() }).optional(),
  canDelete: z.boolean(),
});
export type UploadedGroup = z.infer<typeof UploadedGroup>;
export const UploadedListResponse = z.object({ groups: z.array(UploadedGroup), total: z.number() });
export type UploadedListResponse = z.infer<typeof UploadedListResponse>;

export const UploadedDeleteResponse = z.object({
  deleted: z.number(),
  failed: z.array(z.object({ id: z.string(), code: z.string() })),
  freedBytes: z.number(),
});
export type UploadedDeleteResponse = z.infer<typeof UploadedDeleteResponse>;

// --- user libraries ----------------------------------------------------------------------------

export const CreateLibraryRequest = z.object({
  name: z.string(),
  /** `podcast` only with a Google Drive source (the server refuses it otherwise). */
  kind: z.enum(["book", "music", "podcast", "sermon"]),
  /** Legacy: with `kind: "book"`, `sermons` means kind `sermon` (any other kind is a 400). */
  bookLayout: z.enum(["folders", "sermons"]).optional(),
  /** Phase 6: attach a Google Drive folder instead of making an S3 library. */
  source: z
    .object({
      type: z.literal("gdrive"),
      connectionId: z.string().min(1).max(64),
      folder: z.string().max(2048).optional(),
    })
    .optional(),
});
export type CreateLibraryRequest = z.infer<typeof CreateLibraryRequest>;
export const RenameLibraryRequest = z.object({ name: z.string() });
export type RenameLibraryRequest = z.infer<typeof RenameLibraryRequest>;
/**
 * Owner `PATCH /api/libraries/:id`: rename. A library's type (kind) is fixed when it is created:
 * `kind` and the legacy `bookLayout` are accepted only so an unchanged value still succeeds (older
 * clients); naming a different one is a 400 `kind_immutable`.
 */
export const UpdateLibraryRequest = z
  .object({
    name: z.string().optional(),
    kind: z.enum(["book", "sermon"]).optional(),
    bookLayout: z.enum(["folders", "sermons"]).optional(),
  })
  .refine((b) => b.name !== undefined || b.kind !== undefined || b.bookLayout !== undefined, {
    message: "nothing to change",
  });
export type UpdateLibraryRequest = z.infer<typeof UpdateLibraryRequest>;

export const UserLibrary = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["book", "music", "podcast", "sermon"]),
  bookLayout: z.enum(["folders", "sermons"]).optional(),
  role: z.enum(["listener", "library_admin"]),
  canDownload: z.boolean(),
  canUpload: z.boolean(),
  owned: z.boolean(),
});
export type UserLibrary = z.infer<typeof UserLibrary>;
export const CreateLibraryResponse = z.object({ library: UserLibrary });
export type CreateLibraryResponse = z.infer<typeof CreateLibraryResponse>;

// --- admin ---------------------------------------------------------------------------------------

export const AdminUploadSession = UploadSession.extend({
  user: z.object({ id: z.string(), username: z.string() }),
  libraryName: z.string(),
});
export type AdminUploadSession = z.infer<typeof AdminUploadSession>;

export const AdminUploadsResponse = z.object({
  readOnly: z.boolean(),
  enabled: z.boolean(),
  lifecycle: z.enum(["rules", "none", "unsupported", "unknown"]),
  uploads: z.array(AdminUploadSession),
});
export type AdminUploadsResponse = z.infer<typeof AdminUploadsResponse>;

export const AdminQuotaPatch = z.object({
  maxLibraries: z.number().int().min(0).max(1000).optional(),
  maxStorageBytes: z
    .number()
    .int()
    .min(0)
    .max(2 ** 50)
    .optional(),
});
export type AdminQuotaPatch = z.infer<typeof AdminQuotaPatch>;

/** Error codes the PWA maps to sentences (5a.12). */
export const UploadErrorCode = z.enum([
  "storage_read_only",
  "uploads_disabled",
  "user_libraries_disabled",
  "library_limit",
  "upload_limit",
  "upload_forbidden",
  "quota_exceeded",
  "part_too_large",
  "bad_part_size",
  "unsupported_type",
  "too_many_parts",
  "too_many_files",
  "file_too_large",
  "upload_stalled",
  "too_many_uploads",
  "part_corrupt",
  "storage_error",
  "unsupported_library_kind",
  "invalid_name",
  "name_taken",
]);
export type UploadErrorCode = z.infer<typeof UploadErrorCode>;
