CREATE TABLE `lua_gslb_records` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text,
	`cluster_id` text,
	`zone_name` text NOT NULL,
	`name` text NOT NULL,
	`settings` text NOT NULL,
	`pending_settings` text,
	`snapshot` text NOT NULL,
	`state` text NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `pdns_servers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`cluster_id`) REFERENCES `pdns_clusters`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "lua_gslb_records_scope_check" CHECK(("lua_gslb_records"."server_id" IS NULL) <> ("lua_gslb_records"."cluster_id" IS NULL)),
	CONSTRAINT "lua_gslb_records_state_check" CHECK("lua_gslb_records"."state" IN ('enabling', 'active', 'updating', 'disabling'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lua_gslb_records_server_unique_idx` ON `lua_gslb_records` (`server_id`,`zone_name`,`name`) WHERE "lua_gslb_records"."server_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `lua_gslb_records_cluster_unique_idx` ON `lua_gslb_records` (`cluster_id`,`zone_name`,`name`) WHERE "lua_gslb_records"."cluster_id" IS NOT NULL;