import {
  type AlbumDetail,
  type AlbumSummary,
  type AlbumType,
  type ArtistDetail,
  type ArtistRef,
  type ArtistSummary,
  GENRE_TRACK_IDS_MAX,
  type GenreDetail,
  type GenreRef,
  type GenreSummary,
  type TrackSummary,
} from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import { changeMark, type Db } from "../db/client.js";
import { ftsQuery } from "../items/search.js";
import { ALBUM_VISIBLE, TRACK_VISIBLE } from "./visibility.js";

/** What the caller may reach: libraries (already intersected with any filter) and download grants. */
export interface MusicScope {
  libraryIds: string[];
  canDownload: (libraryId: string) => boolean;
}

export interface PageQuery {
  q?: string;
  limit: number;
  offset: number;
}

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );
const dir = (order: "asc" | "desc" | undefined, def: "asc" | "desc") =>
  sql.raw((order ?? def).toUpperCase());

interface AlbumRow {
  id: string;
  library_id: string;
  title: string;
  added_at: number;
  cover_hash: string | null;
  year: number | null;
  type: AlbumType | null;
  compilation: number;
  artist_id: string;
  artist_name: string;
  track_count: number;
  duration_ms: number;
  size_bytes: number;
  disc_count: number;
}

const ALBUM_COLS = sql`items.id, items.library_id, items.title, items.added_at, a.hash AS cover_hash, al.year, al.type, al.compilation, ar.id AS artist_id, ar.name AS artist_name,
  (SELECT count(*) FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = items.id AND ${TRACK_VISIBLE}) AS track_count,
  (SELECT coalesce(sum(t.duration_ms), 0) FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = items.id AND ${TRACK_VISIBLE}) AS duration_ms,
  (SELECT coalesce(sum(tf.size), 0) FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = items.id AND ${TRACK_VISIBLE}) AS size_bytes,
  (SELECT count(DISTINCT t.disc) FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = items.id AND ${TRACK_VISIBLE}) AS disc_count`;
const ALBUM_JOINS = sql`JOIN albums al ON al.item_id = items.id JOIN artists ar ON ar.id = al.album_artist_id LEFT JOIN art a ON a.id = items.cover_art_id`;

const toAlbum = (r: AlbumRow): AlbumSummary => ({
  kind: "album",
  id: r.id,
  libraryId: r.library_id,
  title: r.title,
  albumArtist: { id: r.artist_id, name: r.artist_name },
  year: r.year,
  type: r.type ?? (r.compilation ? "compilation" : "album"),
  trackCount: r.track_count,
  durationMs: r.duration_ms,
  coverHash: r.cover_hash,
  addedAt: r.added_at,
});

interface TrackRow {
  id: string;
  album_item_id: string;
  library_id: string;
  disc: number;
  number: number | null;
  title: string;
  duration_ms: number;
  size: number;
  mime: string | null;
  album_title: string;
  cover_hash: string | null;
  aa_id: string;
  aa_name: string;
}

const TRACK_COLS = sql`t.id, t.album_item_id, t.library_id, t.disc, t.number, t.title, t.duration_ms, tf.size, tf.mime, i.title AS album_title, a.hash AS cover_hash, ar.id AS aa_id, ar.name AS aa_name`;
const TRACK_FROM = sql`FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id LEFT JOIN art a ON a.id = i.cover_art_id`;
const TRACK_FROM_BY_ARTIST = sql`FROM tracks t INDEXED BY tracks_library_first_artist_idx JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id LEFT JOIN art a ON a.id = i.cover_art_id`;

/** How long a list count may be reused while the database is unchanged. */
export const COUNT_CACHE_MS = 60_000;
const COUNT_CACHE_MAX = 500;

export function createMusicService(deps: { db: Db; now?: () => number }) {
  const { db } = deps;
  const now = deps.now ?? Date.now;

  /**
   * Songs' `total` is a count over the whole library (tens of ms at 50k tracks) that infinite scroll
   * asks for on every page. Reuse it per scope and search for up to a minute, but only while the
   * database is unchanged: `total_changes()` moves on any write by this connection (scans included)
   * and `data_version` on a commit by another connection, so a count is never stale.
   */
  const counts = new Map<string, { n: number; mark: string; at: number }>();
  function cachedCount(key: string, run: () => number): number {
    const mark = changeMark(db);
    const t = now();
    const hit = counts.get(key);
    if (hit && hit.mark === mark && t - hit.at < COUNT_CACHE_MS) return hit.n;
    const n = run();
    if (counts.size >= COUNT_CACHE_MAX) counts.clear();
    counts.set(key, { n, mark, at: t });
    return n;
  }

  function albumsOf(rows: AlbumRow[]): AlbumSummary[] {
    return rows.map(toAlbum);
  }

  function tracksOf(scope: MusicScope, rows: TrackRow[]): TrackSummary[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const arts = db.all<{ track_id: string; id: string; name: string }>(
      sql`SELECT ta.track_id, a.id, a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id IN (${list(ids)}) ORDER BY ta.idx`,
    );
    const by = new Map<string, ArtistRef[]>();
    for (const a of arts) {
      const l = by.get(a.track_id);
      const ref = { id: a.id, name: a.name };
      if (l) l.push(ref);
      else by.set(a.track_id, [ref]);
    }
    const gens = db.all<{ track_id: string; id: string; name: string }>(
      sql`SELECT tg.track_id, g.id, g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id WHERE tg.track_id IN (${list(ids)}) ORDER BY tg.idx`,
    );
    const genresBy = new Map<string, GenreRef[]>();
    for (const g of gens) {
      const l = genresBy.get(g.track_id);
      const ref = { id: g.id, name: g.name };
      if (l) l.push(ref);
      else genresBy.set(g.track_id, [ref]);
    }
    return rows.map((r) => ({
      id: r.id,
      albumId: r.album_item_id,
      albumTitle: r.album_title,
      libraryId: r.library_id,
      disc: r.disc,
      number: r.number,
      title: r.title,
      artists: by.get(r.id) ?? [{ id: r.aa_id, name: r.aa_name }],
      albumArtist: { id: r.aa_id, name: r.aa_name },
      durationMs: r.duration_ms,
      size: r.size,
      mime: r.mime ?? "application/octet-stream",
      coverHash: r.cover_hash,
      canDownload: scope.canDownload(r.library_id),
      genres: genresBy.get(r.id) ?? [],
    }));
  }

  /** Visible tracks in genre `id` (a track listed twice cannot happen: one row per track and genre). */
  const inGenre = (id: string) =>
    sql`t.id IN (SELECT tg.track_id FROM track_genres tg WHERE tg.genre_id = ${id})`;
  const GENRE_TRACK_ORDER = sql`ar.sort_name, i.sort_title, t.disc, (t.number IS NULL), t.number, t.id`;

  /** Genre summaries (with visible album and track counts) for `where` on `g`; empty genres are left out. */
  function genreRows(scope: MusicScope, where: SQL): GenreSummary[] {
    if (scope.libraryIds.length === 0) return [];
    return db
      .all<{ id: string; library_id: string; name: string; albums: number; tracks: number }>(
        sql`SELECT g.id, g.library_id, g.name, count(DISTINCT t.album_item_id) AS albums, count(*) AS tracks
          FROM genres g JOIN track_genres tg ON tg.genre_id = g.id JOIN tracks t ON t.id = tg.track_id JOIN files tf ON tf.id = t.file_id
          WHERE g.library_id IN (${list(scope.libraryIds)}) AND ${where} AND ${TRACK_VISIBLE}
          GROUP BY g.id ORDER BY g.norm_name, g.id`,
      )
      .map((r) => ({
        id: r.id,
        libraryId: r.library_id,
        name: r.name,
        albumCount: r.albums,
        trackCount: r.tracks,
      }));
  }

  const trackScope = (scope: MusicScope) =>
    sql`t.library_id IN (${list(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;
  /**
   * For `t.id IN (...)` lookups: the unary `+` keeps the planner (no ANALYZE statistics) from
   * scanning the whole library through a `(library_id, ...)` index once the list has ~50 ids.
   */
  const trackScopeById = (scope: MusicScope) =>
    sql`+t.library_id IN (${list(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;

  /** Visible tracks of an album in play order. */
  function albumTracks(scope: MusicScope, albumId: string): TrackSummary[] {
    const rows = db.all<TrackRow>(
      sql`SELECT ${TRACK_COLS} ${TRACK_FROM} WHERE t.album_item_id = ${albumId} AND ${trackScope(scope)} ORDER BY t.disc, (t.number IS NULL), t.number, t.title, t.id`,
    );
    return tracksOf(scope, rows);
  }

  return {
    listAlbums(
      scope: MusicScope,
      q: PageQuery & {
        artist?: string;
        /** Inclusive release-year range (albums without a year never match). */
        yearFrom?: number;
        yearTo?: number;
        sort?: "added" | "title" | "artist" | "year";
        order?: "asc" | "desc";
      },
    ): { albums: AlbumSummary[]; total: number } {
      if (scope.libraryIds.length === 0) return { albums: [], total: 0 };
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      const from = match
        ? sql`FROM music_search JOIN items ON items.id = music_search.entity_id`
        : sql`FROM items`;
      const where = [sql`items.library_id IN (${list(scope.libraryIds)})`, ALBUM_VISIBLE];
      if (match)
        where.push(sql`music_search MATCH ${match}`, sql`music_search.entity_type = 'album'`);
      if (q.artist) where.push(sql`al.album_artist_id = ${q.artist}`);
      if (q.yearFrom !== undefined) where.push(sql`al.year >= ${q.yearFrom}`);
      if (q.yearTo !== undefined) where.push(sql`al.year <= ${q.yearTo}`);
      const whereSql = sql.join(where, sql` AND `);
      const sort = q.sort ?? (match ? undefined : "added");
      let order: SQL;
      if (!sort) order = sql`bm25(music_search), items.sort_title, items.id`;
      else if (sort === "title") order = sql`items.sort_title ${dir(q.order, "asc")}, items.id`;
      else if (sort === "artist")
        order = sql`ar.sort_name ${dir(q.order, "asc")}, al.year, items.sort_title, items.id`;
      else if (sort === "year")
        order = sql`(al.year IS NULL), al.year ${dir(q.order, "desc")}, items.sort_title, items.id`;
      else order = sql`items.added_at ${dir(q.order, "desc")}, items.id`;
      const rows = db.all<AlbumRow>(
        sql`SELECT ${ALBUM_COLS} ${from} ${ALBUM_JOINS} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const total =
        db.get<{ n: number }>(
          sql`SELECT count(*) AS n ${from} JOIN albums al ON al.item_id = items.id WHERE ${whereSql}`,
        )?.n ?? 0;
      return { albums: albumsOf(rows), total };
    },

    getAlbum(scope: MusicScope, id: string): AlbumDetail | null {
      if (scope.libraryIds.length === 0) return null;
      const row = db.get<AlbumRow>(
        sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE items.id = ${id} AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE}`,
      );
      if (!row) return null;
      return {
        ...toAlbum(row),
        discCount: row.disc_count,
        sizeBytes: row.size_bytes,
        canDownload: scope.canDownload(row.library_id),
        genres: db
          .all<{ id: string; name: string }>(
            sql`SELECT g.id, g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id JOIN tracks t ON t.id = tg.track_id JOIN files tf ON tf.id = t.file_id
              WHERE t.album_item_id = ${id} AND ${TRACK_VISIBLE} GROUP BY g.id ORDER BY count(*) DESC, g.norm_name`,
          )
          .map((g) => ({ id: g.id, name: g.name })),
        tracks: albumTracks(scope, id),
      };
    },

    /** Genres of the reachable libraries with visible album and track counts, by name. */
    listGenres(scope: MusicScope): GenreSummary[] {
      return genreRows(scope, sql`1 = 1`);
    },

    /** Genres whose name contains `needle` (already free of `%` and `_`), for music search. */
    searchGenres(scope: MusicScope, needle: string, limit: number): GenreSummary[] {
      return genreRows(scope, sql`g.norm_name LIKE ${`%${needle}%`}`).slice(0, limit);
    },

    /** The genre, its albums and one page of its tracks; null when it is unreachable or has no visible track. */
    getGenre(
      scope: MusicScope,
      id: string,
      page: { limit: number; offset: number },
    ): GenreDetail | null {
      const [genre] = genreRows(scope, sql`g.id = ${id}`);
      if (!genre) return null;
      const albumRows = db.all<AlbumRow>(
        sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE}
          AND EXISTS (SELECT 1 FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN track_genres tg ON tg.track_id = t.id WHERE t.album_item_id = items.id AND tg.genre_id = ${id} AND ${TRACK_VISIBLE})
          ORDER BY ar.sort_name, items.sort_title, items.id`,
      );
      const rows = db.all<TrackRow>(
        sql`SELECT ${TRACK_COLS} ${TRACK_FROM} WHERE ${trackScope(scope)} AND ${inGenre(id)} ORDER BY ${GENRE_TRACK_ORDER} LIMIT ${page.limit} OFFSET ${page.offset}`,
      );
      return {
        genre,
        albums: albumsOf(albumRows),
        tracks: tracksOf(scope, rows),
        total: genre.trackCount,
      };
    },

    /** Up to `GENRE_TRACK_IDS_MAX` visible track ids of a reachable genre in play order (null: not reachable). */
    genreTrackIds(scope: MusicScope, id: string): { trackIds: string[]; total: number } | null {
      const [genre] = genreRows(scope, sql`g.id = ${id}`);
      if (!genre) return null;
      const ids = db
        .all<{ id: string }>(
          sql`SELECT t.id ${TRACK_FROM} WHERE ${trackScope(scope)} AND ${inGenre(id)} ORDER BY ${GENRE_TRACK_ORDER} LIMIT ${GENRE_TRACK_IDS_MAX}`,
        )
        .map((r) => r.id);
      return { trackIds: ids, total: genre.trackCount };
    },

    /** Visible track ids of a visible album, in play order (null when the album is not reachable). */
    albumTrackIds(scope: MusicScope, albumId: string): string[] | null {
      if (scope.libraryIds.length === 0) return null;
      const ok = db.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM items WHERE items.id = ${albumId} AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE}`,
      );
      if (!ok || ok.n === 0) return null;
      return db
        .all<{ id: string }>(
          sql`SELECT t.id FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.album_item_id = ${albumId} AND ${trackScope(scope)} ORDER BY t.disc, (t.number IS NULL), t.number, t.title, t.id`,
        )
        .map((r) => r.id);
    },

    listArtists(scope: MusicScope, q: PageQuery): { artists: ArtistSummary[]; total: number } {
      if (scope.libraryIds.length === 0) return { artists: [], total: 0 };
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      const from = match
        ? sql`FROM music_search JOIN artists ON artists.id = music_search.entity_id`
        : sql`FROM artists`;
      const where = [
        sql`artists.library_id IN (${list(scope.libraryIds)})`,
        sql`(EXISTS (SELECT 1 FROM albums al JOIN items ON items.id = al.item_id WHERE al.album_artist_id = artists.id AND ${ALBUM_VISIBLE}) OR EXISTS (SELECT 1 FROM track_artists ta JOIN tracks t ON t.id = ta.track_id JOIN files tf ON tf.id = t.file_id WHERE ta.artist_id = artists.id AND ${TRACK_VISIBLE}))`,
      ];
      if (match)
        where.push(sql`music_search MATCH ${match}`, sql`music_search.entity_type = 'artist'`);
      const whereSql = sql.join(where, sql` AND `);
      const order = match
        ? sql`bm25(music_search), artists.sort_name`
        : sql`artists.sort_name, artists.id`;
      const rows = db.all<{ id: string; library_id: string; name: string }>(
        sql`SELECT artists.id, artists.library_id, artists.name ${from} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const total =
        db.get<{ n: number }>(sql`SELECT count(*) AS n ${from} WHERE ${whereSql}`)?.n ?? 0;
      return { artists: this.artistSummaries(scope, rows), total };
    },

    artistSummaries(
      scope: MusicScope,
      rows: { id: string; library_id: string; name: string }[],
    ): ArtistSummary[] {
      if (rows.length === 0) return [];
      const ids = list(rows.map((r) => r.id));
      const albums = new Map(
        db
          .all<{ id: string; n: number }>(
            sql`SELECT al.album_artist_id AS id, count(*) AS n FROM albums al JOIN items ON items.id = al.item_id WHERE al.album_artist_id IN (${ids}) AND ${ALBUM_VISIBLE} GROUP BY al.album_artist_id`,
          )
          .map((r) => [r.id, r.n]),
      );
      const tracks = new Map(
        db
          .all<{ id: string; n: number }>(
            sql`SELECT ta.artist_id AS id, count(*) AS n FROM track_artists ta JOIN tracks t ON t.id = ta.track_id JOIN files tf ON tf.id = t.file_id WHERE ta.artist_id IN (${ids}) AND ${TRACK_VISIBLE} GROUP BY ta.artist_id`,
          )
          .map((r) => [r.id, r.n]),
      );
      // One query for the whole page: the best visible album with art per artist. Own albums
      // (prio 0) beat albums the artist only appears on (prio 1); newest year first, NULL last.
      const libs = list(scope.libraryIds);
      const covers = new Map(
        db
          .all<{ artist_id: string; album_id: string; hash: string }>(
            sql`SELECT artist_id, album_id, hash FROM (
              SELECT c.artist_id, c.album_id, c.hash, row_number() OVER (PARTITION BY c.artist_id ORDER BY c.prio, (c.year IS NULL), c.year DESC, c.sort_title, c.album_id) AS rn FROM (
                SELECT al.album_artist_id AS artist_id, items.id AS album_id, a.hash AS hash, al.year AS year, items.sort_title AS sort_title, 0 AS prio
                FROM albums al JOIN items ON items.id = al.item_id JOIN art a ON a.id = items.cover_art_id
                WHERE al.album_artist_id IN (${ids}) AND items.library_id IN (${libs}) AND ${ALBUM_VISIBLE}
                UNION ALL
                SELECT ta.artist_id, items.id, a.hash, al.year, items.sort_title, 1
                FROM albums al JOIN items ON items.id = al.item_id JOIN art a ON a.id = items.cover_art_id
                JOIN tracks t ON t.album_item_id = items.id JOIN files tf ON tf.id = t.file_id JOIN track_artists ta ON ta.track_id = t.id
                WHERE ta.artist_id IN (${ids}) AND items.library_id IN (${libs}) AND ${ALBUM_VISIBLE} AND ${TRACK_VISIBLE}
              ) c
            ) WHERE rn = 1`,
          )
          .map((r) => [r.artist_id, r]),
      );
      return rows.map((r) => ({
        id: r.id,
        libraryId: r.library_id,
        name: r.name,
        albumCount: albums.get(r.id) ?? 0,
        trackCount: tracks.get(r.id) ?? 0,
        coverAlbumId: covers.get(r.id)?.album_id ?? null,
        coverHash: covers.get(r.id)?.hash ?? null,
      }));
    },

    /** Reachable artists among `ids` that still have a visible album or track (pinned Home tiles). */
    artistsByIds(scope: MusicScope, ids: string[]): ArtistSummary[] {
      if (scope.libraryIds.length === 0 || ids.length === 0) return [];
      const rows = db.all<{ id: string; library_id: string; name: string }>(
        sql`SELECT artists.id, artists.library_id, artists.name FROM artists WHERE artists.id IN (${list(ids)}) AND artists.library_id IN (${list(scope.libraryIds)})`,
      );
      return this.artistSummaries(scope, rows).filter((a) => a.albumCount > 0 || a.trackCount > 0);
    },

    /** Reachable genres among `ids` with a visible track (pinned Home tiles). */
    genresByIds(scope: MusicScope, ids: string[]): GenreSummary[] {
      if (ids.length === 0) return [];
      return genreRows(scope, sql`g.id IN (${list(ids)})`);
    },

    getArtist(scope: MusicScope, id: string): ArtistDetail | null {
      if (scope.libraryIds.length === 0) return null;
      const row = db.get<{ id: string; library_id: string; name: string }>(
        sql`SELECT artists.id, artists.library_id, artists.name FROM artists WHERE artists.id = ${id} AND artists.library_id IN (${list(scope.libraryIds)})`,
      );
      if (!row) return null;
      const [artist] = this.artistSummaries(scope, [row]);
      if (!artist || (artist.albumCount === 0 && artist.trackCount === 0)) return null;
      const albums = db.all<AlbumRow>(
        sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE al.album_artist_id = ${id} AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE} ORDER BY (al.year IS NULL), al.year, items.sort_title, items.id`,
      );
      const appears = db.all<AlbumRow>(
        sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE al.album_artist_id <> ${id} AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE} AND EXISTS (SELECT 1 FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN track_artists ta ON ta.track_id = t.id WHERE t.album_item_id = items.id AND ta.artist_id = ${id} AND ${TRACK_VISIBLE}) ORDER BY items.sort_title, items.id`,
      );
      return { artist, albums: albumsOf(albums), appearsOn: albumsOf(appears) };
    },

    listTracks(
      scope: MusicScope,
      q: PageQuery & {
        sort?: "title" | "artist" | "album" | "added";
        order?: "asc" | "desc";
      },
    ): { tracks: TrackSummary[]; total: number } {
      if (scope.libraryIds.length === 0) return { tracks: [], total: 0 };
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      const sort = q.sort ?? (match ? undefined : "title");
      const from = match
        ? sql`FROM music_search JOIN tracks t ON t.id = music_search.entity_id JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id LEFT JOIN art a ON a.id = i.cover_art_id`
        : sort === "artist"
          ? // Without statistics the planner picks another (library_id, ...) index and sorts the
            // whole library; this one gives the order directly (0.4 ms against 200 ms at 50k tracks).
            TRACK_FROM_BY_ARTIST
          : TRACK_FROM;
      const where = [trackScope(scope)];
      if (match)
        where.push(sql`music_search MATCH ${match}`, sql`music_search.entity_type = 'track'`);
      const whereSql = sql.join(where, sql` AND `);
      let order: SQL;
      if (!sort) order = sql`bm25(music_search), t.sort_title, t.id`;
      else if (sort === "title") order = sql`t.sort_title ${dir(q.order, "asc")}, t.id`;
      else if (sort === "artist")
        order = sql`t.first_artist_sort ${dir(q.order, "asc")}, i.sort_title, t.disc, t.number, t.id`;
      else if (sort === "album")
        order = sql`i.sort_title ${dir(q.order, "asc")}, t.disc, (t.number IS NULL), t.number, t.id`;
      else order = sql`t.added_at ${dir(q.order, "desc")}, t.id`;
      const rows = db.all<TrackRow>(
        sql`SELECT ${TRACK_COLS} ${from} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      // The count needs only tracks and files (and the search table): every track has its album
      // item, album row and album artist (NOT NULL foreign keys written in one scan transaction).
      const countFrom = match
        ? sql`FROM music_search JOIN tracks t ON t.id = music_search.entity_id JOIN files tf ON tf.id = t.file_id`
        : sql`FROM tracks t JOIN files tf ON tf.id = t.file_id`;
      const total = cachedCount(
        `tracks|${[...scope.libraryIds].sort().join(",")}|${match ?? ""}`,
        () =>
          db.get<{ n: number }>(sql`SELECT count(*) AS n ${countFrom} WHERE ${whereSql}`)?.n ?? 0,
      );
      return { tracks: tracksOf(scope, rows), total };
    },

    /** Visible, reachable tracks among `ids`, in the order given (unknown ids are dropped). */
    tracksByIds(scope: MusicScope, ids: string[]): TrackSummary[] {
      if (scope.libraryIds.length === 0 || ids.length === 0) return [];
      const out: TrackSummary[] = [];
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400);
        const rows = db.all<TrackRow>(
          sql`SELECT ${TRACK_COLS} ${TRACK_FROM} WHERE t.id IN (${list(part)}) AND ${trackScopeById(scope)}`,
        );
        out.push(...tracksOf(scope, rows));
      }
      const byId = new Map(out.map((t) => [t.id, t]));
      return ids.map((id) => byId.get(id)).filter((t): t is TrackSummary => t !== undefined);
    },

    /** One visible, reachable track as a Songs list row; null when it is unknown, hidden or in a library the scope does not reach. */
    getTrack(scope: MusicScope, id: string): TrackSummary | null {
      return this.tracksByIds(scope, [id])[0] ?? null;
    },

    /** One visible, reachable track with what streaming and downloading need (server-internal). */
    trackFile(libraryIds: string[], id: string) {
      if (libraryIds.length === 0) return null;
      const r = db.get<{
        id: string;
        library_id: string;
        key: string;
        size: number;
        etag: string | null;
        mime: string | null;
        duration_ms: number;
      }>(
        sql`SELECT t.id, t.library_id, tf.key, tf.size, tf.etag, tf.mime, t.duration_ms FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.id = ${id} AND t.library_id IN (${list(libraryIds)}) AND ${TRACK_VISIBLE}`,
      );
      if (!r) return null;
      return {
        id: r.id,
        libraryId: r.library_id,
        key: r.key,
        size: r.size,
        etag: r.etag,
        mime: r.mime ?? "application/octet-stream",
        durationMs: r.duration_ms,
      };
    },

    albumVisible(libraryIds: string[], id: string): boolean {
      if (libraryIds.length === 0) return false;
      return (
        (db.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM items WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${ALBUM_VISIBLE}`,
        )?.n ?? 0) > 0
      );
    },

    /** Cover hash of a visible album (`found` false when it is not reachable). */
    albumCover(libraryIds: string[], id: string): { found: boolean; hash: string | null } {
      if (libraryIds.length === 0) return { found: false, hash: null };
      const r = db.get<{ hash: string | null }>(
        sql`SELECT a.hash AS hash FROM items LEFT JOIN art a ON a.id = items.cover_art_id WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${ALBUM_VISIBLE}`,
      );
      return r ? { found: true, hash: r.hash } : { found: false, hash: null };
    },

    /** Newest visible albums, for Home. */
    recentAlbums(scope: MusicScope, limit: number): AlbumSummary[] {
      if (scope.libraryIds.length === 0) return [];
      return albumsOf(
        db.all<AlbumRow>(
          sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE} ORDER BY items.added_at DESC, items.id LIMIT ${limit}`,
        ),
      );
    },

    /** Visible albums among `ids` (Home shortcut tiles). */
    albumsByIds(scope: MusicScope, ids: string[]): AlbumSummary[] {
      if (scope.libraryIds.length === 0 || ids.length === 0) return [];
      return albumsOf(
        db.all<AlbumRow>(
          sql`SELECT ${ALBUM_COLS} FROM items ${ALBUM_JOINS} WHERE items.id IN (${list(ids)}) AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE}`,
        ),
      );
    },

    /** Visible album count per music library (`itemCount`). */
    albumCounts(libraryIds: string[]): Map<string, number> {
      const out = new Map<string, number>();
      if (libraryIds.length === 0) return out;
      for (const r of db.all<{ library_id: string; n: number }>(
        sql`SELECT items.library_id, count(*) AS n FROM items WHERE items.library_id IN (${list(libraryIds)}) AND ${ALBUM_VISIBLE} GROUP BY items.library_id`,
      ))
        out.set(r.library_id, r.n);
      return out;
    },

    /** For the `sb_tracks`, `sb_musicbrainz_pending` and `sb_playlists` gauges. */
    stats() {
      return {
        tracks: db.all<{ library: string; tracks: number }>(
          sql`SELECT t.library_id AS library, count(*) AS tracks FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE ${TRACK_VISIBLE} GROUP BY t.library_id`,
        ),
        pending:
          db.get<{ n: number }>(sql`SELECT count(*) AS n FROM albums WHERE mb_status = 'pending'`)
            ?.n ?? 0,
        playlists: db.get<{ n: number }>(sql`SELECT count(*) AS n FROM playlists`)?.n ?? 0,
      };
    },
  };
}

export type MusicService = ReturnType<typeof createMusicService>;
