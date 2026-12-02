ALTER TABLE `posts` ADD `save_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `posts_saveKey_unique` ON `posts` (`save_key`);