CREATE TABLE `web_push_subscription` (
	`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`endpoint_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`workspace_code` varchar(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_account_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`credential_version` int unsigned NOT NULL,
	`endpoint` varchar(2048) NOT NULL,
	`p256dh` varchar(87) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`auth` varchar(22) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`vapid_key_id` char(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`label` varchar(80) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`expiration_at_utc` datetime(6),
	`last_accepted_at_utc` datetime(6),
	`last_error_code` varchar(32),
	`last_test_at_utc` datetime(6),
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	`updated_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `web_push_subscription_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_web_push_endpoint_hash` UNIQUE(`endpoint_hash`),
	CONSTRAINT `chk_web_push_identity` CHECK(OCTET_LENGTH(`web_push_subscription`.`id`) = 36
    AND BINARY `web_push_subscription`.`id` REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND OCTET_LENGTH(`web_push_subscription`.`user_account_id`) = 36
    AND BINARY `web_push_subscription`.`user_account_id` REGEXP '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND BINARY `web_push_subscription`.`endpoint_hash` REGEXP '^[0-9a-f]{64}$'
    AND BINARY `web_push_subscription`.`workspace_code` REGEXP '^[a-z][a-z0-9-]{2,39}$'
    AND BINARY `web_push_subscription`.`vapid_key_id` REGEXP '^[0-9a-f]{16}$'),
	CONSTRAINT `chk_web_push_state` CHECK(BINARY `web_push_subscription`.`status` IN ('active', 'revoked', 'expired')
    AND `web_push_subscription`.`credential_version` >= 1 AND CHAR_LENGTH(TRIM(`web_push_subscription`.`label`)) BETWEEN 1 AND 80),
	CONSTRAINT `chk_web_push_keys` CHECK(CHAR_LENGTH(`web_push_subscription`.`endpoint`) BETWEEN 10 AND 2048
    AND CHAR_LENGTH(`web_push_subscription`.`p256dh`) = 87 AND CHAR_LENGTH(`web_push_subscription`.`auth`) = 22),
	CONSTRAINT `chk_web_push_timeline` CHECK(`web_push_subscription`.`created_at_utc` <= `web_push_subscription`.`updated_at_utc`)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE INDEX `idx_web_push_recipient` ON `web_push_subscription` (`workspace_code`,`user_account_id`,`status`);
