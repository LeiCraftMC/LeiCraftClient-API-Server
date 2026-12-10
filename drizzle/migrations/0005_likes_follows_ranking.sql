CREATE TABLE `page_follows` (
	`user_id` integer NOT NULL,
	`page_id` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `page_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_follows_page_id_idx` ON `page_follows` (`page_id`);--> statement-breakpoint
CREATE INDEX `page_follows_created_at_idx` ON `page_follows` (`created_at`);--> statement-breakpoint
CREATE TABLE `product_likes` (
	`user_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `product_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `product_likes_product_id_idx` ON `product_likes` (`product_id`);--> statement-breakpoint
CREATE INDEX `product_likes_created_at_idx` ON `product_likes` (`created_at`);--> statement-breakpoint
ALTER TABLE `pages` ADD `follower_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `preview_camera` text;--> statement-breakpoint
ALTER TABLE `products` ADD `like_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `use_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `save_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `score` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `trending_score` real DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `products_score_idx` ON `products` (`score`);--> statement-breakpoint
CREATE INDEX `products_trending_score_idx` ON `products` (`trending_score`);--> statement-breakpoint
CREATE INDEX `products_like_count_idx` ON `products` (`like_count`);--> statement-breakpoint
CREATE INDEX `products_use_count_idx` ON `products` (`use_count`);--> statement-breakpoint
CREATE INDEX `products_published_at_idx` ON `products` (`published_at`);