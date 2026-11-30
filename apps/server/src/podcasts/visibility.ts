import { sql } from "drizzle-orm";

/**
 * A podcast is visible when it is an `items` row of kind `podcast` with its `podcasts` row. Use with
 * `FROM items` (unaliased). Phase 2's book `VISIBLE` and phase 3's `ALBUM_VISIBLE` stay false for
 * podcasts, so existing queries never see them.
 */
export const PODCAST_VISIBLE = sql`(items.kind = 'podcast' AND EXISTS (SELECT 1 FROM podcasts vpod WHERE vpod.item_id = items.id))`;

/**
 * An episode is visible through its podcast. Use in queries shaped
 * `FROM episodes e JOIN items p ON p.id = e.podcast_item_id` (aliases `e` and `p`), together with a
 * `p.library_id IN (...)` scope.
 */
export const EPISODE_VISIBLE = sql`(p.kind = 'podcast')`;
