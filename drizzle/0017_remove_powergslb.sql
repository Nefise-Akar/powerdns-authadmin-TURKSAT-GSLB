DROP TABLE "gslb_backends" CASCADE;--> statement-breakpoint
DROP TABLE "gslb_record_presets" CASCADE;--> statement-breakpoint
DROP TABLE "gslb_records" CASCADE;--> statement-breakpoint
DROP TABLE "gslb_regions" CASCADE;--> statement-breakpoint
DROP TABLE "gslb_zones" CASCADE;--> statement-breakpoint
-- Hand-added: drop the retired "gslb.manage" permission from stored roles; the role editor rejects unknown permissions.
UPDATE "roles" SET "permissions" = "permissions" - 'gslb.manage' WHERE "permissions" ? 'gslb.manage';
