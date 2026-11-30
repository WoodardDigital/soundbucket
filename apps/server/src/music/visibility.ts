import { sql } from "drizzle-orm";

/**
 * A track is visible when its file is present and probed ok. Use in queries that have
 * `FROM tracks t JOIN files tf ON tf.id = t.file_id`.
 */
export const TRACK_VISIBLE = sql`(tf.missing_since IS NULL AND tf.probe_status = 'ok')`;

/**
 * An album is visible when it has at least one visible track. Use with `FROM items` (unaliased).
 * Phase 2's `VISIBLE` (books) is false for albums, so book-only queries never see them.
 */
export const ALBUM_VISIBLE = sql`(items.kind = 'album' AND EXISTS (SELECT 1 FROM tracks vt JOIN files vf ON vf.id = vt.file_id WHERE vt.album_item_id = items.id AND vf.missing_since IS NULL AND vf.probe_status = 'ok'))`;
