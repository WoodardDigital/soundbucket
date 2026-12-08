ALTER TABLE `youtube_jobs` ADD `claimed_at` integer;--> statement-breakpoint
ALTER TABLE `youtube_jobs` ADD `payload` text;--> statement-breakpoint
ALTER TABLE `youtube_jobs` ADD `result` text;--> statement-breakpoint
ALTER TABLE `youtube_videos` ADD `uploaded_exact` integer DEFAULT false NOT NULL;