CREATE TABLE `zone_favorites` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`server_id` text,
	`cluster_id` text,
	`zone_name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `pdns_servers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`cluster_id`) REFERENCES `pdns_clusters`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "zone_favorites_scope_check" CHECK(("zone_favorites"."server_id" IS NULL) <> ("zone_favorites"."cluster_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `zone_favorites_server_unique_idx` ON `zone_favorites` (`user_id`,`server_id`,`zone_name`) WHERE "zone_favorites"."server_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `zone_favorites_cluster_unique_idx` ON `zone_favorites` (`user_id`,`cluster_id`,`zone_name`) WHERE "zone_favorites"."cluster_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `zone_favorites_user_idx` ON `zone_favorites` (`user_id`);