-- Several accounts per platform, and apps (X or Facebook keys) that accounts share.
-- Channels keep their ids ("x", "facebook"), so posts, inbox and stats stay linked.
ALTER TABLE `channels` ADD `platform` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `channels` ADD `app_id` text;--> statement-breakpoint
-- Rows used to be made when a screen first asked; make sure each platform has one.
INSERT OR IGNORE INTO `channels` (`id`, `updated_at`)
  VALUES ('x', 0), ('facebook', 0), ('bluesky', 0), ('mastodon', 0);--> statement-breakpoint
UPDATE `channels` SET `platform` = `id`;--> statement-breakpoint
UPDATE `channels` SET `app_id` = `id` WHERE `id` IN ('x', 'facebook');--> statement-breakpoint
-- App keys move to the app; the account keeps its own.
INSERT INTO `secrets` (`name`, `value`, `updated_at`)
  SELECT 'app:x:keys', json_remove(`value`, '$.accessToken', '$.accessSecret'), `updated_at`
  FROM `secrets` WHERE `name` = 'channel:x:keys';--> statement-breakpoint
UPDATE `secrets` SET `value` = json_remove(`value`, '$.apiKey', '$.apiSecret') WHERE `name` = 'channel:x:keys';--> statement-breakpoint
UPDATE `secrets` SET `name` = 'app:facebook:keys' WHERE `name` = 'channel:facebook:keys';--> statement-breakpoint
-- Platforms that were never set up are no longer listed; "Add account" brings them back.
DELETE FROM `channels` WHERE `enabled` = 0
  AND NOT EXISTS (SELECT 1 FROM `secrets` WHERE `name` LIKE 'channel:' || `channels`.`id` || ':%' OR `name` = 'app:' || `channels`.`id` || ':keys')
  AND `id` NOT IN (SELECT `channel_id` FROM `post_targets` UNION SELECT `channel_id` FROM `inbox` UNION SELECT `channel_id` FROM `metrics`);
