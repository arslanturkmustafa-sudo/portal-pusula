CREATE TABLE `customer_billable_expense` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`description` varchar(191) NOT NULL,
	`incurred_on` date NOT NULL,
	`document_number` varchar(64) NOT NULL DEFAULT '',
	`net_amount` decimal(19,4) NOT NULL,
	`vat_amount` decimal(19,4) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`void_reason` varchar(1000),
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `customer_billable_expense_id` PRIMARY KEY(`id`),
	CONSTRAINT `chk_customer_billable_expense_amounts` CHECK(`customer_billable_expense`.`net_amount` >= 0 AND `customer_billable_expense`.`vat_amount` >= 0 AND `customer_billable_expense`.`net_amount` + `customer_billable_expense`.`vat_amount` > 0 AND `customer_billable_expense`.`net_amount` + `customer_billable_expense`.`vat_amount` <= 999999999999999.9999),
	CONSTRAINT `chk_customer_billable_expense_status` CHECK(BINARY `customer_billable_expense`.`status` IN (BINARY 'active', BINARY 'voided') AND ((`customer_billable_expense`.`status` = 'active' AND `customer_billable_expense`.`void_reason` IS NULL) OR (`customer_billable_expense`.`status` = 'voided' AND CHAR_LENGTH(`customer_billable_expense`.`void_reason`) > 0)) AND `customer_billable_expense`.`version` >= 1)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `customer_reconciliation` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`customer_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`period_month` date NOT NULL,
	`snapshot` json NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'draft',
	`response_note` varchar(1000) NOT NULL DEFAULT '',
	`invoice_number` varchar(64) NOT NULL DEFAULT '',
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `customer_reconciliation_id` PRIMARY KEY(`id`),
	CONSTRAINT `chk_customer_reconciliation_status` CHECK(BINARY `customer_reconciliation`.`status` IN (BINARY 'draft', BINARY 'sent', BINARY 'approved', BINARY 'rejected', BINARY 'invoiced', BINARY 'cancelled') AND `customer_reconciliation`.`version` >= 1 AND (`customer_reconciliation`.`status` <> 'invoiced' OR CHAR_LENGTH(`customer_reconciliation`.`invoice_number`) > 0))
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
ALTER TABLE `customer_billable_expense` ADD CONSTRAINT `fk_customer_billable_expense_customer` FOREIGN KEY (`customer_id`) REFERENCES `customer`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `customer_reconciliation` ADD CONSTRAINT `fk_customer_reconciliation_customer` FOREIGN KEY (`customer_id`) REFERENCES `customer`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX `idx_customer_billable_expense_date` ON `customer_billable_expense` (`customer_id`,`incurred_on`);--> statement-breakpoint
CREATE INDEX `idx_customer_reconciliation_period` ON `customer_reconciliation` (`customer_id`,`period_month`);