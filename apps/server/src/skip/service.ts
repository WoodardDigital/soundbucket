/** Member-facing skip segments (YOUTUBE-ADSKIP-SPEC sections 6 and 8): lists, modes, flags, admin review. */
import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import {
  episodes,
  files,
  mediaSegments,
  SEGMENT_CATEGORIES,
  type SegmentCategory,
  type SegmentFlagKind,
  type SegmentReportReason,
  type SkipMode,
  segmentFlags,
  skipPrefs,
} from "../db/schema.js";
import type { Metrics } from "../metrics.js";
import { BUILTIN_MODES, type ModeMap, resolveAction } from "./logic.js";

export interface SegmentsView {
  fileId: string | null;
  durationMs: number | null;
  segments: {
    id: string;
    startMs: number;
    endMs: number;
    category: SegmentCategory;
    source: "sponsorblock" | "ai";
    confidence: number;
    action: "auto" | "button";
  }[];
  /** Hash of the body: the response depends on the member's modes and flags, not only the file. */
  etag: string;
}

export interface ReportedRow {
  id: string;
  episodeId: string | null;
  episodeTitle: string | null;
  showTitle: string | null;
  startMs: number;
  endMs: number;
  category: SegmentCategory;
  source: "sponsorblock" | "ai";
  confidence: number;
  status: "active" | "suppressed";
  reports: number;
  reasons: Partial<Record<SegmentReportReason, number>>;
  updatedAt: number;
}

export function createSkipService(deps: {
  db: Db;
  cfg: Config["skip"];
  metrics: Pick<Metrics, "skipReports" | "setSkipStats">;
  now: () => number;
}) {
  const { db, cfg } = deps;

  const modesOf = (userId: string): { member: ModeMap; shows: Map<string, ModeMap> } => {
    const member: ModeMap = {};
    const shows = new Map<string, ModeMap>();
    for (const r of db.select().from(skipPrefs).where(eq(skipPrefs.userId, userId)).all()) {
      if (r.scope === "default") member[r.category] = r.mode;
      else {
        const m = shows.get(r.scope) ?? {};
        m[r.category] = r.mode;
        shows.set(r.scope, m);
      }
    }
    return { member, shows };
  };

  deps.metrics.setSkipStats(() =>
    db
      .select({ source: mediaSegments.source, n: sql<number>`count(*)` })
      .from(mediaSegments)
      .where(eq(mediaSegments.status, "active"))
      .groupBy(mediaSegments.source)
      .all(),
  );

  return {
    /** The episode's current file id and duration, or null when it has none. */
    currentFile(episodeId: string): { fileId: string; durationMs: number | null } | null {
      const r = db
        .select({ fileId: files.id, durationMs: files.durationMs })
        .from(episodes)
        .innerJoin(files, eq(files.id, episodes.fileId))
        .where(eq(episodes.id, episodeId))
        .get();
      return r ?? null;
    },

    /**
     * The segments of an episode's current file, resolved for this member. `healthy` is the caller's
     * verdict that the episode has a playable preserved copy; without one nothing is returned.
     */
    segmentsFor(userId: string, episodeId: string, showId: string, healthy: boolean): SegmentsView {
      const file = healthy ? this.currentFile(episodeId) : null;
      const out: SegmentsView["segments"] = [];
      if (file) {
        const { member, shows } = modesOf(userId);
        const flagged = new Set(
          db
            .select({ id: segmentFlags.segmentId })
            .from(segmentFlags)
            .innerJoin(mediaSegments, eq(mediaSegments.id, segmentFlags.segmentId))
            .where(and(eq(segmentFlags.userId, userId), eq(mediaSegments.fileId, file.fileId)))
            .all()
            .map((r) => r.id),
        );
        const rows = db
          .select()
          .from(mediaSegments)
          .where(and(eq(mediaSegments.fileId, file.fileId), eq(mediaSegments.status, "active")))
          .orderBy(asc(mediaSegments.startMs), asc(mediaSegments.endMs))
          .all();
        for (const r of rows) {
          if (flagged.has(r.id)) continue;
          const action = resolveAction(
            r.category,
            r.source,
            r.confidence,
            shows.get(showId),
            member,
            cfg.aiAutoSkipMinConfidence,
          );
          if (action === "off") continue;
          out.push({
            id: r.id,
            startMs: r.startMs,
            endMs: r.endMs,
            category: r.category,
            source: r.source,
            confidence: r.confidence,
            action,
          });
        }
      }
      const body = {
        fileId: file?.fileId ?? null,
        durationMs: file?.durationMs ?? null,
        segments: out,
      };
      const etag = `"${createHash("sha256").update(JSON.stringify(body)).digest("base64url").slice(0, 32)}"`;
      return { ...body, etag };
    },

    // --- modes -------------------------------------------------------------------------------

    prefs(userId: string): {
      default: Record<SegmentCategory, SkipMode>;
      shows: Record<string, ModeMap>;
    } {
      const { member, shows } = modesOf(userId);
      return {
        default: { ...BUILTIN_MODES, ...member } as Record<SegmentCategory, SkipMode>,
        shows: Object.fromEntries(shows),
      };
    },

    /** Set (or with `null` clear) the listed categories of one scope (`default` or a show id). */
    setPrefs(
      userId: string,
      scope: string,
      patch: Partial<Record<SegmentCategory, SkipMode | null>>,
    ) {
      const t = deps.now();
      immediate(db, (tx) => {
        for (const cat of SEGMENT_CATEGORIES) {
          const mode = patch[cat];
          if (mode === undefined) continue;
          if (mode === null) {
            tx.delete(skipPrefs)
              .where(
                and(
                  eq(skipPrefs.userId, userId),
                  eq(skipPrefs.scope, scope),
                  eq(skipPrefs.category, cat),
                ),
              )
              .run();
          } else {
            tx.insert(skipPrefs)
              .values({ userId, scope, category: cat, mode, updatedAt: t })
              .onConflictDoUpdate({
                target: [skipPrefs.userId, skipPrefs.scope, skipPrefs.category],
                set: { mode, updatedAt: t },
              })
              .run();
          }
        }
      });
    },

    clearShowPrefs(userId: string, showId: string): void {
      db.delete(skipPrefs)
        .where(and(eq(skipPrefs.userId, userId), eq(skipPrefs.scope, showId)))
        .run();
    },

    // --- flags -------------------------------------------------------------------------------

    /** The episode whose current file holds an active segment, or null (gone, suppressed, deleted, stale). */
    episodeOfSegment(segmentId: string): string | null {
      const r = db
        .select({ episodeId: episodes.id })
        .from(mediaSegments)
        .innerJoin(episodes, eq(episodes.fileId, mediaSegments.fileId))
        .where(and(eq(mediaSegments.id, segmentId), eq(mediaSegments.status, "active")))
        .get();
      return r?.episodeId ?? null;
    },

    /**
     * Turn a segment off for this member, or report it (which also hides it for them). Enough
     * distinct reporters suppress it for everyone. Reports stay on this server (Q3).
     */
    flag(
      userId: string,
      segmentId: string,
      kind: SegmentFlagKind,
      reason: SegmentReportReason | undefined,
    ): { suppressed: boolean } {
      const t = deps.now();
      const suppressed = immediate(db, (tx) => {
        tx.insert(segmentFlags)
          .values({
            userId,
            segmentId,
            kind,
            reason: kind === "report" ? (reason ?? null) : null,
            createdAt: t,
          })
          .onConflictDoNothing()
          .run();
        if (kind !== "report") return false;
        const n =
          tx
            .select({ n: sql<number>`count(DISTINCT ${segmentFlags.userId})` })
            .from(segmentFlags)
            .where(and(eq(segmentFlags.segmentId, segmentId), eq(segmentFlags.kind, "report")))
            .get()?.n ?? 0;
        if (n < cfg.reportThreshold) return false;
        tx.update(mediaSegments)
          .set({ status: "suppressed", updatedAt: t })
          .where(and(eq(mediaSegments.id, segmentId), eq(mediaSegments.status, "active")))
          .run();
        return true;
      });
      deps.metrics.skipReports.inc({ kind });
      return { suppressed };
    },

    /** Undo a personal `off`. */
    unflagOff(userId: string, segmentId: string): void {
      db.delete(segmentFlags)
        .where(
          and(
            eq(segmentFlags.userId, userId),
            eq(segmentFlags.segmentId, segmentId),
            eq(segmentFlags.kind, "off"),
          ),
        )
        .run();
    },

    // --- admin -------------------------------------------------------------------------------

    /** Suppressed segments and any with at least one report, newest change first. */
    reported(): ReportedRow[] {
      const rows = db.all<{
        id: string;
        episode_id: string | null;
        episode_title: string | null;
        show_title: string | null;
        start_ms: number;
        end_ms: number;
        category: SegmentCategory;
        source: "sponsorblock" | "ai";
        confidence: number;
        status: "active" | "suppressed";
        updated_at: number;
      }>(
        sql`SELECT s.id, e.id AS episode_id, e.title AS episode_title, i.title AS show_title, s.start_ms, s.end_ms, s.category, s.source, s.confidence, s.status, s.updated_at FROM media_segments s LEFT JOIN episodes e ON e.file_id = s.file_id LEFT JOIN items i ON i.id = e.podcast_item_id WHERE s.status != 'deleted' AND (s.status = 'suppressed' OR EXISTS (SELECT 1 FROM segment_flags f WHERE f.segment_id = s.id AND f.kind = 'report')) ORDER BY s.updated_at DESC, s.id LIMIT 500`,
      );
      const flags = db.all<{ segment_id: string; reason: SegmentReportReason | null; n: number }>(
        sql`SELECT segment_id, reason, count(*) AS n FROM segment_flags WHERE kind = 'report' GROUP BY segment_id, reason`,
      );
      return rows.map((r) => {
        const mine = flags.filter((f) => f.segment_id === r.id);
        const reasons: ReportedRow["reasons"] = {};
        for (const f of mine) if (f.reason) reasons[f.reason] = (reasons[f.reason] ?? 0) + f.n;
        return {
          id: r.id,
          episodeId: r.episode_id,
          episodeTitle: r.episode_title,
          showTitle: r.show_title,
          startMs: r.start_ms,
          endMs: r.end_ms,
          category: r.category,
          source: r.source,
          confidence: r.confidence,
          status: r.status,
          reports: mine.reduce((a, f) => a + f.n, 0),
          reasons,
          updatedAt: r.updated_at,
        };
      });
    },

    /**
     * Put a suppressed segment back for everyone. Its reporters keep it hidden for themselves (their
     * report becomes a personal `off`), and the report count restarts.
     */
    restore(segmentId: string): boolean {
      const t = deps.now();
      return immediate(db, (tx) => {
        const seg = tx.select().from(mediaSegments).where(eq(mediaSegments.id, segmentId)).get();
        if (!seg || seg.status === "deleted") return false;
        const reporters = tx
          .select({ userId: segmentFlags.userId })
          .from(segmentFlags)
          .where(and(eq(segmentFlags.segmentId, segmentId), eq(segmentFlags.kind, "report")))
          .all();
        for (const r of reporters) {
          tx.insert(segmentFlags)
            .values({ userId: r.userId, segmentId, kind: "off", reason: null, createdAt: t })
            .onConflictDoNothing()
            .run();
        }
        tx.delete(segmentFlags)
          .where(and(eq(segmentFlags.segmentId, segmentId), eq(segmentFlags.kind, "report")))
          .run();
        tx.update(mediaSegments)
          .set({ status: "active", updatedAt: t })
          .where(eq(mediaSegments.id, segmentId))
          .run();
        return true;
      });
    },

    /**
     * Delete for everyone. The row stays as a tombstone so a SponsorBlock refresh cannot bring it
     * back (housekeeping purges tombstones after 30 days).
     */
    remove(segmentId: string): boolean {
      const r = db
        .update(mediaSegments)
        .set({ status: "deleted", updatedAt: deps.now() })
        .where(and(eq(mediaSegments.id, segmentId), sql`${mediaSegments.status} != 'deleted'`))
        .run();
      return r.changes > 0;
    },
  };
}

export type SkipService = ReturnType<typeof createSkipService>;
