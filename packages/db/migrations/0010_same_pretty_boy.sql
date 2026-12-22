CREATE TABLE `publishes` (
	`project_id` text NOT NULL,
	`provider` text NOT NULL,
	`workspace_id` text NOT NULL,
	`target` text NOT NULL,
	`last` text,
	`run_id` text NOT NULL,
	`revision_id` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`moved_to` text,
	`accepted_head` text,
	`created_by` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `provider`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `publishes_run_idx` ON `publishes` (`workspace_id`,`run_id`);