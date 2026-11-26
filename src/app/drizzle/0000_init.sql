CREATE TABLE `channels` (
	`id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'off' NOT NULL,
	`account_name` text,
	`account_handle` text,
	`account_id` text,
	`last_test_at` integer,
	`last_error` text,
	`posting_times` text DEFAULT '[]' NOT NULL,
	`inbox_cursor` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `inbox` (
	`id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`remote_id` text NOT NULL,
	`thread_key` text NOT NULL,
	`post_id` text,
	`post_text` text,
	`author_name` text NOT NULL,
	`author_handle` text,
	`text` text NOT NULL,
	`mine` integer DEFAULT false NOT NULL,
	`reply_ref` text,
	`created_at` integer NOT NULL,
	`read` integer DEFAULT false NOT NULL,
	`done` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX `inbox_thread` ON `inbox` (`thread_key`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `inbox_channelId_remoteId_unique` ON `inbox` (`channel_id`,`remote_id`);--> statement-breakpoint
CREATE TABLE `mcp_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`token_id` text,
	`token_name` text,
	`tool` text NOT NULL,
	`ok` integer NOT NULL,
	`note` text,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `media` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`width` integer,
	`height` integer,
	`alt` text DEFAULT '' NOT NULL,
	`file_key` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `metrics` (
	`post_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`impressions` integer DEFAULT 0 NOT NULL,
	`likes` integer DEFAULT 0 NOT NULL,
	`reposts` integer DEFAULT 0 NOT NULL,
	`replies` integer DEFAULT 0 NOT NULL,
	`clicks` integer DEFAULT 0 NOT NULL,
	`fetched_at` integer NOT NULL,
	PRIMARY KEY(`post_id`, `channel_id`)
);
--> statement-breakpoint
CREATE TABLE `post_media` (
	`post_id` text NOT NULL,
	`media_id` text NOT NULL,
	`position` integer NOT NULL,
	`alt` text,
	PRIMARY KEY(`post_id`, `media_id`),
	FOREIGN KEY (`post_id`) REFERENCES `posts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`media_id`) REFERENCES `media`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `post_targets` (
	`post_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`text_override` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`remote_id` text,
	`remote_url` text,
	`remote_parts` text,
	`error` text,
	`published_at` integer,
	PRIMARY KEY(`post_id`, `channel_id`),
	FOREIGN KEY (`post_id`) REFERENCES `posts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `posts` (
	`id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`text` text DEFAULT '' NOT NULL,
	`thread` text DEFAULT '[]' NOT NULL,
	`first_comment` text,
	`scheduled_at` integer,
	`published_at` integer,
	`fail_reason` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_try_at` integer,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `posts_sched` ON `posts` (`status`,`scheduled_at`);--> statement-breakpoint
CREATE TABLE `push_subs` (
	`endpoint` text PRIMARY KEY NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`session_id` text,
	`created_at` integer NOT NULL
);
