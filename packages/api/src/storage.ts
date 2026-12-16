import { z } from "zod";

/** `GET /api/storage/summary`: library sizes the caller can reach, their allowance, admin total. */
export const StorageLibrary = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["book", "music", "podcast", "sermon"]),
  bytes: z.number(),
  itemCount: z.number(),
  /** Where the library's files live. Defaults to `s3` for responses from older servers. */
  storage: z.enum(["s3", "gdrive"]).default("s3"),
});
export type StorageLibrary = z.infer<typeof StorageLibrary>;

export const StorageSummary = z.object({
  libraries: z.array(StorageLibrary),
  /** The caller's own allowance (uploads and saved podcast episodes); null for admins (unlimited). */
  allowance: z.object({ usedBytes: z.number(), maxBytes: z.number() }).nullable(),
  /** Admins only: all stored bytes across every library. */
  totalBytes: z.number().optional(),
  /** Admins only: `totalBytes` split by where the files live. */
  totalsByStorage: z.object({ s3: z.number(), gdrive: z.number() }).optional(),
});
export type StorageSummary = z.infer<typeof StorageSummary>;
