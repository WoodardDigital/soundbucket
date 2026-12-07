ALTER TABLE `play_history` ADD `title` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `artist` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `album` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `album_artist` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `genre` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `duration_ms` integer;--> statement-breakpoint
ALTER TABLE `play_history` ADD `library_id` text;
--> statement-breakpoint
UPDATE `play_history` SET
  `title` = (SELECT t.title FROM tracks t WHERE t.id = play_history.target_id),
  `artist` = (SELECT group_concat(name, ', ') FROM (SELECT a.name AS name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = play_history.target_id ORDER BY ta.idx)),
  `album` = (SELECT i.title FROM tracks t JOIN items i ON i.id = t.album_item_id WHERE t.id = play_history.target_id),
  `album_artist` = (SELECT a.name FROM tracks t JOIN albums al ON al.item_id = t.album_item_id JOIN artists a ON a.id = al.album_artist_id WHERE t.id = play_history.target_id),
  `genre` = coalesce(
    (SELECT g.name FROM track_genres tg JOIN genres g ON g.id = tg.genre_id WHERE tg.track_id = play_history.target_id ORDER BY tg.idx LIMIT 1),
    (SELECT json_extract(al.mb_genres, '$[0]') FROM tracks t JOIN albums al ON al.item_id = t.album_item_id WHERE t.id = play_history.target_id)
  ),
  `duration_ms` = (SELECT t.duration_ms FROM tracks t WHERE t.id = play_history.target_id),
  `library_id` = (SELECT t.library_id FROM tracks t WHERE t.id = play_history.target_id)
WHERE `target_type` = 'track' AND `title` IS NULL AND EXISTS (SELECT 1 FROM tracks t WHERE t.id = play_history.target_id);--> statement-breakpoint
UPDATE `play_history` SET
  `title` = (SELECT i.title FROM items i WHERE i.id = play_history.target_id),
  `artist` = (SELECT group_concat(name, ', ') FROM (SELECT p.name AS name FROM item_people ip JOIN people p ON p.id = ip.person_id WHERE ip.item_id = play_history.target_id AND ip.role = 'author' ORDER BY ip.idx)),
  `album` = (SELECT s.name FROM item_series isr JOIN series s ON s.id = isr.series_id WHERE isr.item_id = play_history.target_id ORDER BY s.name LIMIT 1),
  `duration_ms` = (SELECT i.duration_ms FROM items i WHERE i.id = play_history.target_id),
  `library_id` = (SELECT i.library_id FROM items i WHERE i.id = play_history.target_id)
WHERE `target_type` = 'book' AND `title` IS NULL AND EXISTS (SELECT 1 FROM items i WHERE i.id = play_history.target_id);--> statement-breakpoint
UPDATE `play_history` SET
  `title` = (SELECT e.title FROM episodes e WHERE e.id = play_history.target_id),
  `artist` = (SELECT coalesce(nullif(trim(p.author), ''), i.title) FROM episodes e JOIN items i ON i.id = e.podcast_item_id LEFT JOIN podcasts p ON p.item_id = i.id WHERE e.id = play_history.target_id),
  `album` = (SELECT i.title FROM episodes e JOIN items i ON i.id = e.podcast_item_id WHERE e.id = play_history.target_id),
  `duration_ms` = (SELECT e.duration_ms FROM episodes e WHERE e.id = play_history.target_id),
  `library_id` = (SELECT i.library_id FROM episodes e JOIN items i ON i.id = e.podcast_item_id WHERE e.id = play_history.target_id)
WHERE `target_type` = 'episode' AND `title` IS NULL AND EXISTS (SELECT 1 FROM episodes e WHERE e.id = play_history.target_id);
