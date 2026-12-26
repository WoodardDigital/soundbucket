ALTER TABLE `tracks` ADD `first_artist_sort` text;--> statement-breakpoint
CREATE INDEX `tracks_library_added_idx` ON `tracks` (`library_id`,`added_at`,`id`);--> statement-breakpoint
CREATE INDEX `tracks_library_first_artist_idx` ON `tracks` (`library_id`,`first_artist_sort`);--> statement-breakpoint
CREATE INDEX `drive_oauth_pending_user_id_idx` ON `drive_oauth_pending` (`user_id`);--> statement-breakpoint
CREATE INDEX `segment_flags_segment_idx` ON `segment_flags` (`segment_id`);--> statement-breakpoint
CREATE INDEX `shares_library_idx` ON `shares` (`library_id`);--> statement-breakpoint
CREATE INDEX `youtube_jobs_episode_idx` ON `youtube_jobs` (`episode_id`);--> statement-breakpoint
CREATE INDEX `youtube_jobs_item_kind_idx` ON `youtube_jobs` (`item_id`,`kind`);--> statement-breakpoint
UPDATE `tracks` SET `first_artist_sort` = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = tracks.id ORDER BY ta.idx LIMIT 1);--> statement-breakpoint
CREATE TRIGGER `track_artists_first_sort_insert` AFTER INSERT ON `track_artists`
WHEN NEW.idx = (SELECT min(idx) FROM track_artists WHERE track_id = NEW.track_id)
BEGIN UPDATE tracks SET first_artist_sort = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = NEW.track_id ORDER BY ta.idx LIMIT 1) WHERE id = NEW.track_id; END;--> statement-breakpoint
CREATE TRIGGER `track_artists_first_sort_delete` AFTER DELETE ON `track_artists`
WHEN NOT EXISTS (SELECT 1 FROM track_artists WHERE track_id = OLD.track_id AND idx < OLD.idx)
BEGIN UPDATE tracks SET first_artist_sort = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = OLD.track_id ORDER BY ta.idx LIMIT 1) WHERE id = OLD.track_id; END;--> statement-breakpoint
CREATE TRIGGER `track_artists_first_sort_update` AFTER UPDATE ON `track_artists`
BEGIN
UPDATE tracks SET first_artist_sort = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = OLD.track_id ORDER BY ta.idx LIMIT 1) WHERE id = OLD.track_id;
UPDATE tracks SET first_artist_sort = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = NEW.track_id ORDER BY ta.idx LIMIT 1) WHERE id = NEW.track_id;
END;--> statement-breakpoint
CREATE TRIGGER `artists_first_sort_update` AFTER UPDATE OF `sort_name` ON `artists`
BEGIN UPDATE tracks SET first_artist_sort = (SELECT a.sort_name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = tracks.id ORDER BY ta.idx LIMIT 1) WHERE id IN (SELECT track_id FROM track_artists WHERE artist_id = NEW.id); END;
