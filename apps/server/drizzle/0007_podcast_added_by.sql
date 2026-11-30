ALTER TABLE `podcasts` ADD `added_by` text REFERENCES users(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `podcasts_added_by_idx` ON `podcasts` (`added_by`);
