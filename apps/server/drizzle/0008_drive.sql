CREATE TABLE `drive_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mode` text NOT NULL,
	`label` text NOT NULL,
	`scope_level` text NOT NULL,
	`client_enc` text,
	`refresh_enc` text,
	`sa_email` text,
	`account_email` text,
	`account_id` text,
	`status` text NOT NULL,
	`status_detail` text,
	`granted_scopes` text,
	`connected_at` integer,
	`last_ok_at` integer,
	`last_error_at` integer,
	`last_error_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `drive_credentials_user_id_idx` ON `drive_credentials` (`user_id`);--> statement-breakpoint
CREATE TABLE `drive_nodes` (
	`library_id` text NOT NULL,
	`file_id` text NOT NULL,
	`parent_id` text,
	`name` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer,
	`md5` text,
	`modified` integer,
	`created` integer,
	`trashed` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`library_id`, `file_id`),
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `drive_nodes_library_parent_idx` ON `drive_nodes` (`library_id`,`parent_id`);--> statement-breakpoint
CREATE TABLE `drive_oauth_states` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`verifier_enc` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`credential_id`) REFERENCES `drive_credentials`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `drive_oauth_states_expires_at_idx` ON `drive_oauth_states` (`expires_at`);--> statement-breakpoint
CREATE INDEX `drive_oauth_states_user_id_idx` ON `drive_oauth_states` (`user_id`);--> statement-breakpoint
CREATE INDEX `drive_oauth_states_credential_id_idx` ON `drive_oauth_states` (`credential_id`);--> statement-breakpoint
CREATE TABLE `drive_picks` (
	`library_id` text NOT NULL,
	`file_id` text NOT NULL,
	`name` text NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`library_id`, `file_id`),
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `drive_sync_state` (
	`library_id` text PRIMARY KEY NOT NULL,
	`start_page_token` text,
	`last_changes_at` integer,
	`last_full_at` integer,
	`last_error` text,
	`pending_scope_json` text,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `invites` ADD `can_use_drive` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `invites` ADD `max_drive_libraries` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `storage_type` text DEFAULT 's3' NOT NULL;--> statement-breakpoint
ALTER TABLE `libraries` ADD `credential_id` text REFERENCES drive_credentials(id);--> statement-breakpoint
ALTER TABLE `libraries` ADD `storage_config_json` text;--> statement-breakpoint
CREATE INDEX `libraries_credential_id_idx` ON `libraries` (`credential_id`);--> statement-breakpoint
ALTER TABLE `upload_files` ADD `remote_id` text;--> statement-breakpoint
ALTER TABLE `upload_files` ADD `remote_session_enc` text;--> statement-breakpoint
ALTER TABLE `upload_files` ADD `received_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `uploaded_objects` ADD `remote_id` text;--> statement-breakpoint
ALTER TABLE `uploaded_objects` ADD `counts_toward_quota` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `can_use_drive` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `max_drive_libraries` integer;--> statement-breakpoint
CREATE TRIGGER `libraries_gdrive_invariant_insert` BEFORE INSERT ON `libraries`
WHEN NEW.storage_type = 'gdrive' AND (NEW.owner_user_id IS NULL OR NEW.credential_id IS NULL)
BEGIN SELECT RAISE(ABORT, 'a gdrive library needs an owner and a credential'); END;--> statement-breakpoint
CREATE TRIGGER `libraries_gdrive_invariant_update` BEFORE UPDATE ON `libraries`
WHEN NEW.storage_type = 'gdrive' AND (NEW.owner_user_id IS NULL OR NEW.credential_id IS NULL)
BEGIN SELECT RAISE(ABORT, 'a gdrive library needs an owner and a credential'); END;
