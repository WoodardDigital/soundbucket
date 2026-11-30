CREATE TABLE `albums` (
	`item_id` text PRIMARY KEY NOT NULL,
	`album_artist_id` text NOT NULL,
	`year` integer,
	`type` text,
	`compilation` integer DEFAULT false NOT NULL,
	`disc_count` integer DEFAULT 1 NOT NULL,
	`mbid_release` text,
	`mbid_release_group` text,
	`mb_status` text DEFAULT 'pending' NOT NULL,
	`mb_attempted_at` integer,
	`metadata_source` text DEFAULT 'scan' NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`album_artist_id`) REFERENCES `artists`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `albums_album_artist_id_idx` ON `albums` (`album_artist_id`);--> statement-breakpoint
CREATE TABLE `artists` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`name` text NOT NULL,
	`norm_name` text NOT NULL,
	`sort_name` text NOT NULL,
	`mbid` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `artists_library_sort_name_idx` ON `artists` (`library_id`,`sort_name`);--> statement-breakpoint
CREATE UNIQUE INDEX `artists_library_norm_name_uq` ON `artists` (`library_id`,`norm_name`);--> statement-breakpoint
CREATE TABLE `playlist_tracks` (
	`playlist_id` text NOT NULL,
	`track_id` text NOT NULL,
	`position` integer NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`playlist_id`, `track_id`),
	FOREIGN KEY (`playlist_id`) REFERENCES `playlists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `playlist_tracks_position_idx` ON `playlist_tracks` (`playlist_id`,`position`);--> statement-breakpoint
CREATE TABLE `playlists` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `playlists_user_name_uq` ON `playlists` (`user_id`,"name" COLLATE NOCASE);--> statement-breakpoint
CREATE TABLE `track_artists` (
	`track_id` text NOT NULL,
	`artist_id` text NOT NULL,
	`idx` integer NOT NULL,
	PRIMARY KEY(`track_id`, `idx`),
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artist_id`) REFERENCES `artists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `track_artists_artist_id_idx` ON `track_artists` (`artist_id`);--> statement-breakpoint
CREATE TABLE `tracks` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`album_item_id` text NOT NULL,
	`file_id` text NOT NULL,
	`disc` integer DEFAULT 1 NOT NULL,
	`number` integer,
	`title` text NOT NULL,
	`sort_title` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`mbid_recording` text,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`album_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tracks_library_sort_title_idx` ON `tracks` (`library_id`,`sort_title`);--> statement-breakpoint
CREATE INDEX `tracks_album_order_idx` ON `tracks` (`album_item_id`,`disc`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `tracks_file_id_uq` ON `tracks` (`file_id`);--> statement-breakpoint
ALTER TABLE `play_history` ADD `context_type` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `context_id` text;--> statement-breakpoint
ALTER TABLE `play_history` ADD `client_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `play_history_user_client_uq` ON `play_history` (`user_id`,`client_id`) WHERE "play_history"."client_id" is not null;--> statement-breakpoint
ALTER TABLE `scan_runs` ADD `files_relinked` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `items_library_kind_added_idx` ON `items` (`library_id`,`kind`,`added_at`);--> statement-breakpoint
CREATE VIRTUAL TABLE `music_search` USING fts5(
	`entity_type` UNINDEXED,
	`entity_id` UNINDEXED,
	`library_id` UNINDEXED,
	`title`,
	`artist`,
	`album`,
	tokenize = 'unicode61 remove_diacritics 2'
);
