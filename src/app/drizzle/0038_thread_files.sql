ALTER TABLE `post_media` ADD `part` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `posts` SET `thread` = (SELECT json_group_array(value) FROM json_each(`thread`) WHERE trim(value, char(9, 10, 13, 32)) <> '') WHERE EXISTS (SELECT 1 FROM json_each(`thread`) WHERE trim(value, char(9, 10, 13, 32)) = '');
