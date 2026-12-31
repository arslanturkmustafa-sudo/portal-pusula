ALTER TABLE `work_task` ADD `assignee_name` varchar(191);--> statement-breakpoint
ALTER TABLE `work_task` ADD CONSTRAINT `chk_work_task_assignee_name` CHECK (`work_task`.`assignee_name` IS NULL OR (
      `work_task`.`assignee_user_account_id` IS NULL
      AND CHAR_LENGTH(`work_task`.`assignee_name`) BETWEEN 1 AND 191
      AND BINARY `work_task`.`assignee_name` = BINARY TRIM(`work_task`.`assignee_name`)
    ));