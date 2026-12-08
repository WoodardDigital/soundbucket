CREATE TABLE `fetch_workers` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`token_hash` text NOT NULL,
	`scope` text DEFAULT 'youtube_fetch' NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`version` text,
	`ytdlp_version` text,
	`revoked_at` integer,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fetch_workers_token_hash_unique` ON `fetch_workers` (`token_hash`);--> statement-breakpoint
CREATE TABLE `youtube_backend_state` (
	`backend` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	`reason` text,
	`blocked_until` integer,
	`consecutive` integer DEFAULT 0 NOT NULL,
	`ytdlp_version` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `youtube_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`episode_id` text,
	`item_id` text,
	`video_id` text,
	`backend` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`lease_id` text,
	`worker_id` text,
	`lease_expires_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`bot_retries` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL,
	`error_code` text,
	`received_bytes` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `youtube_jobs_due_idx` ON `youtube_jobs` (`state`,`next_at`);--> statement-breakpoint
CREATE TABLE `youtube_sources` (
	`item_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`source_id` text NOT NULL,
	`handle` text,
	`audio_only` integer DEFAULT true NOT NULL,
	`max_minutes` integer,
	`skip_shorts` integer DEFAULT true NOT NULL,
	`backfill_count` integer DEFAULT 10 NOT NULL,
	`last_listed_at` integer,
	`list_error` text,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `youtube_sources_kind_id_idx` ON `youtube_sources` (`kind`,`source_id`);--> statement-breakpoint
CREATE TABLE `youtube_videos` (
	`video_id` text NOT NULL,
	`item_id` text NOT NULL,
	`episode_id` text,
	`status` text NOT NULL,
	`duration_ms` integer,
	`is_short` integer,
	`live_status` text,
	`uploaded_at` integer,
	`segments_checked_at` integer,
	PRIMARY KEY(`item_id`, `video_id`),
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `youtube_videos_episode_idx` ON `youtube_videos` (`episode_id`);