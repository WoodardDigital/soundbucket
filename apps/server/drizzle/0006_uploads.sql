CREATE TABLE `upload_files` (
	`id` text PRIMARY KEY NOT NULL,
	`upload_id` text NOT NULL,
	`idx` integer NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`size` integer NOT NULL,
	`bucket` text NOT NULL,
	`staging_key` text NOT NULL,
	`s3_upload_id` text,
	`content_type` text NOT NULL,
	`status` text NOT NULL,
	`reject_code` text,
	`final_key` text,
	`group_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`upload_id`) REFERENCES `uploads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `upload_files_upload_status_idx` ON `upload_files` (`upload_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `upload_files_upload_idx_unique` ON `upload_files` (`upload_id`,`idx`);--> statement-breakpoint
CREATE TABLE `uploaded_objects` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`library_id` text NOT NULL,
	`group_id` text NOT NULL,
	`key` text NOT NULL,
	`size` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`deleted_reason` text,
	`bucket` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `uploaded_objects_user_deleted_idx` ON `uploaded_objects` (`user_id`,`deleted_at`);--> statement-breakpoint
CREATE INDEX `uploaded_objects_group_id_idx` ON `uploaded_objects` (`group_id`);--> statement-breakpoint
CREATE INDEX `uploaded_objects_library_deleted_idx` ON `uploaded_objects` (`library_id`,`deleted_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `uploaded_objects_library_key_unique` ON `uploaded_objects` (`library_id`,`key`);--> statement-breakpoint
CREATE TABLE `uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`library_id` text NOT NULL,
	`status` text NOT NULL,
	`hints_json` text DEFAULT '{}' NOT NULL,
	`chunk_bytes` integer NOT NULL,
	`declared_bytes` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`completed_at` integer,
	`error` text,
	`scan_state` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `uploads_user_id_idx` ON `uploads` (`user_id`);--> statement-breakpoint
CREATE INDEX `uploads_library_id_idx` ON `uploads` (`library_id`);--> statement-breakpoint
CREATE INDEX `uploads_user_status_idx` ON `uploads` (`user_id`,`status`);--> statement-breakpoint
CREATE INDEX `uploads_status_expires_idx` ON `uploads` (`status`,`expires_at`);--> statement-breakpoint
ALTER TABLE `invites` ADD `max_libraries` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `invites` ADD `max_storage_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `libraries` ADD `owner_user_id` text REFERENCES users(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `libraries` ADD `bucket` text;--> statement-breakpoint
CREATE INDEX `libraries_owner_user_id_idx` ON `libraries` (`owner_user_id`);--> statement-breakpoint
ALTER TABLE `library_grants` ADD `can_upload` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `scan_runs` ADD `scope_json` text;--> statement-breakpoint
ALTER TABLE `users` ADD `max_libraries` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `max_storage_bytes` integer DEFAULT 0 NOT NULL;