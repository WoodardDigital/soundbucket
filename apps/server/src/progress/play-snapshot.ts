import { sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";

/**
 * What a `play_history` row remembers about its media, so the row stays readable after the track,
 * book, episode or library is gone. Every field is nullable; a missing source leaves it null.
 */
export interface PlaySnapshot {
  title: string | null;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  genre: string | null;
  durationMs: number | null;
  libraryId: string | null;
}

const EMPTY: PlaySnapshot = {
  title: null,
  artist: null,
  album: null,
  albumArtist: null,
  genre: null,
  durationMs: null,
  libraryId: null,
};

interface Row {
  title: string | null;
  artist: string | null;
  album: string | null;
  album_artist: string | null;
  genre: string | null;
  duration_ms: number | null;
  library_id: string | null;
}

const toSnapshot = (r: Row | undefined): PlaySnapshot =>
  r
    ? {
        title: r.title,
        artist: r.artist,
        album: r.album,
        albumArtist: r.album_artist,
        genre: r.genre,
        durationMs: r.duration_ms,
        libraryId: r.library_id,
      }
    : EMPTY;

/**
 * Track play. Artist: the track's credited artists in order, joined with ", ". Album and album
 * artist: the album item's title and album artist. Genre: the track's first tag genre
 * (`track_genres` idx order), else the first MusicBrainz genre of its album.
 */
export function trackSnapshot(db: DbOrTx, trackId: string): PlaySnapshot {
  return toSnapshot(
    db.get<Row>(sql`SELECT
      t.title AS title,
      (SELECT group_concat(name, ', ') FROM (SELECT a.name AS name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = t.id ORDER BY ta.idx)) AS artist,
      i.title AS album,
      (SELECT a.name FROM albums al JOIN artists a ON a.id = al.album_artist_id WHERE al.item_id = t.album_item_id) AS album_artist,
      coalesce(
        (SELECT g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id WHERE tg.track_id = t.id ORDER BY tg.idx LIMIT 1),
        (SELECT json_extract(al.mb_genres, '$[0]') FROM albums al WHERE al.item_id = t.album_item_id)
      ) AS genre,
      t.duration_ms AS duration_ms,
      t.library_id AS library_id
    FROM tracks t JOIN items i ON i.id = t.album_item_id WHERE t.id = ${trackId}`),
  );
}

/**
 * Book play. Artist: the authors in order, joined with ", ". Album: the first series, if any.
 * Genre: books carry no genre in the data model, so it stays null.
 */
export function bookSnapshot(db: DbOrTx, itemId: string): PlaySnapshot {
  return toSnapshot(
    db.get<Row>(sql`SELECT
      i.title AS title,
      (SELECT group_concat(name, ', ') FROM (SELECT p.name AS name FROM item_people ip JOIN people p ON p.id = ip.person_id WHERE ip.item_id = i.id AND ip.role = 'author' ORDER BY ip.idx)) AS artist,
      (SELECT s.name FROM item_series isr JOIN series s ON s.id = isr.series_id WHERE isr.item_id = i.id ORDER BY s.name LIMIT 1) AS album,
      NULL AS album_artist,
      NULL AS genre,
      i.duration_ms AS duration_ms,
      i.library_id AS library_id
    FROM items i WHERE i.id = ${itemId}`),
  );
}

/**
 * Episode play. Artist: the podcast author, else the show title. Album: the show title. Genre:
 * podcasts carry none, so it stays null.
 */
export function episodeSnapshot(db: DbOrTx, episodeId: string): PlaySnapshot {
  return toSnapshot(
    db.get<Row>(sql`SELECT
      e.title AS title,
      coalesce(nullif(trim(p.author), ''), i.title) AS artist,
      i.title AS album,
      NULL AS album_artist,
      NULL AS genre,
      e.duration_ms AS duration_ms,
      i.library_id AS library_id
    FROM episodes e JOIN items i ON i.id = e.podcast_item_id LEFT JOIN podcasts p ON p.item_id = i.id WHERE e.id = ${episodeId}`),
  );
}

export function playSnapshot(
  db: DbOrTx,
  targetType: "book" | "episode" | "track",
  targetId: string,
): PlaySnapshot {
  if (targetType === "track") return trackSnapshot(db, targetId);
  return targetType === "book" ? bookSnapshot(db, targetId) : episodeSnapshot(db, targetId);
}
