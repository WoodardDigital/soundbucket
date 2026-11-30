CREATE TABLE `home_hidden_episodes` (
	`user_id` text NOT NULL,
	`episode_id` text NOT NULL,
	`hidden_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `episode_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `home_hidden_episodes_episode_idx` ON `home_hidden_episodes` (`episode_id`);