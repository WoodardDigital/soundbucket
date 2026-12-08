CREATE TABLE `file_hashes` (
	`file_id` text PRIMARY KEY NOT NULL,
	`sha256` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `file_hashes_sha_idx` ON `file_hashes` (`sha256`);--> statement-breakpoint
CREATE TABLE `media_segments` (
	`id` text PRIMARY KEY NOT NULL,
	`file_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`category` text NOT NULL,
	`source` text NOT NULL,
	`confidence` real NOT NULL,
	`upstream_id` text,
	`status` text DEFAULT 'active' NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `media_segments_file_idx` ON `media_segments` (`file_id`,`start_ms`);--> statement-breakpoint
CREATE UNIQUE INDEX `media_segments_upstream_uq` ON `media_segments` (`file_id`,`upstream_id`) WHERE "media_segments"."upstream_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `segment_flags` (
	`user_id` text NOT NULL,
	`segment_id` text NOT NULL,
	`kind` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `segment_id`, `kind`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`segment_id`) REFERENCES `media_segments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `skip_prefs` (
	`user_id` text NOT NULL,
	`scope` text NOT NULL,
	`category` text NOT NULL,
	`mode` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `scope`, `category`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `sponsorblock_cache` (
	`video_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`video_duration_ms` integer,
	`body` text,
	`fetched_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
