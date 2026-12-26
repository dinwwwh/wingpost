-- Mastodon is signed in to now: a pasted access token becomes that sign-in, so channels stay connected.
UPDATE `secrets` SET `value` = json_set(`value`, '$.access', `k`.`access`)
FROM (
  SELECT 'channel:' || `channels`.`id` || ':token' AS `name`, json_extract(`secrets`.`value`, '$.token') AS `access`
  FROM `channels` JOIN `secrets` ON `secrets`.`name` = 'channel:' || `channels`.`id` || ':keys'
  WHERE `channels`.`platform` = 'mastodon'
) AS `k`
WHERE `secrets`.`name` = `k`.`name` AND `k`.`access` IS NOT NULL;
--> statement-breakpoint
UPDATE `secrets` SET `value` = json_remove(`value`, '$.token') WHERE `name` IN (
  SELECT 'channel:' || `id` || ':keys' FROM `channels` WHERE `platform` = 'mastodon'
);
