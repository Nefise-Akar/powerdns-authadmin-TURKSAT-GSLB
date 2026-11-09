CREATE TABLE "zone_favorites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"server_id" uuid,
	"cluster_id" uuid,
	"zone_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zone_favorites_scope_check" CHECK (("zone_favorites"."server_id" IS NULL) <> ("zone_favorites"."cluster_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "zone_favorites" ADD CONSTRAINT "zone_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zone_favorites" ADD CONSTRAINT "zone_favorites_server_id_pdns_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."pdns_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zone_favorites" ADD CONSTRAINT "zone_favorites_cluster_id_pdns_clusters_id_fk" FOREIGN KEY ("cluster_id") REFERENCES "public"."pdns_clusters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "zone_favorites_server_unique_idx" ON "zone_favorites" USING btree ("user_id","server_id","zone_name") WHERE "zone_favorites"."server_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "zone_favorites_cluster_unique_idx" ON "zone_favorites" USING btree ("user_id","cluster_id","zone_name") WHERE "zone_favorites"."cluster_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "zone_favorites_user_idx" ON "zone_favorites" USING btree ("user_id");