import { z } from "zod";

/**
 * Sermons: one audio file per message in a library whose book layout is `sermons`. Separate from
 * books everywhere a person can see. Playback, streaming, downloads, bookmarks and progress writes
 * reuse the book machinery with the sermon's id.
 */

export const SermonProgress = z.object({
  positionMs: z.number(),
  durationMs: z.number(),
  /** Finished (position kept at the end); clearing it plays from the start again. */
  played: z.boolean(),
  updatedAt: z.number(),
});
export type SermonProgress = z.infer<typeof SermonProgress>;

export const SermonSummary = z.object({
  id: z.string(),
  libraryId: z.string(),
  title: z.string(),
  preacher: z.object({ id: z.string(), name: z.string() }).nullable(),
  series: z
    .object({ id: z.string(), name: z.string(), position: z.number().nullable() })
    .nullable(),
  /** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, as stored. */
  preachedOn: z.string().nullable(),
  durationMs: z.number().nullable(),
  coverUrl: z.string().nullable(),
  /** The art hash behind `coverUrl` (the web cover component keys on it). */
  coverHash: z.string().nullable().optional(),
  progress: SermonProgress.nullable(),
  addedAt: z.number(),
});
export type SermonSummary = z.infer<typeof SermonSummary>;

export const SermonFile = z.object({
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

export const SermonDetail = SermonSummary.extend({
  canDownload: z.boolean(),
  files: z.array(SermonFile),
});
export type SermonDetail = z.infer<typeof SermonDetail>;

export const SERMON_STATUSES = ["all", "unplayed", "inprogress", "played"] as const;
export const SERMON_SORTS = ["newest", "oldest", "title"] as const;

export const SermonsQuery = z.object({
  /** A preacher id from `facets.preachers`. */
  preacher: z.string().min(1).max(100).optional(),
  /** A series id from `facets.series`. */
  series: z.string().min(1).max(100).optional(),
  q: z.string().max(200).optional(),
  status: z.enum(SERMON_STATUSES).default("all"),
  sort: z.enum(SERMON_SORTS).default("newest"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type SermonsQuery = z.infer<typeof SermonsQuery>;

export const SermonFacets = z.object({
  preachers: z.array(z.object({ id: z.string(), name: z.string(), count: z.number() })),
  series: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      preacherId: z.string().nullable(),
      count: z.number(),
    }),
  ),
});
export type SermonFacets = z.infer<typeof SermonFacets>;

export const SermonsResponse = z.object({
  items: z.array(SermonSummary),
  total: z.number(),
  facets: SermonFacets,
});
export type SermonsResponse = z.infer<typeof SermonsResponse>;

export const SermonPlayedPut = z.object({ played: z.boolean() });
export type SermonPlayedPut = z.infer<typeof SermonPlayedPut>;
