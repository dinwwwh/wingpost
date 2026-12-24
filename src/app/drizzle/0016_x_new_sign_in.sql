-- X ends OAuth 1.0a: its keys and sign-ins are of no use to the new one (OAuth 2.0).
DELETE FROM `secrets` WHERE `name` IN (
  SELECT 'channel:' || `id` || ':keys' FROM `channels` WHERE `platform` = 'x'
  UNION SELECT 'channel:' || `id` || ':token' FROM `channels` WHERE `platform` = 'x'
  UNION SELECT 'app:' || `app_id` || ':keys' FROM `channels` WHERE `platform` = 'x'
);
--> statement-breakpoint
UPDATE `channels` SET
  `status` = 'expired',
  `last_error` = 'X is ending the kind of sign-in this channel used. Follow the step-by-step guide to turn on the new one in your X app, then paste its Client ID and Client Secret and connect.'
WHERE `platform` = 'x' AND `account_name` IS NOT NULL;
