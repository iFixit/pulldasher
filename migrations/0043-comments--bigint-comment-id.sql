-- GitHub's comment ids passed 2^32 in 2026. In an `int unsigned` column the
-- server (not in strict mode) clamped every new one to 4294967295, so a
-- repo's new comments shared one row and overwrote each other; a strict
-- server refuses them. A bigint holds them. The primary key and indexes stay
-- as they are. Changing a column's type copies the table, blocking writes
-- for the few seconds that takes. One statement per file (see 0034).
ALTER TABLE `comments` MODIFY COLUMN `comment_id` bigint unsigned NOT NULL;
