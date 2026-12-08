/**
 * Skip segments (YOUTUBE-ADSKIP-SPEC Stage 1): the per-episode segment list, the member's skip
 * modes, flags (turn off, report) and the admin "Reported segments" list. A segment is a stored
 * time range on one preserved file; audio is never cut.
 */
import { z } from "zod";

export const SEGMENT_CATEGORIES = ["sponsor", "selfpromo", "intro", "outro"] as const;
export const SegmentCategory = z.enum(SEGMENT_CATEGORIES);
export type SegmentCategory = z.infer<typeof SegmentCategory>;

export const SegmentSource = z.enum(["sponsorblock", "ai"]);
export type SegmentSource = z.infer<typeof SegmentSource>;

/** What a member chose for a category. */
export const SkipMode = z.enum(["auto", "button", "off"]);
export type SkipMode = z.infer<typeof SkipMode>;

/** What a client does with a segment (`off` segments are never sent). */
export const SegmentAction = z.enum(["auto", "button"]);
export type SegmentAction = z.infer<typeof SegmentAction>;

export const EpisodeSegment = z.object({
  id: z.string(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  category: SegmentCategory,
  source: SegmentSource,
  confidence: z.number(),
  action: SegmentAction,
});
export type EpisodeSegment = z.infer<typeof EpisodeSegment>;

/**
 * `GET /api/episodes/:id/segments`. `fileId` is null (and `segments` empty) when the episode has no
 * healthy preserved copy: ranges only fit the copy they were computed on. Apply segments only while
 * the playing media's file id equals `fileId`.
 */
export const EpisodeSegmentsResponse = z.object({
  fileId: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  segments: z.array(EpisodeSegment),
});
export type EpisodeSegmentsResponse = z.infer<typeof EpisodeSegmentsResponse>;

const Modes = z.partialRecord(SegmentCategory, SkipMode);

/** `GET /api/skip-prefs`: `default` is the member's effective default (built-ins filled in). */
export const SkipPrefsResponse = z.object({
  default: z.record(SegmentCategory, SkipMode),
  /** Only shows with at least one override. */
  shows: z.record(z.string(), Modes),
});
export type SkipPrefsResponse = z.infer<typeof SkipPrefsResponse>;

/**
 * `PUT /api/skip-prefs/default` and `PUT /api/skip-prefs/shows/:itemId`: the listed categories are
 * set; a `null` value clears that category (default: back to the built-in, show: back to the
 * member's default). Unlisted categories are untouched.
 */
export const SkipPrefsPut = z.strictObject({
  sponsor: SkipMode.nullable().optional(),
  selfpromo: SkipMode.nullable().optional(),
  intro: SkipMode.nullable().optional(),
  outro: SkipMode.nullable().optional(),
});
export type SkipPrefsPut = z.infer<typeof SkipPrefsPut>;

export const SEGMENT_REPORT_REASONS = [
  "wrong_place",
  "not_an_ad",
  "too_long",
  "too_short",
  "other",
] as const;
export const SegmentFlagPut = z.strictObject({
  kind: z.enum(["off", "report"]),
  reason: z.enum(SEGMENT_REPORT_REASONS).optional(),
});
export type SegmentFlagPut = z.infer<typeof SegmentFlagPut>;

/** `POST` and `DELETE /api/segments/:id/flag`. `suppressed`: the segment is now off for everyone. */
export const SegmentFlagResponse = z.object({
  segmentId: z.string(),
  kind: z.enum(["off", "report"]),
  suppressed: z.boolean(),
});
export type SegmentFlagResponse = z.infer<typeof SegmentFlagResponse>;

export const ReportedSegment = z.object({
  id: z.string(),
  episodeId: z.string().nullable(),
  episodeTitle: z.string().nullable(),
  showTitle: z.string().nullable(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  category: SegmentCategory,
  source: SegmentSource,
  confidence: z.number(),
  status: z.enum(["active", "suppressed"]),
  /** Distinct members who reported it. */
  reports: z.number().int(),
  reasons: z.partialRecord(z.enum(SEGMENT_REPORT_REASONS), z.number().int()),
  updatedAt: z.number().int(),
});
export type ReportedSegment = z.infer<typeof ReportedSegment>;
/** `GET /api/admin/segments/reported`: suppressed segments and any with at least one report. */
export const ReportedSegmentsResponse = z.object({ segments: z.array(ReportedSegment) });
export type ReportedSegmentsResponse = z.infer<typeof ReportedSegmentsResponse>;
