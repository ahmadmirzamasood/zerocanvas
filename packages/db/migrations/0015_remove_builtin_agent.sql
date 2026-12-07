-- The built-in agent is gone (no platform model key, no credits, no top-ups). Users' saved
-- Anthropic keys are deleted rather than kept unused (SECURITY: keep no secret longer than needed).
DROP TABLE `agent_runs`;--> statement-breakpoint
DROP TABLE `topups`;--> statement-breakpoint
DELETE FROM `integrations` WHERE `provider` = 'anthropic';
