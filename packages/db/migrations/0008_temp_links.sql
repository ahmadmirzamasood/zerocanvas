CREATE TABLE `temp_links` (
	`project_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`host` text NOT NULL,
	`build_id` text,
	`next_build_id` text,
	`password_hash` text,
	`badge` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `temp_links_host_unique` ON `temp_links` (`host`);--> statement-breakpoint
CREATE INDEX `temp_links_workspace_idx` ON `temp_links` (`workspace_id`,`expires_at`);