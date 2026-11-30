CREATE TABLE `episodes` (
	`id` text PRIMARY KEY NOT NULL,
	`podcast_item_id` text NOT NULL,
	`guid` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`pub_date` integer NOT NULL,
	`season` integer,
	`number` integer,
	`episode_type` text DEFAULT 'full' NOT NULL,
	`explicit` integer DEFAULT false NOT NULL,
	`enclosure_url` text NOT NULL,
	`enclosure_type` text,
	`enclosure_size` integer,
	`media_kind` text NOT NULL,
	`duration_ms` integer,
	`pinned` integer DEFAULT false NOT NULL,
	`file_id` text,
	`preserve_state` text DEFAULT 'none' NOT NULL,
	`preserve_attempts` integer DEFAULT 0 NOT NULL,
	`preserve_next_at` integer,
	`preserve_error` text,
	`retention_expired_at` integer,
	`first_seen_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`podcast_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `episodes_podcast_pub_date_idx` ON `episodes` (`podcast_item_id`,`pub_date`);--> statement-breakpoint
CREATE INDEX `episodes_preserve_idx` ON `episodes` (`preserve_state`,`preserve_next_at`);--> statement-breakpoint
CREATE INDEX `episodes_retention_expired_idx` ON `episodes` (`retention_expired_at`) WHERE "episodes"."retention_expired_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `episodes_podcast_guid_uq` ON `episodes` (`podcast_item_id`,`guid`);--> statement-breakpoint
CREATE UNIQUE INDEX `episodes_file_id_uq` ON `episodes` (`file_id`);--> statement-breakpoint
CREATE TABLE `podcast_follows` (
	`user_id` text NOT NULL,
	`podcast_item_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `podcast_item_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`podcast_item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `podcast_follows_podcast_idx` ON `podcast_follows` (`podcast_item_id`);--> statement-breakpoint
CREATE TABLE `podcasts` (
	`item_id` text PRIMARY KEY NOT NULL,
	`feed_url` text NOT NULL,
	`feed_url_hash` text NOT NULL,
	`cover_url` text,
	`site_url` text,
	`author` text,
	`description` text,
	`language` text,
	`explicit` integer DEFAULT false NOT NULL,
	`storage_mode` text DEFAULT 'stream' NOT NULL,
	`retention_kind` text DEFAULT 'all' NOT NULL,
	`retention_value` integer,
	`keep_video` integer DEFAULT false NOT NULL,
	`poll_interval_minutes` integer DEFAULT 60 NOT NULL,
	`etag` text,
	`last_modified` text,
	`last_polled_at` integer,
	`last_success_at` integer,
	`next_poll_at` integer,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`feed_status` text DEFAULT 'pending' NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `podcasts_next_poll_at_idx` ON `podcasts` (`next_poll_at`);--> statement-breakpoint
CREATE INDEX `podcasts_created_by_idx` ON `podcasts` (`created_by`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `podcast_search` USING fts5(
	`entity_type` UNINDEXED,
	`entity_id` UNINDEXED,
	`library_id` UNINDEXED,
	`title`,
	`show`,
	`author`,
	tokenize = 'unicode61 remove_diacritics 2'
);
