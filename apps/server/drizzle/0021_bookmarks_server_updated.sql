ALTER TABLE `bookmarks` ADD `server_updated_at` integer;--> statement-breakpoint
UPDATE `bookmarks` SET `server_updated_at` = `updated_at` WHERE `server_updated_at` IS NULL;
