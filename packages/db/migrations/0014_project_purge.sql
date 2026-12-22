ALTER TABLE `projects` ADD `purge_started_at` integer;--> statement-breakpoint
CREATE INDEX `projects_deleted_at_idx` ON `projects` (`deleted_at`);