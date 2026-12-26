-- Mastodon is signed in to now: a pasted access token becomes that sign-in, so channels stay connected.
INSERT INTO `secrets` (`name`, `value`, `updated_at`)
SELECT 'channel:' || `channels`.`id` || ':token', json_object('access', json_extract(`keys`.`value`, '$.token')), `keys`.`updated_at`
  FROM `channels` JOIN `secrets` AS `keys` ON `keys`.`name` = 'channel:' || `channels`.`id` || ':keys'
  WHERE `channels`.`platform` = 'mastodon' AND json_extract(`keys`.`value`, '$.token') IS NOT NULL
ON CONFLICT (`name`) DO UPDATE SET `value` = json_set(`value`, '$.access', json_extract(`excluded`.`value`, '$.access'));
--> statement-breakpoint
UPDATE `secrets` SET `value` = json_remove(`value`, '$.token') WHERE `name` IN (
  SELECT 'channel:' || `id` || ':keys' FROM `channels` WHERE `platform` = 'mastodon'
);
