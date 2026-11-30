-- Signed-out sessions and revoked tokens are deleted from now on.
DELETE FROM `api_tokens` WHERE `revoked_at` IS NOT NULL;--> statement-breakpoint
DELETE FROM `sessions` WHERE `revoked_at` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `api_tokens` DROP COLUMN `revoked_at`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `revoked_at`;