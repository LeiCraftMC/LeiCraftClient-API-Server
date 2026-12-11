DROP INDEX `product_likes_product_id_idx`;--> statement-breakpoint
CREATE INDEX `product_likes_product_id_created_at_idx` ON `product_likes` (`product_id`,`created_at`);--> statement-breakpoint
DROP INDEX `wardrobe_items_product_id_idx`;--> statement-breakpoint
CREATE INDEX `wardrobe_items_product_id_created_at_idx` ON `wardrobe_items` (`product_id`,`created_at`);