CREATE TABLE `finance_statement_row` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`bank_account_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`credit_card_id` char(36) CHARACTER SET ascii COLLATE ascii_bin,
	`fingerprint` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`occurred_on` date NOT NULL,
	`description` varchar(500) NOT NULL,
	`amount` decimal(19,4) NOT NULL,
	`currency` char(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `finance_statement_row_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_finance_statement_row_bank` UNIQUE(`bank_account_id`,`fingerprint`),
	CONSTRAINT `uq_finance_statement_row_card` UNIQUE(`credit_card_id`,`fingerprint`),
	CONSTRAINT `chk_finance_statement_row_target` CHECK(
    (`finance_statement_row`.`bank_account_id` IS NULL) <> (`finance_statement_row`.`credit_card_id` IS NULL)
  ),
	CONSTRAINT `chk_finance_statement_row_values` CHECK(
    BINARY `finance_statement_row`.`fingerprint` REGEXP '^[0-9a-f]{64}$'
    AND BINARY `finance_statement_row`.`currency` REGEXP '^[A-Z]{3}$'
    AND `finance_statement_row`.`amount` <> 0
    AND CHAR_LENGTH(TRIM(`finance_statement_row`.`description`)) BETWEEN 1 AND 500
  )
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
ALTER TABLE `finance_statement_row` ADD CONSTRAINT `fk_finance_statement_row_bank` FOREIGN KEY (`bank_account_id`) REFERENCES `finance_account`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE `finance_statement_row` ADD CONSTRAINT `fk_finance_statement_row_card` FOREIGN KEY (`credit_card_id`) REFERENCES `credit_card`(`id`) ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX `idx_finance_statement_row_bank_date` ON `finance_statement_row` (`bank_account_id`,`occurred_on`,`id`);--> statement-breakpoint
CREATE INDEX `idx_finance_statement_row_card_date` ON `finance_statement_row` (`credit_card_id`,`occurred_on`,`id`);
