CREATE TABLE `counted_links` (
	`code` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`post_id` text NOT NULL,
	`channel_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `counted_links_post` ON `counted_links` (`post_id`);--> statement-breakpoint
ALTER TABLE `post_targets` ADD `links_via` text;