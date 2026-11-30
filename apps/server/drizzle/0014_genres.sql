CREATE TABLE `genres` (
	`id` text PRIMARY KEY NOT NULL,
	`library_id` text NOT NULL,
	`name` text NOT NULL,
	`norm_name` text NOT NULL,
	FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `genres_library_norm_name_uq` ON `genres` (`library_id`,`norm_name`);--> statement-breakpoint
CREATE TABLE `track_genres` (
	`track_id` text NOT NULL,
	`genre_id` text NOT NULL,
	`idx` integer NOT NULL,
	PRIMARY KEY(`track_id`, `idx`),
	FOREIGN KEY (`track_id`) REFERENCES `tracks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`genre_id`) REFERENCES `genres`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `track_genres_genre_id_idx` ON `track_genres` (`genre_id`);--> statement-breakpoint
ALTER TABLE `tracks` ADD `tags_version` integer DEFAULT 1 NOT NULL;