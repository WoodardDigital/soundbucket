ALTER TABLE `tracks` ADD `origin_item_id` text;--> statement-breakpoint
CREATE INDEX `tracks_origin_item_idx` ON `tracks` (`origin_item_id`) WHERE origin_item_id IS NOT NULL;