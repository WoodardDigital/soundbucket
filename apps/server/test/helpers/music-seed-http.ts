import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { MediaEnv } from "./media-env.js";

export interface SeedTrack {
  title: string;
  /** Track artists in order (default: the album artist). `[]` leaves the track with no artist rows. */
  artists?: string[];
  disc?: number;
  /** Default: position + 1. `null` is an unnumbered track. */
  number?: number | null;
  durationMs?: number;
  size?: number;
  etag?: string;
  /** Genre names in tag order (genre rows are created per library, matched by lower-case name). */
  genres?: string[];
  /** The file is gone from the bucket (hides the track). */
  missing?: boolean;
  status?: "ok" | "failed" | "pending";
}

export interface SeedAlbum {
  libraryId: string;
  title: string;
  albumArtist: string;
  year?: number | null;
  type?: "album" | "compilation" | "single" | "ep" | "other" | null;
  compilation?: boolean;
  tracks: SeedTrack[];
  /** Hash of an `art` row to attach as the album cover (the row is created when missing). */
  coverHash?: string;
  addedAt?: number;
  /** Key prefix of the seeded objects (default `music/`). */
  prefix?: string;
  /** Sort names by artist name (default: the lower-cased name). */
  sortNames?: Record<string, string>;
}

export interface SeededAlbum {
  albumId: string;
  trackIds: string[];
  fileIds: string[];
  keys: string[];
  artistIds: Map<string, string>;
}

/**
 * Insert a finished album (what a music scan would have written): item, album, artists, tracks,
 * track artists, files and search rows. The objects land in `env.store.objects` so streaming and
 * downloads work. (`music-seed.ts` is the smaller helper used by the scan tests.)
 */
export function seedAlbum(env: MediaEnv, a: SeedAlbum): SeededAlbum {
  const db = env.opened.db;
  const run = (q: ReturnType<typeof sql>) => db.run(q);
  const t = a.addedAt ?? env.clock.t;
  const prefix = a.prefix ?? "music/";
  const albumId = randomUUID();
  const artistIds = new Map<string, string>();

  const artist = (name: string): string => {
    const known = artistIds.get(name);
    if (known) return known;
    const norm = name.toLowerCase();
    const existing = db.get<{ id: string }>(
      sql`SELECT id FROM artists WHERE library_id = ${a.libraryId} AND norm_name = ${norm}`,
    );
    let id = existing?.id;
    if (!id) {
      id = randomUUID();
      run(
        sql`INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES (${id}, ${a.libraryId}, ${name}, ${norm}, ${a.sortNames?.[name] ?? norm}, ${t})`,
      );
      run(
        sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('artist', ${id}, ${a.libraryId}, ${name}, '', '')`,
      );
    }
    artistIds.set(name, id);
    return id;
  };

  const albumArtistId = artist(a.albumArtist);
  const visibleDuration = a.tracks
    .filter((x) => !x.missing && (x.status ?? "ok") === "ok")
    .reduce((n, x) => n + (x.durationMs ?? 60_000), 0);
  run(
    sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (${albumId}, ${a.libraryId}, 'album', ${`${prefix}${a.albumArtist}/${a.title}/`}, ${a.title}, ${a.title.toLowerCase()}, ${visibleDuration}, ${randomUUID()}, ${t}, ${t})`,
  );
  run(
    sql`INSERT INTO albums (item_id, album_artist_id, year, type, compilation, metadata_source) VALUES (${albumId}, ${albumArtistId}, ${a.year ?? null}, ${a.type ?? (a.compilation ? "compilation" : null)}, ${a.compilation ? 1 : 0}, 'scan')`,
  );
  if (a.coverHash) {
    run(
      sql`INSERT OR IGNORE INTO art (id, hash, source, width, height, created_at) VALUES (${randomUUID()}, ${a.coverHash}, 'folder', 1, 1, ${t})`,
    );
    run(
      sql`UPDATE items SET cover_art_id = (SELECT id FROM art WHERE hash = ${a.coverHash}) WHERE id = ${albumId}`,
    );
  }
  run(
    sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('album', ${albumId}, ${a.libraryId}, ${a.title}, ${a.albumArtist}, ${a.title})`,
  );

  const trackIds: string[] = [];
  const fileIds: string[] = [];
  const keys: string[] = [];
  a.tracks.forEach((tr, idx) => {
    const trackId = randomUUID();
    const fileId = randomUUID();
    const number = tr.number === undefined ? idx + 1 : tr.number;
    const disc = tr.disc ?? 1;
    const size = tr.size ?? 100;
    const duration = tr.durationMs ?? 60_000;
    const key = `${prefix}${a.albumArtist}/${a.title}/${disc}-${String(idx + 1).padStart(2, "0")} ${tr.title}.mp3`;
    trackIds.push(trackId);
    fileIds.push(fileId);
    keys.push(key);
    run(
      sql`INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at, missing_since) VALUES (${fileId}, ${a.libraryId}, ${key}, ${tr.etag ?? `etag-${trackId.slice(0, 8)}`}, ${size}, 'audio/mpeg', ${duration}, ${tr.status ?? "ok"}, ${t}, ${tr.missing ? t : null})`,
    );
    run(
      sql`INSERT INTO tracks (id, library_id, album_item_id, file_id, disc, number, title, sort_title, duration_ms, added_at) VALUES (${trackId}, ${a.libraryId}, ${albumId}, ${fileId}, ${disc}, ${number}, ${tr.title}, ${tr.title.toLowerCase()}, ${duration}, ${t})`,
    );
    const names = tr.artists ?? [a.albumArtist];
    names.forEach((name, i) => {
      run(
        sql`INSERT INTO track_artists (track_id, artist_id, idx) VALUES (${trackId}, ${artist(name)}, ${i})`,
      );
    });
    (tr.genres ?? []).forEach((name, i) => {
      const norm = name.toLowerCase();
      run(
        sql`INSERT OR IGNORE INTO genres (id, library_id, name, norm_name) VALUES (${randomUUID()}, ${a.libraryId}, ${name}, ${norm})`,
      );
      run(
        sql`INSERT INTO track_genres (track_id, genre_id, idx) VALUES (${trackId}, (SELECT id FROM genres WHERE library_id = ${a.libraryId} AND norm_name = ${norm}), ${i})`,
      );
    });
    run(
      sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album) VALUES ('track', ${trackId}, ${a.libraryId}, ${tr.title}, ${names.join(" ")}, ${a.title})`,
    );
    env.store.objects.set(key, Buffer.alloc(size, idx % 251));
  });
  return { albumId, trackIds, fileIds, keys, artistIds };
}
