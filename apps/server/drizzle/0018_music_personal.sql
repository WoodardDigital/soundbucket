CREATE TABLE `track_likes` (
	`user_id` text NOT NULL,
	`track_id` text NOT NULL,
	`liked_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `track_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `track_likes_user_liked_idx` ON `track_likes` (`user_id`,`liked_at`);--> statement-breakpoint
ALTER TABLE `playlists` ADD `kind` text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE `playlists` ADD `rules_json` text;--> statement-breakpoint
ALTER TABLE `users` ADD `likes_updated_at` integer;--> statement-breakpoint
CREATE INDEX `play_history_user_target_idx` ON `play_history` (`user_id`,`target_type`,`target_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `play_history_target_idx` ON `play_history` (`target_type`,`target_id`);