CREATE TABLE `drive_oauth_pending` (
	`confirm_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`grant_enc` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`) REFERENCES `drive_credentials`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `drive_oauth_pending_expires_at_idx` ON `drive_oauth_pending` (`expires_at`);--> statement-breakpoint
CREATE INDEX `drive_oauth_pending_credential_id_idx` ON `drive_oauth_pending` (`credential_id`);--> statement-breakpoint
ALTER TABLE `drive_oauth_states` ADD `client` text DEFAULT 'web' NOT NULL;