import { sql } from "drizzle-orm";

/**
 * An item is visible when it has no missing file (`items.missing_since`) and no file that failed
 * (or has not finished) probing. Use with `FROM items` (unaliased).
 */
export const VISIBLE = sql`(items.missing_since IS NULL AND EXISTS (SELECT 1 FROM book_files vbf WHERE vbf.item_id = items.id) AND NOT EXISTS (SELECT 1 FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = items.id AND (f.probe_status <> 'ok' OR f.missing_since IS NOT NULL)))`;
