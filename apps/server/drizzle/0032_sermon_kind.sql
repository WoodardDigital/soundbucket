-- Sermons become a first-class kind: libraries.kind = 'sermon' and items.kind = 'sermon'.
-- Converted in place, so ids (and everything keyed on them: progress, bookmarks, downloads, play
-- history, grants, search rows) survive. Items first: they are found through the library's old
-- (kind, book_layout). `book_layout` is only meaningful for book libraries and is `folders` after.
UPDATE `items` SET `kind` = 'sermon' WHERE `kind` = 'book' AND `library_id` IN (SELECT `id` FROM `libraries` WHERE `kind` = 'book' AND `book_layout` = 'sermons');--> statement-breakpoint
UPDATE `libraries` SET `kind` = 'sermon', `book_layout` = 'folders' WHERE `kind` = 'book' AND `book_layout` = 'sermons';
