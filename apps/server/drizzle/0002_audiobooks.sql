CREATE TABLE `art` (
	`id` text PRIMARY KEY NOT NULL,
	`hash` text NOT NULL,
	`source` text NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `art_hash_unique` ON `art` (`hash`);--> statement-breakpoint
CREATE TABLE `book_files` (
	`item_id` text NOT NULL,
	`file_id` text NOT NULL,
	`idx` integer NOT NULL,
	`offset_ms` integer NOT NULL,
	PRIMARY KEY(`item_id`, `idx`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `book_files_file_id_uq` ON `book_files` (`file_id`);--> statement-breakpoint
CREATE TABLE `bookmarks` (
	`id` text NOT NULL,
	`user_id` text NOT NULL,
	`book_item_id` text NOT NULL,
	`position_ms` integer NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `bookmarks_user_book_idx` ON `bookmarks` (`user_id`,`book_item_id`);--> statement-breakpoint
CREATE TABLE `books` (
	`item_id` text PRIMARY KEY NOT NULL,
	`subtitle` text,
	`description` text,
	`publish_year` integer,
	`asin` text,
	`isbn` text,
	`language` text,
	`explicit` integer DEFAULT false NOT NULL,
	`metadata_source` text DEFAULT 'scan' NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `chapters` (
	`item_id` text NOT NULL,
	`idx` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`title` text NOT NULL,
	PRIMARY KEY(`item_id`, `idx`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `files` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`key` text NOT NULL,
	`etag` text,
	`size` integer NOT NULL,
	`last_modified` integer,
	`mime` text,
	`duration_ms` integer,
	`codec` text,
	`bitrate` integer,
	`sample_rate` integer,
	`channels` integer,
	`probe_status` text DEFAULT 'pending' NOT NULL,
	`probe_error` text,
	`probe_attempted_at` integer,
	`probed_at` integer,
	`first_seen_at` integer NOT NULL,
	`missing_since` integer,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `files_library_missing_idx` ON `files` (`library_id`,`missing_since`);--> statement-breakpoint
CREATE UNIQUE INDEX `files_library_key_uq` ON `files` (`library_id`,`key`);--> statement-breakpoint
CREATE TABLE `item_people` (
	`item_id` text NOT NULL,
	`person_id` text NOT NULL,
	`role` text NOT NULL,
	`idx` integer NOT NULL,
	PRIMARY KEY(`item_id`, `role`, `idx`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`person_id`) REFERENCES `people`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `item_people_person_id_idx` ON `item_people` (`person_id`);--> statement-breakpoint
CREATE TABLE `item_series` (
	`item_id` text NOT NULL,
	`series_id` text NOT NULL,
	`sequence` text,
	PRIMARY KEY(`item_id`, `series_id`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `item_series_series_id_idx` ON `item_series` (`series_id`);--> statement-breakpoint
CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_key` text NOT NULL,
	`title` text NOT NULL,
	`sort_title` text NOT NULL,
	`cover_art_id` text,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`fingerprint` text NOT NULL,
	`added_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`missing_since` integer,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`cover_art_id`) REFERENCES `art`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `items_library_missing_title_idx` ON `items` (`library_id`,`missing_since`,`sort_title`);--> statement-breakpoint
CREATE INDEX `items_cover_art_id_idx` ON `items` (`cover_art_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `items_library_source_key_uq` ON `items` (`library_id`,`source_key`);--> statement-breakpoint
CREATE TABLE `people` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`sort_name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `people_name_unique` ON `people` (`name`);--> statement-breakpoint
CREATE TABLE `play_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`listened_ms` integer NOT NULL,
	`device_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `play_history_user_started_idx` ON `play_history` (`user_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `progress` (
	`user_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`position_ms` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`is_finished` integer DEFAULT false NOT NULL,
	`finished_at` integer,
	`client_updated_at` integer NOT NULL,
	`server_updated_at` integer NOT NULL,
	`device_id` text,
	PRIMARY KEY(`user_id`, `target_type`, `target_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `progress_user_updated_idx` ON `progress` (`user_id`,`client_updated_at`);--> statement-breakpoint
CREATE TABLE `scan_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`trigger` text NOT NULL,
	`full` integer DEFAULT false NOT NULL,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`listed` integer,
	`files_new` integer,
	`files_changed` integer,
	`files_unchanged` integer,
	`files_missing` integer,
	`files_purged` integer,
	`probed` integer,
	`probe_failed` integer,
	`relinked` integer DEFAULT 0 NOT NULL,
	`items_total` integer,
	`error` text,
	`warnings_json` text,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `scan_runs_library_started_idx` ON `scan_runs` (`library_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `series` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `series_name_unique` ON `series` (`name`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `item_search` USING fts5(
	`item_id` UNINDEXED,
	`library_id` UNINDEXED,
	`title`,
	`subtitle`,
	`authors`,
	`narrators`,
	`series`,
	tokenize = 'unicode61 remove_diacritics 2'
);
