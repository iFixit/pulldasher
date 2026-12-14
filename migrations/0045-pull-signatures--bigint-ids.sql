-- A signature's comment_id is the GitHub comment or review it came from, so it
-- needs a bigint too (0043, 0044). userid is a GitHub user id, still well
-- under 2^32, widened in the same table copy so it never needs another.
ALTER TABLE `pull_signatures` MODIFY COLUMN `comment_id` bigint unsigned NOT NULL, MODIFY COLUMN `userid` bigint unsigned NOT NULL;
