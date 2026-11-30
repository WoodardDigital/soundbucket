import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { AuthEnv } from "./auth-env.js";

export interface SeedTrack {
  title: string;
  durationMs?: number;
  /** Mark the file as missing (the track is hidden). */
  missing?: boolean;
}

/** Insert a finished music album (item, album, artist, files, tracks) without scanning. */
export function seedAlbum(
  env: AuthEnv,
  opts: { libraryId: string; title?: string; tracks: SeedTrack[] },
): { itemId: string; trackIds: string[]; fileIds: string[] } {
  const db = env.opened.db;
  const t = env.clock.t;
  const itemId = randomUUID();
  const title = opts.title ?? "Album";
  const artistId = randomUUID();
  db.run(
    sql`INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES (${artistId}, ${opts.libraryId}, ${`Artist ${itemId}`}, ${`artist ${itemId}`}, ${`artist ${itemId}`}, ${t})`,
  );
  db.run(
    sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (${itemId}, ${opts.libraryId}, 'album', ${`music/${itemId}/`}, ${title}, ${title.toLowerCase()}, 0, ${randomUUID()}, ${t}, ${t})`,
  );
  db.run(sql`INSERT INTO albums (item_id, album_artist_id) VALUES (${itemId}, ${artistId})`);
  const trackIds: string[] = [];
  const fileIds: string[] = [];
  opts.tracks.forEach((tr, i) => {
    const fileId = randomUUID();
    const trackId = randomUUID();
    const dur = tr.durationMs ?? 180_000;
    db.run(
      sql`INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at, missing_since) VALUES (${fileId}, ${opts.libraryId}, ${`music/${itemId}/${i + 1}.mp3`}, ${`e${i}`}, 1000, 'audio/mpeg', ${dur}, 'ok', ${t}, ${tr.missing ? t : null})`,
    );
    db.run(
      sql`INSERT INTO tracks (id, library_id, album_item_id, file_id, disc, number, title, sort_title, duration_ms, added_at) VALUES (${trackId}, ${opts.libraryId}, ${itemId}, ${fileId}, 1, ${i + 1}, ${tr.title}, ${tr.title.toLowerCase()}, ${dur}, ${t})`,
    );
    db.run(
      sql`INSERT INTO track_artists (track_id, artist_id, idx) VALUES (${trackId}, ${artistId}, 0)`,
    );
    trackIds.push(trackId);
    fileIds.push(fileId);
  });
  return { itemId, trackIds, fileIds };
}
