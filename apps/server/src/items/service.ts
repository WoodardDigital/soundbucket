import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ALBUM_VISIBLE } from "../music/visibility.js";
import { PODCAST_VISIBLE } from "../podcasts/visibility.js";
import { type BookmarkView, toBookmarkView } from "../progress/service.js";
import { ftsQuery } from "./search.js";
import { VISIBLE } from "./visibility.js";

export interface PersonRef {
  id: string;
  name: string;
}

export interface ItemSummary {
  id: string;
  libraryId: string;
  kind: "book";
  title: string;
  subtitle: string | null;
  authors: PersonRef[];
  narrators: PersonRef[];
  series: { id: string; name: string; sequence: string | null }[];
  durationMs: number;
  coverHash: string | null;
  addedAt: number;
  publishYear: number | null;
  progress: {
    positionMs: number;
    durationMs: number;
    isFinished: boolean;
    updatedAt: number;
  } | null;
}

export interface ItemDetail extends ItemSummary {
  description: string | null;
  publishYear: number | null;
  language: string | null;
  isbn: string | null;
  asin: string | null;
  files: {
    id: string;
    idx: number;
    offsetMs: number;
    durationMs: number;
    size: number;
    mime: string | null;
    codec: string | null;
    bitrate: number | null;
    downloadPath: string;
  }[];
  chapters: { idx: number; startMs: number; endMs: number; title: string }[];
  bookmarks: BookmarkView[];
  canDownload: boolean;
}

export const SORTS = ["added", "title", "author", "progress"] as const;
export const STATUSES = ["inprogress", "notstarted", "finished"] as const;

export interface ListQuery {
  /** Libraries the caller may see (already intersected with any `library` filter). */
  libraryIds: string[];
  /** Which item kinds to list. Default `["book"]`: a books query can never return a sermon. */
  kinds?: ("book" | "sermon")[];
  q?: string;
  sort?: (typeof SORTS)[number];
  order?: "asc" | "desc";
  status?: (typeof STATUSES)[number];
  limit: number;
  offset: number;
}

interface BaseRow {
  id: string;
  library_id: string;
  title: string;
  subtitle: string | null;
  duration_ms: number;
  added_at: number;
  cover_hash: string | null;
  publish_year: number | null;
}

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

export function createItemsService(deps: { db: Db }) {
  const { db } = deps;

  function summaries(userId: string, rows: BaseRow[]): ItemSummary[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const people = db.all<{ item_id: string; role: string; id: string; name: string }>(
      sql`SELECT ip.item_id, ip.role, p.id, p.name FROM item_people ip JOIN people p ON p.id = ip.person_id WHERE ip.item_id IN (${list(ids)}) ORDER BY ip.idx`,
    );
    const series = db.all<{ item_id: string; id: string; name: string; sequence: string | null }>(
      sql`SELECT s.item_id, sr.id, sr.name, s.sequence FROM item_series s JOIN series sr ON sr.id = s.series_id WHERE s.item_id IN (${list(ids)}) ORDER BY sr.name`,
    );
    const prog = db.all<{
      target_id: string;
      position_ms: number;
      duration_ms: number;
      is_finished: number;
      client_updated_at: number;
    }>(
      sql`SELECT target_id, position_ms, duration_ms, is_finished, client_updated_at FROM progress WHERE user_id = ${userId} AND target_type = 'book' AND target_id IN (${list(ids)})`,
    );
    const progById = new Map(prog.map((p) => [p.target_id, p]));
    return rows.map((r) => {
      const p = progById.get(r.id);
      return {
        id: r.id,
        libraryId: r.library_id,
        kind: "book" as const,
        title: r.title,
        subtitle: r.subtitle,
        authors: people
          .filter((x) => x.item_id === r.id && x.role === "author")
          .map((x) => ({ id: x.id, name: x.name })),
        narrators: people
          .filter((x) => x.item_id === r.id && x.role === "narrator")
          .map((x) => ({ id: x.id, name: x.name })),
        series: series
          .filter((x) => x.item_id === r.id)
          .map((x) => ({ id: x.id, name: x.name, sequence: x.sequence })),
        durationMs: r.duration_ms,
        coverHash: r.cover_hash,
        addedAt: r.added_at,
        publishYear: r.publish_year,
        progress: p
          ? {
              positionMs: p.position_ms,
              durationMs: p.duration_ms,
              isFinished: p.is_finished === 1,
              updatedAt: p.client_updated_at,
            }
          : null,
      };
    });
  }

  const BASE = sql`items.id, items.library_id, items.title, b.subtitle, items.duration_ms, items.added_at, a.hash AS cover_hash, b.publish_year`;

  return {
    /** Browse and search. `null` for a query that sanitises to nothing is the caller's 400. */
    list(userId: string, q: ListQuery): { items: ItemSummary[]; total: number } {
      if (q.libraryIds.length === 0) return { items: [], total: 0 };
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      const from = match
        ? sql`FROM item_search JOIN items ON items.id = item_search.item_id`
        : sql`FROM items`;
      const joins = sql`JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id LEFT JOIN progress p ON p.user_id = ${userId} AND p.target_type = 'book' AND p.target_id = items.id`;
      const kinds = q.kinds ?? ["book"];
      const where = [
        sql`items.kind IN (${list(kinds)})`,
        sql`items.library_id IN (${list(q.libraryIds)})`,
        VISIBLE,
      ];
      if (match) where.push(sql`item_search MATCH ${match}`);
      if (q.status === "inprogress") where.push(sql`(p.position_ms > 0 AND p.is_finished = 0)`);
      else if (q.status === "notstarted")
        where.push(sql`(p.target_id IS NULL OR p.position_ms = 0)`);
      else if (q.status === "finished") where.push(sql`p.is_finished = 1`);
      const whereSql = sql.join(where, sql` AND `);

      const sort = q.sort ?? (match ? undefined : "added");
      const dirOf = (def: "asc" | "desc") => sql.raw((q.order ?? def).toUpperCase());
      let order: SQL;
      if (!sort) order = sql`bm25(item_search), items.sort_title`;
      else if (sort === "title") order = sql`items.sort_title ${dirOf("asc")}, items.id`;
      else if (sort === "progress") order = sql`p.client_updated_at ${dirOf("desc")}, items.id`;
      else if (sort === "author") {
        order = sql`(SELECT pe.sort_name FROM item_people ip JOIN people pe ON pe.id = ip.person_id WHERE ip.item_id = items.id AND ip.role = 'author' ORDER BY ip.idx LIMIT 1) ${dirOf("asc")}, (SELECT CAST(s.sequence AS REAL) FROM item_series s WHERE s.item_id = items.id ORDER BY s.series_id LIMIT 1), items.sort_title, items.id`;
      } else order = sql`items.added_at ${dirOf("desc")}, items.id`;

      const rows = db.all<BaseRow>(
        sql`SELECT ${BASE} ${from} ${joins} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const total =
        db.get<{ n: number }>(sql`SELECT count(*) AS n ${from} ${joins} WHERE ${whereSql}`)?.n ?? 0;
      return { items: summaries(userId, rows), total };
    },

    get(
      userId: string,
      libraryIds: string[],
      id: string,
      canDownload: (libraryId: string) => boolean,
    ): ItemDetail | null {
      if (libraryIds.length === 0) return null;
      const row = db.get<
        BaseRow & {
          description: string | null;
          publish_year: number | null;
          language: string | null;
          isbn: string | null;
          asin: string | null;
        }
      >(
        sql`SELECT ${BASE}, b.description, b.language, b.isbn, b.asin FROM items JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id WHERE items.id = ${id} AND items.kind = 'book' AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      if (!row) return null;
      const [summary] = summaries(userId, [row]);
      if (!summary) return null;
      const fileRows = db.all<{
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
      const chapterRows = db.all<{ idx: number; start_ms: number; end_ms: number; title: string }>(
        sql`SELECT idx, start_ms, end_ms, title FROM chapters WHERE item_id = ${id} ORDER BY idx`,
      );
      const bm = db.all<{
        id: string;
        user_id: string;
        book_item_id: string;
        position_ms: number;
        note: string;
        created_at: number;
        updated_at: number;
        deleted_at: number | null;
      }>(
        sql`SELECT * FROM bookmarks WHERE user_id = ${userId} AND book_item_id = ${id} AND deleted_at IS NULL ORDER BY position_ms, created_at`,
      );
      return {
        ...summary,
        description: row.description,
        publishYear: row.publish_year,
        language: row.language,
        isbn: row.isbn,
        asin: row.asin,
        files: fileRows.map((f) => ({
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
        chapters: chapterRows.map((c) => ({
          idx: c.idx,
          startMs: c.start_ms,
          endMs: c.end_ms,
          title: c.title,
        })),
        bookmarks: bm.map((b) =>
          toBookmarkView({
            id: b.id,
            userId: b.user_id,
            bookItemId: b.book_item_id,
            positionMs: b.position_ms,
            note: b.note,
            createdAt: b.created_at,
            updatedAt: b.updated_at,
            deletedAt: b.deleted_at,
          }),
        ),
        canDownload: canDownload(summary.libraryId),
      };
    },

    home(
      userId: string,
      libraryIds: string[],
      limits: { continueListening?: number; recentlyAdded?: number } = {},
    ): { continueListening: ItemSummary[]; recentlyAdded: ItemSummary[] } {
      if (libraryIds.length === 0) return { continueListening: [], recentlyAdded: [] };
      const inLibs = sql`items.kind = 'book' AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`;
      const cont = db.all<BaseRow>(
        sql`SELECT ${BASE} FROM items JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id JOIN progress p ON p.user_id = ${userId} AND p.target_type = 'book' AND p.target_id = items.id WHERE ${inLibs} AND p.position_ms > 0 AND p.is_finished = 0 ORDER BY p.client_updated_at DESC LIMIT ${limits.continueListening ?? 12}`,
      );
      const recent = db.all<BaseRow>(
        sql`SELECT ${BASE} FROM items JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id WHERE ${inLibs} ORDER BY items.added_at DESC, items.id LIMIT ${limits.recentlyAdded ?? 20}`,
      );
      return {
        continueListening: summaries(userId, cont),
        recentlyAdded: summaries(userId, recent),
      };
    },

    /** Visible books among `ids` inside `libraryIds`, in `ids` order (pinned Home tiles). */
    summariesByIds(userId: string, libraryIds: string[], ids: string[]): ItemSummary[] {
      if (libraryIds.length === 0 || ids.length === 0) return [];
      const rows = db.all<BaseRow>(
        sql`SELECT ${BASE} FROM items JOIN books b ON b.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id WHERE items.kind = 'book' AND items.library_id IN (${list(libraryIds)}) AND items.id IN (${list(ids)}) AND ${VISIBLE}`,
      );
      return summaries(userId, rows);
    },

    /**
     * Visible item ids among `libraryIds` (used to scope progress listings). With `among`, only
     * those ids are checked (in chunks), so a sync pull does not read every item.
     */
    visibleIds(libraryIds: string[], among?: string[]): Set<string> {
      if (libraryIds.length === 0) return new Set();
      if (among) {
        const out = new Set<string>();
        for (let i = 0; i < among.length; i += 400) {
          for (const r of db.all<{ id: string }>(
            sql`SELECT items.id FROM items WHERE items.id IN (${list(among.slice(i, i + 400))}) AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
          ))
            out.add(r.id);
        }
        return out;
      }
      return new Set(
        db
          .all<{ id: string }>(
            sql`SELECT items.id FROM items WHERE items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
          )
          .map((r) => r.id),
      );
    },

    /** Library and duration of a visible item the caller can reach, else null. */
    visibleItem(
      libraryIds: string[],
      id: string,
    ): { id: string; libraryId: string; durationMs: number } | null {
      if (libraryIds.length === 0) return null;
      const r = db.get<{ id: string; library_id: string; duration_ms: number }>(
        sql`SELECT items.id, items.library_id, items.duration_ms FROM items WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      return r ? { id: r.id, libraryId: r.library_id, durationMs: r.duration_ms } : null;
    },

    /** Cover art hash of a visible item, or null. */
    coverHash(libraryIds: string[], id: string): { found: boolean; hash: string | null } {
      if (libraryIds.length === 0) return { found: false, hash: null };
      const r = db.get<{ hash: string | null }>(
        sql`SELECT a.hash AS hash FROM items LEFT JOIN art a ON a.id = items.cover_art_id WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      return r ? { found: true, hash: r.hash } : { found: false, hash: null };
    },

    /** Files of a visible item with their bucket keys (server-internal, never sent to clients). */
    streamFiles(libraryIds: string[], id: string) {
      if (libraryIds.length === 0) return null;
      const it = db.get<{ library_id: string }>(
        sql`SELECT items.library_id FROM items WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      if (!it) return null;
      const files = db.all<{
        id: string;
        key: string;
        idx: number;
        offset_ms: number;
        duration_ms: number | null;
        mime: string | null;
      }>(
        sql`SELECT f.id, f.key, bf.idx, bf.offset_ms, f.duration_ms, f.mime FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = ${id} ORDER BY bf.idx`,
      );
      return {
        libraryId: it.library_id,
        files: files.map((f) => ({
          id: f.id,
          key: f.key,
          idx: f.idx,
          offsetMs: f.offset_ms,
          durationMs: f.duration_ms ?? 0,
          mime: f.mime ?? "application/octet-stream",
        })),
      };
    },

    downloadFile(libraryIds: string[], itemId: string, fileId: string) {
      if (libraryIds.length === 0) return null;
      const r = db.get<{
        library_id: string;
        id: string;
        key: string;
        size: number;
        etag: string | null;
        mime: string | null;
      }>(
        sql`SELECT items.library_id, f.id, f.key, f.size, f.etag, f.mime FROM items JOIN book_files bf ON bf.item_id = items.id JOIN files f ON f.id = bf.file_id WHERE items.id = ${itemId} AND f.id = ${fileId} AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      if (!r) return null;
      return {
        libraryId: r.library_id,
        id: r.id,
        key: r.key,
        size: r.size,
        etag: r.etag,
        mime: r.mime ?? "application/octet-stream",
      };
    },

    itemCounts(libraryIds: string[]): Map<string, number> {
      const out = new Map<string, number>();
      if (libraryIds.length === 0) return out;
      for (const r of db.all<{ library_id: string; n: number }>(
        sql`SELECT items.library_id, count(*) AS n FROM items WHERE items.library_id IN (${list(libraryIds)}) AND ${VISIBLE} GROUP BY items.library_id`,
      )) {
        out.set(r.library_id, r.n);
      }
      return out;
    },

    /** For the `sb_items` / `sb_files_missing` gauges. */
    libraryStats(): { library: string; kind: string; items: number; missingFiles: number }[] {
      return db
        .all<{ library: string; kind: string; items: number; missing: number }>(
          sql`SELECT l.id AS library, l.kind AS kind, ((SELECT count(*) FROM items WHERE items.library_id = l.id AND ${VISIBLE}) + (SELECT count(*) FROM items WHERE items.library_id = l.id AND ${ALBUM_VISIBLE}) + (SELECT count(*) FROM items WHERE items.library_id = l.id AND ${PODCAST_VISIBLE})) AS items, (SELECT count(*) FROM files WHERE files.library_id = l.id AND files.missing_since IS NOT NULL) AS missing FROM libraries l`,
        )
        .map((r) => ({
          library: r.library,
          // The metric's `kind` is the item kind: a music library holds albums.
          kind: r.kind === "music" ? "album" : r.kind,
          items: r.items,
          missingFiles: r.missing,
        }));
    },
  };
}

export type ItemsService = ReturnType<typeof createItemsService>;
