PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_media` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`width` integer,
	`height` integer,
	`seconds` real,
	`see_through` integer DEFAULT false NOT NULL,
	`alt` text DEFAULT '' NOT NULL,
	`file_key` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_media`("id", "name", "kind", "mime", "size", "width", "height", "seconds", "see_through", "alt", "file_key", "created_at") SELECT "id", "name", "kind", "mime", "size", "width", "height", "seconds", "see_through", "alt", "file_key", "created_at" FROM `media`;--> statement-breakpoint
DROP TABLE `media`;--> statement-breakpoint
ALTER TABLE `__new_media` RENAME TO `media`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `media_file` ON `media` (`file_key`);