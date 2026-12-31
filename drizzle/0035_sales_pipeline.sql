CREATE TABLE `sales_contact` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`name` varchar(191) NOT NULL,
	`role` varchar(191) NOT NULL,
	`email` varchar(254) NOT NULL,
	`phone` varchar(32) NOT NULL,
	`source` varchar(1000) NOT NULL,
	`evidence` varchar(16) NOT NULL,
	`active` tinyint unsigned NOT NULL DEFAULT 1,
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_contact_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_contact_identity` UNIQUE(`id`,`customer_id`),
	CONSTRAINT `chk_sales_contact_state` CHECK(BINARY `sales_contact`.`evidence` IN ('published', 'inferred', 'delivered') AND `sales_contact`.`active` IN (0, 1) AND `sales_contact`.`version` >= 1 AND CHAR_LENGTH(TRIM(`sales_contact`.`name`)) > 0 AND (`sales_contact`.`evidence` <> 'delivered' OR CHAR_LENGTH(`sales_contact`.`email`) > 0))
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_firm_profile` (
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`relationship` varchar(16) NOT NULL DEFAULT 'prospect',
	`website` varchar(500) NOT NULL,
	`source` varchar(1000) NOT NULL,
	`rationale` varchar(2000) NOT NULL,
	`sector` varchar(100) NOT NULL,
	`activities` json NOT NULL,
	`tags` json NOT NULL,
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_firm_profile_customer_id` PRIMARY KEY(`customer_id`),
	CONSTRAINT `chk_sales_profile_state` CHECK(BINARY `sales_firm_profile`.`relationship` IN ('prospect', 'customer') AND `sales_firm_profile`.`version` >= 1 AND `sales_firm_profile`.`updated_at_utc` >= `sales_firm_profile`.`created_at_utc`)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_interaction` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`record_order` int unsigned AUTO_INCREMENT NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`project_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`opportunity_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`contact_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`parent_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`channel` varchar(16) NOT NULL,
	`direction` varchar(16) NOT NULL,
	`occurred_at_utc` datetime(6),
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`address` varchar(254) NOT NULL,
	`contact_name` varchar(191) NOT NULL,
	`subject` varchar(191) NOT NULL,
	`summary` varchar(4000) NOT NULL,
	`document_ref` varchar(1000) NOT NULL,
	`status` varchar(24) NOT NULL,
	CONSTRAINT `sales_interaction_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_interaction_order` UNIQUE(`record_order`),
	CONSTRAINT `chk_sales_interaction_state` CHECK(BINARY `sales_interaction`.`channel` IN ('email', 'phone', 'meeting') AND BINARY `sales_interaction`.`direction` IN ('outbound', 'inbound', 'note') AND BINARY `sales_interaction`.`status` IN ('not_sent', 'unknown', 'address_missing', 'delivered', 'opened', 'negative', 'positive') AND CHAR_LENGTH(TRIM(`sales_interaction`.`subject`)) > 0)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_offer` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`project_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`opportunity_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`offer_number` varchar(64) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'draft',
	`current_revision` int unsigned NOT NULL DEFAULT 1,
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_offer_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_offer_number` UNIQUE(`offer_number`),
	CONSTRAINT `chk_sales_offer_state` CHECK(BINARY `sales_offer`.`status` IN ('draft', 'sent', 'accepted', 'rejected', 'withdrawn') AND `sales_offer`.`version` >= 1 AND `sales_offer`.`current_revision` >= 1)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_offer_event` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`offer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`revision` int unsigned NOT NULL,
	`offer_version` int unsigned NOT NULL,
	`status` varchar(16) NOT NULL,
	`occurred_at_utc` datetime(6),
	`note` varchar(2000) NOT NULL,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_offer_event_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_offer_event_version` UNIQUE(`offer_id`,`offer_version`),
	CONSTRAINT `chk_sales_offer_event_status` CHECK(BINARY `sales_offer_event`.`status` IN ('draft', 'sent', 'accepted', 'rejected', 'withdrawn') AND `sales_offer_event`.`offer_version` >= 1)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_offer_revision` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`offer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`revision` int unsigned NOT NULL,
	`snapshot` json NOT NULL,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_offer_revision_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_offer_revision` UNIQUE(`offer_id`,`revision`),
	CONSTRAINT `chk_sales_revision_number` CHECK(`sales_offer_revision`.`revision` >= 1)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_opportunity` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`project_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`title` varchar(191) NOT NULL,
	`stage` varchar(24) NOT NULL,
	`note` varchar(4000) NOT NULL,
	`task_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_opportunity_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_opportunity_identity` UNIQUE(`id`,`customer_id`,`project_id`),
	CONSTRAINT `chk_sales_opportunity_state` CHECK(BINARY `sales_opportunity`.`stage` IN ('candidate', 'contacted', 'meeting', 'discovery', 'proposal', 'negotiation', 'won', 'lost', 'on_hold') AND `sales_opportunity`.`version` >= 1 AND CHAR_LENGTH(TRIM(`sales_opportunity`.`title`)) > 0)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_taxonomy` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`kind` varchar(16) NOT NULL,
	`label` varchar(100) NOT NULL,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_taxonomy_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_sales_taxonomy_kind_label` UNIQUE(`kind`,`label`),
	CONSTRAINT `chk_sales_taxonomy_kind` CHECK(BINARY `sales_taxonomy`.`kind` IN ('sector', 'activity', 'tag') AND CHAR_LENGTH(TRIM(`sales_taxonomy`.`label`)) > 0)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `sales_template` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`name` varchar(191) NOT NULL,
	`content` json NOT NULL,
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `sales_template_id` PRIMARY KEY(`id`),
	CONSTRAINT `chk_sales_template_state` CHECK(`sales_template`.`version` >= 1 AND CHAR_LENGTH(TRIM(`sales_template`.`name`)) > 0)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
ALTER TABLE `sales_contact` ADD CONSTRAINT `fk_sales_contact_customer` FOREIGN KEY (`customer_id`) REFERENCES `customer`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_firm_profile` ADD CONSTRAINT `fk_sales_profile_customer` FOREIGN KEY (`customer_id`) REFERENCES `customer`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_interaction` ADD CONSTRAINT `fk_sales_interaction_binding` FOREIGN KEY (`customer_id`,`project_id`) REFERENCES `customer_project`(`customer_id`,`project_id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_interaction` ADD CONSTRAINT `fk_sales_interaction_opportunity` FOREIGN KEY (`opportunity_id`,`customer_id`,`project_id`) REFERENCES `sales_opportunity`(`id`,`customer_id`,`project_id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_interaction` ADD CONSTRAINT `fk_sales_interaction_contact` FOREIGN KEY (`contact_id`,`customer_id`) REFERENCES `sales_contact`(`id`,`customer_id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_offer` ADD CONSTRAINT `fk_sales_offer_opportunity` FOREIGN KEY (`opportunity_id`,`customer_id`,`project_id`) REFERENCES `sales_opportunity`(`id`,`customer_id`,`project_id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_offer_event` ADD CONSTRAINT `fk_sales_event_revision` FOREIGN KEY (`offer_id`,`revision`) REFERENCES `sales_offer_revision`(`offer_id`,`revision`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_offer_revision` ADD CONSTRAINT `fk_sales_revision_offer` FOREIGN KEY (`offer_id`) REFERENCES `sales_offer`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_opportunity` ADD CONSTRAINT `fk_sales_opportunity_binding` FOREIGN KEY (`customer_id`,`project_id`) REFERENCES `customer_project`(`customer_id`,`project_id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `sales_opportunity` ADD CONSTRAINT `fk_sales_opportunity_task` FOREIGN KEY (`task_id`) REFERENCES `work_task`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX `idx_sales_contact_customer` ON `sales_contact` (`customer_id`,`active`);--> statement-breakpoint
CREATE INDEX `idx_sales_interaction_scope` ON `sales_interaction` (`customer_id`,`project_id`,`created_at_utc`);--> statement-breakpoint
CREATE INDEX `idx_sales_offer_scope` ON `sales_offer` (`customer_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `idx_sales_opportunity_scope` ON `sales_opportunity` (`customer_id`,`project_id`,`stage`);