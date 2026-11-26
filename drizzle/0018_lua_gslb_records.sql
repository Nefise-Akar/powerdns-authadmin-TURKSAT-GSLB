CREATE TABLE "lua_gslb_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid,
	"cluster_id" uuid,
	"zone_name" text NOT NULL,
	"name" text NOT NULL,
	"settings" jsonb NOT NULL,
	"pending_settings" jsonb,
	"snapshot" jsonb NOT NULL,
	"state" text NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lua_gslb_records_scope_check" CHECK (("lua_gslb_records"."server_id" IS NULL) <> ("lua_gslb_records"."cluster_id" IS NULL)),
	CONSTRAINT "lua_gslb_records_state_check" CHECK ("lua_gslb_records"."state" IN ('enabling', 'active', 'updating', 'disabling'))
);
--> statement-breakpoint
ALTER TABLE "lua_gslb_records" ADD CONSTRAINT "lua_gslb_records_server_id_pdns_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."pdns_servers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lua_gslb_records" ADD CONSTRAINT "lua_gslb_records_cluster_id_pdns_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."pdns_clusters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lua_gslb_records" ADD CONSTRAINT "lua_gslb_records_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lua_gslb_records" ADD CONSTRAINT "lua_gslb_records_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lua_gslb_records_server_unique_idx" ON "lua_gslb_records" USING btree ("server_id","zone_name","name") WHERE "lua_gslb_records"."server_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "lua_gslb_records_cluster_unique_idx" ON "lua_gslb_records" USING btree ("cluster_id","zone_name","name") WHERE "lua_gslb_records"."cluster_id" IS NOT NULL;