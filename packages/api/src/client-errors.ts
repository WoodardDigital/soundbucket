/** Client error reports: `POST /api/client-errors` (log only, nothing is stored). */
import { z } from "zod";

export const ClientErrorKind = z.enum([
  "error",
  "unhandledrejection",
  "download",
  "playback",
  "serviceworker",
]);
export type ClientErrorKind = z.infer<typeof ClientErrorKind>;

export const ClientErrorReport = z
  .object({
    kind: ClientErrorKind,
    message: z.string().min(1).max(500),
    stack: z.string().max(4000).optional(),
    /** Path only; the server drops any query or fragment anyway. */
    page: z.string().max(300),
    appVersion: z.string().max(64),
    context: z
      .record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean(), z.null()]))
      .refine((c) => Object.keys(c).length <= 12, "at most 12 keys")
      .optional(),
  })
  .strict();
export type ClientErrorReport = z.infer<typeof ClientErrorReport>;
