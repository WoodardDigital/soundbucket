PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_shares` (
	`id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`user_id` text NOT NULL,
	`library_id` text,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`kind` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`title` text NOT NULL,
	`subtitle` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`play_count` integer DEFAULT 0 NOT NULL,
	`last_played_at` integer,
	`built_at` integer,
	`build_error` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_shares`("id", "token", "user_id", "library_id", "target_type", "target_id", "kind", "start_ms", "end_ms", "title", "subtitle", "created_at", "expires_at", "revoked_at", "play_count", "last_played_at", "built_at", "build_error") SELECT "id", "token", "user_id", "library_id", "target_type", "target_id", "kind", "start_ms", "end_ms", "title", "subtitle", "created_at", "expires_at", "revoked_at", "play_count", "last_played_at", "built_at", "build_error" FROM `shares`;--> statement-breakpoint
DROP TABLE `shares`;--> statement-breakpoint
ALTER TABLE `__new_shares` RENAME TO `shares`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `shares_token_unique` ON `shares` (`token`);--> statement-breakpoint
CREATE INDEX `shares_user_created_idx` ON `shares` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `shares_expires_idx` ON `shares` (`expires_at`);--> statement-breakpoint
CREATE TABLE `share_tracks` (
	`share_id` text NOT NULL,
	`idx` integer NOT NULL,
	`track_id` text NOT NULL,
	`library_id` text NOT NULL,
	`title` text NOT NULL,
	`subtitle` text,
	`duration_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`built_at` integer,
	PRIMARY KEY(`share_id`, `idx`),
	FOREIGN KEY (`share_id`) REFERENCES `shares`(`id`) ON UPDATE no action ON DELETE cascade
);
