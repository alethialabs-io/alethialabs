ALTER TABLE "jobs" ADD COLUMN "requested_via" text;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD COLUMN "opened_via" text;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD COLUMN "opened_for_user_id" uuid;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD COLUMN "agent_hint" text;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD CONSTRAINT "git_pull_requests_opened_via_shape" CHECK (opened_via IS NULL OR (opened_via ~ '^(board|cli|push|rescan|mcp:[^[:cntrl:]]+)$' AND char_length(opened_via) <= 516));--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD CONSTRAINT "git_pull_requests_agent_hint_length" CHECK (agent_hint IS NULL OR char_length(agent_hint) <= 128);