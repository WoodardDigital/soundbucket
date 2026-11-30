CREATE TABLE `music_request_watchers` (
	`request_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`request_id`, `user_id`),
	FOREIGN KEY (`request_id`) REFERENCES `music_requests`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `music_request_watchers_user_id_idx` ON `music_request_watchers` (`user_id`);--> statement-breakpoint
CREATE TABLE `music_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`mbid_release_group` text NOT NULL,
	`title` text NOT NULL,
	`artist_name` text NOT NULL,
	`year` integer,
	`album_type` text,
	`cover_url` text,
	`status` text NOT NULL,
	`lidarr_album_id` integer,
	`item_id` text,
	`decided_by` text,
	`decided_at` integer,
	`reason` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`sent_at` integer,
	`available_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `music_requests_open_mbid_idx` ON `music_requests` (`mbid_release_group`) WHERE status IN ('pending_approval','sent','downloading','imported','stalled');--> statement-breakpoint
CREATE INDEX `music_requests_user_id_idx` ON `music_requests` (`user_id`);--> statement-breakpoint
CREATE INDEX `music_requests_status_idx` ON `music_requests` (`status`);--> statement-breakpoint
CREATE INDEX `music_requests_item_id_idx` ON `music_requests` (`item_id`);--> statement-breakpoint
CREATE INDEX `music_requests_decided_by_idx` ON `music_requests` (`decided_by`);--> statement-breakpoint
ALTER TABLE `invites` ADD `music_requests` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `invites` ADD `music_requests_per_day` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `music_requests` text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `music_requests_per_day` integer;