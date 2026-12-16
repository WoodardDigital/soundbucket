import type { SermonDetail, SermonFacets, SermonProgress, SermonSummary } from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ftsQuery } from "../items/search.js";
import { VISIBLE } from "../items/visibility.js";

export interface SermonListQuery {
  /** Sermons libraries the caller may see (use `sermonLibraries` to narrow an accessible set). */
  libraryIds: string[];
  preacher?: string;
  series?: string;
  q?: string;
  status?: "all" | "unplayed" | "inprogress" | "played";
  /** `recent`: most recently listened first (Continue Listening); not exposed over HTTP. */
  sort?: "newest" | "oldest" | "title" | "recent";
  limit: number;
  offset: number;
}

interface Row {
  id: string;
  library_id: string;
  title: string;
  preached_on: string | null;
  duration_ms: number;
  added_at: number;
  hash: string | null;
  preacher_id: string | null;
  preacher_name: string | null;
  series_id: string | null;
  series_name: string | null;
  series_seq: string | null;
  p_position: number | null;
  p_duration: number | null;
  p_finished: number | null;
  p_updated: number | null;
}

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

const SELECT = sql`SELECT items.id, items.library_id, items.title, b.preached_on, items.duration_ms, items.added_at, a.hash,
  (SELECT pe.id FROM item_people ip JOIN people pe ON pe.id = ip.person_id WHERE ip.item_id = items.id AND ip.role = 'author' ORDER BY ip.idx LIMIT 1) AS preacher_id,
  (SELECT pe.name FROM item_people ip JOIN people pe ON pe.id = ip.person_id WHERE ip.item_id = items.id AND ip.role = 'author' ORDER BY ip.idx LIMIT 1) AS preacher_name,
  (SELECT sr.id FROM item_series s JOIN series sr ON sr.id = s.series_id WHERE s.item_id = items.id ORDER BY sr.name LIMIT 1) AS series_id,
  (SELECT sr.name FROM item_series s JOIN series sr ON sr.id = s.series_id WHERE s.item_id = items.id ORDER BY sr.name LIMIT 1) AS series_name,
  (SELECT s.sequence FROM item_series s JOIN series sr ON sr.id = s.series_id WHERE s.item_id = items.id ORDER BY sr.name LIMIT 1) AS series_seq,
  p.position_ms AS p_position, p.duration_ms AS p_duration, p.is_finished AS p_finished, p.client_updated_at AS p_updated`;

const JOINS = (userId: string) =>
  sql`JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id LEFT JOIN progress p ON p.user_id = ${userId} AND p.target_type = 'book' AND p.target_id = items.id`;

/** Items of sermons libraries (the caller's), visible, nothing else. */
const scope = (ids: string[]) => [
  sql`items.kind = 'book'`,
  sql`items.library_id IN (${list(ids)})`,
  sql`items.library_id IN (SELECT id FROM libraries WHERE book_layout = 'sermons')`,
  VISIBLE,
];

const authorOf = (personId: string) =>
  sql`EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.role = 'author' AND ip.idx = 0 AND ip.person_id = ${personId})`;

function toSummary(r: Row): SermonSummary {
  const seq = r.series_seq === null ? Number.NaN : Number(r.series_seq);
  return {
    id: r.id,
    libraryId: r.library_id,
    title: r.title,
    preacher:
      r.preacher_id && r.preacher_name ? { id: r.preacher_id, name: r.preacher_name } : null,
    series:
      r.series_id && r.series_name
        ? {
            id: r.series_id,
            name: r.series_name,
            position: Number.isFinite(seq) && r.series_seq?.trim() !== "" ? seq : null,
          }
        : null,
    preachedOn: r.preached_on,
    durationMs: r.duration_ms > 0 ? r.duration_ms : null,
    coverUrl: r.hash ? `/api/items/${r.id}/cover?v=${r.hash}` : null,
    coverHash: r.hash,
    progress:
      r.p_position === null
        ? null
        : {
            positionMs: r.p_position,
            durationMs: r.p_duration ?? 0,
            played: r.p_finished === 1,
            updatedAt: r.p_updated ?? 0,
          },
    addedAt: r.added_at,
  };
}

export function createSermonsService(deps: { db: Db }) {
  const { db } = deps;

  return {
    /** The ids among `libraryIds` that are sermons libraries. */
    sermonLibraries(libraryIds: string[]): string[] {
      if (libraryIds.length === 0) return [];
      return db
        .all<{ id: string }>(
          sql`SELECT id FROM libraries WHERE kind = 'book' AND book_layout = 'sermons' AND id IN (${list(libraryIds)})`,
        )
        .map((r) => r.id);
    },

    /** Is `id` an item of a sermons library (whoever may see it)? */
    isSermon(id: string): boolean {
      return (
        db.get<{ n: number }>(
          sql`SELECT 1 AS n FROM items JOIN libraries l ON l.id = items.library_id WHERE items.id = ${id} AND l.book_layout = 'sermons'`,
        ) !== undefined
      );
    },

    /** Browse and search. The caller validates `q` (`ftsQuery(q) === null` is its 400). */
    list(userId: string, q: SermonListQuery): { items: SermonSummary[]; total: number } {
      if (q.libraryIds.length === 0) return { items: [], total: 0 };
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      const from = match
        ? sql`FROM item_search JOIN items ON items.id = item_search.item_id`
        : sql`FROM items`;
      const where = scope(q.libraryIds);
      if (match) where.push(sql`item_search MATCH ${match}`);
      if (q.preacher) where.push(authorOf(q.preacher));
      if (q.series) {
        where.push(
          sql`EXISTS (SELECT 1 FROM item_series s WHERE s.item_id = items.id AND s.series_id = ${q.series})`,
        );
      }
      if (q.status === "played") where.push(sql`p.is_finished = 1`);
      else if (q.status === "inprogress")
        where.push(sql`(p.position_ms > 0 AND p.is_finished = 0)`);
      else if (q.status === "unplayed") {
        where.push(sql`(p.target_id IS NULL OR (p.is_finished = 0 AND p.position_ms = 0))`);
      }
      const whereSql = sql.join(where, sql` AND `);
      const sort = q.sort ?? "newest";
      let order: SQL;
      if (sort === "title") order = sql`items.sort_title, items.id`;
      else if (sort === "recent") order = sql`p.client_updated_at DESC, items.id`;
      else if (sort === "oldest") {
        order = sql`(b.preached_on IS NULL), b.preached_on ASC, items.added_at ASC, items.id`;
      } else {
        order = sql`(b.preached_on IS NULL), b.preached_on DESC, items.added_at DESC, items.id`;
      }
      const joins = JOINS(userId);
      const rows = db.all<Row>(
        sql`${SELECT} ${from} ${joins} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const total =
        db.get<{ n: number }>(sql`SELECT count(*) AS n ${from} ${joins} WHERE ${whereSql}`)?.n ?? 0;
      return { items: rows.map(toSummary), total };
    },

    /**
     * Preachers and series of the caller's sermons libraries. Independent of any text, status or
     * preacher/series filter, except that `preacher` narrows the series list.
     */
    facets(libraryIds: string[], preacher?: string): SermonFacets {
      if (libraryIds.length === 0) return { preachers: [], series: [] };
      const base = sql.join(scope(libraryIds), sql` AND `);
      const author = sql`JOIN item_people ip ON ip.item_id = items.id AND ip.role = 'author' AND ip.idx = 0 JOIN people pe ON pe.id = ip.person_id`;
      const preachers = db
        .all<{ id: string; name: string; n: number }>(
          sql`SELECT pe.id, pe.name, count(*) AS n FROM items ${author} WHERE ${base} GROUP BY pe.id ORDER BY pe.sort_name COLLATE NOCASE, pe.name COLLATE NOCASE, pe.id`,
        )
        .map((r) => ({ id: r.id, name: r.name, count: r.n }));
      const bySeries = new Map<
        string,
        { id: string; name: string; count: number; by: Map<string | null, number> }
      >();
      const seriesRows = db.all<{
        id: string;
        name: string;
        preacher_id: string | null;
        n: number;
      }>(
        sql`SELECT sr.id, sr.name, ip.person_id AS preacher_id, count(*) AS n FROM items JOIN item_series s ON s.item_id = items.id JOIN series sr ON sr.id = s.series_id LEFT JOIN item_people ip ON ip.item_id = items.id AND ip.role = 'author' AND ip.idx = 0 WHERE ${base} ${preacher ? sql`AND ip.person_id = ${preacher}` : sql``} GROUP BY sr.id, ip.person_id`,
      );
      for (const r of seriesRows) {
        const e = bySeries.get(r.id) ?? {
          id: r.id,
          name: r.name,
          count: 0,
          by: new Map<string | null, number>(),
        };
        e.count += r.n;
        e.by.set(r.preacher_id, (e.by.get(r.preacher_id) ?? 0) + r.n);
        bySeries.set(r.id, e);
      }
      const series = [...bySeries.values()]
        .map((e) => {
          let top: string | null = null;
          let best = -1;
          for (const [pid, n] of e.by) {
            if (n > best) {
              best = n;
              top = pid;
            }
          }
          return { id: e.id, name: e.name, preacherId: top, count: e.count };
        })
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      return { preachers, series };
    },

    get(
      userId: string,
      libraryIds: string[],
      id: string,
      canDownload: (libraryId: string) => boolean,
    ): SermonDetail | null {
      if (libraryIds.length === 0) return null;
      const where = sql.join([...scope(libraryIds), sql`items.id = ${id}`], sql` AND `);
      const row = db.get<Row>(sql`${SELECT} FROM items ${JOINS(userId)} WHERE ${where}`);
      if (!row) return null;
      const files = db.all<{
        id: string;
        idx: number;
        offset_ms: number;
        duration_ms: number | null;
        size: number;
        mime: string | null;
        codec: string | null;
        bitrate: number | null;
      }>(
        sql`SELECT f.id, bf.idx, bf.offset_ms, f.duration_ms, f.size, f.mime, f.codec, f.bitrate FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = ${id} ORDER BY bf.idx`,
      );
      const summary = toSummary(row);
      return {
        ...summary,
        canDownload: canDownload(summary.libraryId),
        files: files.map((f) => ({
          id: f.id,
          idx: f.idx,
          offsetMs: f.offset_ms,
          durationMs: f.duration_ms ?? 0,
          size: f.size,
          mime: f.mime,
          codec: f.codec,
          bitrate: f.bitrate,
          downloadPath: `/api/items/${id}/files/${f.id}/download`,
        })),
      };
    },

    /** Visible sermons among `ids` inside the caller's sermons libraries (pinned Home tiles). */
    byIds(userId: string, libraryIds: string[], ids: string[]): SermonSummary[] {
      if (libraryIds.length === 0 || ids.length === 0) return [];
      const where = sql.join([...scope(libraryIds), sql`items.id IN (${list(ids)})`], sql` AND `);
      return db.all<Row>(sql`${SELECT} FROM items ${JOINS(userId)} WHERE ${where}`).map(toSummary);
    },
  };
}

export type SermonsService = ReturnType<typeof createSermonsService>;

export const progressOf = (p: {
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  clientUpdatedAt: number;
}): SermonProgress => ({
  positionMs: p.positionMs,
  durationMs: p.durationMs,
  played: p.isFinished,
  updatedAt: p.clientUpdatedAt,
});
