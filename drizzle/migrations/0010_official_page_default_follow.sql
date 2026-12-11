-- Every user follows the official page from the start and can unfollow it. The existing accounts
-- follow the existing official page; new accounts and a new official page are handled by
-- DefaultFollows (src/api/utils/follows.ts).
INSERT OR IGNORE INTO `page_follows` (`user_id`, `page_id`)
SELECT `users`.`id`, `pages`.`id` FROM `users`, `pages` WHERE `pages`.`category` = 'official';
--> statement-breakpoint
UPDATE `pages`
SET `follower_count` = (SELECT count(*) FROM `page_follows` WHERE `page_follows`.`page_id` = `pages`.`id`)
WHERE `category` = 'official';
