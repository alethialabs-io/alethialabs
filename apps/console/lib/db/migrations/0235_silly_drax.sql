CREATE TABLE "activity_last_seen" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"surface" text NOT NULL,
	"last_seen_activity_id" bigint,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "activity_last_seen_org_id_user_id_surface_pk" PRIMARY KEY("org_id","user_id","surface"),
	CONSTRAINT "activity_last_seen_surface" CHECK ("activity_last_seen"."surface" IN ('activity', 'notifications'))
);
--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "actor_kind" text;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "client" text;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "credential_ref" text;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "approval_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "component_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "event" text;--> statement-breakpoint
ALTER TABLE "activity_last_seen" ADD CONSTRAINT "activity_last_seen_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_authz_activity_org_env_ts_ms_id" ON "authz_activity_log" USING btree ("org_id","environment_id",date_trunc('milliseconds', ("ts" at time zone 'UTC')) desc,"id" DESC NULLS FIRST) WHERE environment_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_authz_activity_org_project_ts_ms_id" ON "authz_activity_log" USING btree ("org_id","project_id",date_trunc('milliseconds', ("ts" at time zone 'UTC')) desc,"id" DESC NULLS FIRST) WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_authz_activity_org_component_ts_ms_id" ON "authz_activity_log" USING btree ("org_id","component_id",date_trunc('milliseconds', ("ts" at time zone 'UTC')) desc,"id" DESC NULLS FIRST) WHERE component_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_authz_activity_org_actor_delegated" ON "authz_activity_log" USING btree ("org_id","actor_id",date_trunc('milliseconds', ("ts" at time zone 'UTC')) desc,"id" DESC NULLS FIRST) WHERE actor_kind IN ('agent', 'token');--> statement-breakpoint
CREATE INDEX "idx_authz_activity_org_request" ON "authz_activity_log" USING btree ("org_id","request_id") WHERE request_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD CONSTRAINT "authz_activity_actor_kind" CHECK ("authz_activity_log"."actor_kind" IN ('person', 'agent', 'token', 'git', 'system', 'staff'));--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD CONSTRAINT "authz_activity_via" CHECK ("authz_activity_log"."via" IN ('console', 'cli', 'mcp', 'assistant', 'api', 'git', 'schedule', 'runner'));--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD CONSTRAINT "authz_activity_actor_kind_id" CHECK (("authz_activity_log"."actor_kind" IS DISTINCT FROM 'system' OR "authz_activity_log"."actor_id" = '00000000-0000-0000-0000-000000000001') AND ("authz_activity_log"."actor_kind" IS DISTINCT FROM 'staff' OR "authz_activity_log"."actor_id" = '00000000-0000-0000-0000-000000000002'));--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD CONSTRAINT "authz_activity_event_name" CHECK ("authz_activity_log"."event" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$' AND char_length("authz_activity_log"."event") <= 100);--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD CONSTRAINT "authz_activity_text_bounds" CHECK (char_length("authz_activity_log"."client") <= 200 AND char_length("authz_activity_log"."credential_ref") <= 200 AND char_length("authz_activity_log"."request_id") <= 200);