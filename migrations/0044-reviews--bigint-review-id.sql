-- GitHub's review ids passed 2^32 in 2026, as comment ids did (0043): a
-- bigint, so new reviews stop sharing the clamped id 4294967295.
ALTER TABLE `reviews` MODIFY COLUMN `review_id` bigint unsigned NOT NULL;
