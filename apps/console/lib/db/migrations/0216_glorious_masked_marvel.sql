CREATE TYPE "public"."tool_call_outcome" AS ENUM('ok', 'refused', 'error');--> statement-breakpoint
ALTER TABLE "agent_tool_calls" ADD COLUMN "outcome" "tool_call_outcome" DEFAULT 'ok' NOT NULL;