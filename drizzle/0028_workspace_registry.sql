CREATE TABLE `workspace_registry` (
	`code` varchar(40) NOT NULL,
	`display_name` varchar(191) NOT NULL,
	`database_name` varchar(64) NOT NULL,
	`credentials` text NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'provisioning',
	`version` int unsigned NOT NULL DEFAULT 1,
	`created_at_utc` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
	CONSTRAINT `workspace_registry_code` PRIMARY KEY(`code`),
	CONSTRAINT `uq_workspace_database` UNIQUE(`database_name`),
	CONSTRAINT `chk_workspace_code` CHECK(BINARY `workspace_registry`.`code` REGEXP '^[a-z][a-z0-9-]{2,39}$' AND BINARY `workspace_registry`.`code` <> BINARY 'default'),
	CONSTRAINT `chk_workspace_status` CHECK(`workspace_registry`.`status` IN ('provisioning', 'active', 'disabled'))
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
