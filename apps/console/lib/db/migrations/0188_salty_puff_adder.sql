CREATE TABLE "test_organization" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"flagged_by_email" text NOT NULL,
	"flagged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"usage_preset" text DEFAULT 'fresh' NOT NULL,
	"phantom_runner_minutes" integer DEFAULT 0 NOT NULL,
	"phantom_daily_jobs" integer DEFAULT 0 NOT NULL,
	"phantom_inflight_jobs" integer DEFAULT 0 NOT NULL,
	"phantom_ai_session_credits" integer DEFAULT 0 NOT NULL,
	"phantom_ai_weekly_credits" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "test_organization_preset_known" CHECK (usage_preset IN ('fresh', 'near', 'over')),
	CONSTRAINT "test_organization_phantoms_non_negative" CHECK (phantom_runner_minutes >= 0 AND phantom_daily_jobs >= 0 AND phantom_inflight_jobs >= 0 AND phantom_ai_session_credits >= 0 AND phantom_ai_weekly_credits >= 0)
);
--> statement-breakpoint
ALTER TABLE "test_organization" ADD CONSTRAINT "test_organization_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;