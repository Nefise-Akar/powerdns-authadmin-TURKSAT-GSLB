DROP TABLE `gslb_backends`;--> statement-breakpoint
DROP TABLE `gslb_regions`;--> statement-breakpoint
DROP TABLE `gslb_zones`;--> statement-breakpoint
DROP TABLE `gslb_records`;--> statement-breakpoint
DROP TABLE `gslb_record_presets`;--> statement-breakpoint
-- Hand-added: drop the retired "gslb.manage" permission from stored roles; the role editor rejects unknown permissions.
UPDATE `roles` SET `permissions` = (SELECT json_group_array(`value`) FROM json_each(`roles`.`permissions`) WHERE `value` <> 'gslb.manage') WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions`) WHERE `value` = 'gslb.manage');
