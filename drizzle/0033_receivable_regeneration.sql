ALTER TABLE `receivable` ADD `active_period_month` date GENERATED ALWAYS AS (CASE WHEN record_state = 'active' THEN period_month ELSE NULL END) STORED;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_receivable_active_contract_month` ON `receivable` (`contract_id`,`source_type`,`active_period_month`);--> statement-breakpoint
DROP INDEX `uq_receivable_contract_month` ON `receivable`;
