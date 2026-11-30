ALTER TABLE `albums` ADD `mb_genres` text;--> statement-breakpoint
ALTER TABLE `tracks` ADD `has_tag_genres` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `tracks` SET `has_tag_genres` = 1 WHERE EXISTS (SELECT 1 FROM `track_genres` WHERE `track_genres`.`track_id` = `tracks`.`id`);
