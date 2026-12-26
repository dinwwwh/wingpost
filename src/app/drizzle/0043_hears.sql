ALTER TABLE `push_subs` ADD `hears` text DEFAULT 'news' NOT NULL;--> statement-breakpoint
UPDATE `push_subs` SET `hears` = 'problems' WHERE `problems_only`;--> statement-breakpoint
ALTER TABLE `push_subs` DROP COLUMN `problems_only`;