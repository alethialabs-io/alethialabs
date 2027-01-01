CREATE TABLE "deployment_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deployment_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid,
	"deployment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"sync" text,
	"health" text,
	"revision_id" uuid,
	"previous_revision_id" uuid,
	"action" text,
	"reason" text,
	"detail" text,
	"actor_kind" text,
	"actor_id" uuid,
	"via" text,
	"client" text,
	"credential_ref" text,
	"command_id" text,
	"approval_id" uuid,
	"job_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deployment_events_org_id_present" CHECK ("deployment_events"."org_id" IS NOT NULL),
	CONSTRAINT "deployment_events_kind" CHECK (kind IN ('observed', 'sync_started', 'sync_finished', 'sync_failed', 'sync_changed', 'health_changed', 'revision_changed', 'rolled_back', 'auto_sync_paused', 'auto_sync_resumed', 'restarted', 'operation_terminated', 'slept', 'woke', 'removed')),
	CONSTRAINT "deployment_events_sync" CHECK (sync IS NULL OR sync IN ('synced', 'out_of_sync', 'unknown')),
	CONSTRAINT "deployment_events_health" CHECK (health IS NULL OR health IN ('healthy', 'progressing', 'degraded', 'suspended', 'missing', 'asleep', 'unknown')),
	CONSTRAINT "deployment_events_action" CHECK (action IS NULL OR action IN ('refresh', 'hard_refresh', 'sync', 'restart', 'rollback', 'suspend_auto_sync', 'resume_auto_sync', 'terminate_operation', 'sleep', 'wake')),
	CONSTRAINT "deployment_events_reason_len" CHECK (char_length(reason) <= 1000),
	CONSTRAINT "deployment_events_detail_len" CHECK (char_length(detail) <= 1000),
	CONSTRAINT "deployment_events_actor_kind" CHECK (actor_kind IS NULL OR actor_kind IN ('person', 'agent', 'token', 'git', 'system', 'staff')),
	CONSTRAINT "deployment_events_via" CHECK (via IS NULL OR via IN ('console', 'cli', 'mcp', 'assistant', 'api', 'git', 'schedule', 'runner')),
	CONSTRAINT "deployment_events_actor_pair" CHECK ((actor_kind IS NULL) = (actor_id IS NULL)),
	CONSTRAINT "deployment_events_actor_kind_id" CHECK ((actor_kind IS DISTINCT FROM 'system' OR actor_id = '00000000-0000-0000-0000-000000000001') AND (actor_kind IS DISTINCT FROM 'staff' OR actor_id = '00000000-0000-0000-0000-000000000002')),
	CONSTRAINT "deployment_events_client_len" CHECK (char_length(client) <= 200),
	CONSTRAINT "deployment_events_credential_ref_len" CHECK (char_length(credential_ref) <= 200),
	CONSTRAINT "deployment_events_command_id_len" CHECK (char_length(command_id) <= 200)
);
--> statement-breakpoint
CREATE TABLE "deployment_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid,
	"deployment_id" uuid NOT NULL,
	"engine_history_id" text NOT NULL,
	"commit" text NOT NULL,
	"version" text,
	"images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_repo_url" text NOT NULL,
	"source_path" text NOT NULL,
	"target_revision" text NOT NULL,
	"started_at" timestamp with time zone,
	"deployed_at" timestamp with time zone NOT NULL,
	"automated" boolean NOT NULL,
	"commit_title" text,
	"commit_author_name" text,
	"commit_author_person_id" uuid,
	"committed_at" timestamp with time zone,
	"manifest_sha256" text,
	"actor_kind" text,
	"actor_id" uuid,
	"via" text,
	"client" text,
	"credential_ref" text,
	"command_id" text,
	"approval_id" uuid,
	"job_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deployment_revisions_deployment_history_key" UNIQUE("deployment_id","engine_history_id"),
	CONSTRAINT "deployment_revisions_deployment_id_id_key" UNIQUE("deployment_id","id"),
	CONSTRAINT "deployment_revisions_org_id_present" CHECK ("deployment_revisions"."org_id" IS NOT NULL),
	CONSTRAINT "deployment_revisions_commit" CHECK ("commit" ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
	CONSTRAINT "deployment_revisions_manifest_sha256" CHECK ("deployment_revisions"."manifest_sha256" IS NULL OR "deployment_revisions"."manifest_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "deployment_revisions_started_before_deployed" CHECK ("deployment_revisions"."started_at" IS NULL OR "deployment_revisions"."started_at" <= "deployment_revisions"."deployed_at"),
	CONSTRAINT "deployment_revisions_automated_no_command" CHECK (NOT "deployment_revisions"."automated" OR "deployment_revisions"."command_id" IS NULL),
	CONSTRAINT "deployment_revisions_engine_history_id_len" CHECK (char_length(engine_history_id) <= 200),
	CONSTRAINT "deployment_revisions_version_len" CHECK (char_length(version) <= 200),
	CONSTRAINT "deployment_revisions_commit_title_len" CHECK (char_length(commit_title) <= 500),
	CONSTRAINT "deployment_revisions_commit_author_name_len" CHECK (char_length(commit_author_name) <= 200),
	CONSTRAINT "deployment_revisions_actor_kind" CHECK (actor_kind IS NULL OR actor_kind IN ('person', 'agent', 'token', 'git', 'system', 'staff')),
	CONSTRAINT "deployment_revisions_via" CHECK (via IS NULL OR via IN ('console', 'cli', 'mcp', 'assistant', 'api', 'git', 'schedule', 'runner')),
	CONSTRAINT "deployment_revisions_actor_pair" CHECK ((actor_kind IS NULL) = (actor_id IS NULL)),
	CONSTRAINT "deployment_revisions_actor_kind_id" CHECK ((actor_kind IS DISTINCT FROM 'system' OR actor_id = '00000000-0000-0000-0000-000000000001') AND (actor_kind IS DISTINCT FROM 'staff' OR actor_id = '00000000-0000-0000-0000-000000000002')),
	CONSTRAINT "deployment_revisions_client_len" CHECK (char_length(client) <= 200),
	CONSTRAINT "deployment_revisions_credential_ref_len" CHECK (char_length(credential_ref) <= 200),
	CONSTRAINT "deployment_revisions_command_id_len" CHECK (char_length(command_id) <= 200)
);
--> statement-breakpoint
CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"service_id" uuid,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"engine" text NOT NULL,
	"engine_namespace" text NOT NULL,
	"engine_name" text NOT NULL,
	"source_repo_url" text NOT NULL,
	"source_path" text NOT NULL,
	"target_revision" text NOT NULL,
	"destination_namespace" text NOT NULL,
	"auto_sync" boolean NOT NULL,
	"self_heal" boolean NOT NULL,
	"prune" boolean NOT NULL,
	"preview_pull_request" integer,
	"preview_branch" text,
	"preview_idle_since" timestamp with time zone,
	"sync" text DEFAULT 'unknown' NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"sync_detail" text,
	"health_detail" text,
	"operation_phase" text DEFAULT 'none' NOT NULL,
	"operation_message" text,
	"operation_action" text,
	"operation_started_at" timestamp with time zone,
	"operation_finished_at" timestamp with time zone,
	"running_revision_id" uuid,
	"conditions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"observed_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deployments_org_id_present" CHECK ("deployments"."org_id" IS NOT NULL),
	CONSTRAINT "deployments_kind" CHECK (kind IN ('service', 'add_on', 'external')),
	CONSTRAINT "deployments_sync" CHECK (sync IN ('synced', 'out_of_sync', 'unknown')),
	CONSTRAINT "deployments_health" CHECK (health IN ('healthy', 'progressing', 'degraded', 'suspended', 'missing', 'asleep', 'unknown')),
	CONSTRAINT "deployments_operation_phase" CHECK (operation_phase IN ('none', 'running', 'terminating', 'succeeded', 'failed', 'error')),
	CONSTRAINT "deployments_operation_action" CHECK (operation_action IS NULL OR operation_action IN ('refresh', 'hard_refresh', 'sync', 'restart', 'rollback', 'suspend_auto_sync', 'resume_auto_sync', 'terminate_operation', 'sleep', 'wake')),
	CONSTRAINT "deployments_engine_name" CHECK ("deployments"."engine" ~ '^[a-z][a-z0-9_-]{0,39}$'),
	CONSTRAINT "deployments_service_kind" CHECK ("deployments"."service_id" IS NULL OR "deployments"."kind" = 'service'),
	CONSTRAINT "deployments_preview_pair" CHECK (("deployments"."preview_pull_request" IS NULL) = ("deployments"."preview_branch" IS NULL) AND ("deployments"."preview_pull_request" IS NOT NULL OR "deployments"."preview_idle_since" IS NULL)),
	CONSTRAINT "deployments_preview_pull_request" CHECK ("deployments"."preview_pull_request" IS NULL OR "deployments"."preview_pull_request" > 0),
	CONSTRAINT "deployments_name_len" CHECK (char_length(name) <= 253),
	CONSTRAINT "deployments_engine_ref_len" CHECK (char_length(engine_namespace) <= 253),
	CONSTRAINT "deployments_engine_name_len" CHECK (char_length(engine_name) <= 253),
	CONSTRAINT "deployments_detail_len" CHECK (char_length(sync_detail) <= 1000),
	CONSTRAINT "deployments_health_detail_len" CHECK (char_length(health_detail) <= 1000),
	CONSTRAINT "deployments_operation_message_len" CHECK (char_length(operation_message) <= 2000)
);
--> statement-breakpoint
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_revision_fk" FOREIGN KEY ("deployment_id","revision_id") REFERENCES "public"."deployment_revisions"("deployment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_previous_revision_fk" FOREIGN KEY ("deployment_id","previous_revision_id") REFERENCES "public"."deployment_revisions"("deployment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_revisions" ADD CONSTRAINT "deployment_revisions_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_revisions" ADD CONSTRAINT "deployment_revisions_commit_author_person_id_profiles_id_fk" FOREIGN KEY ("commit_author_person_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_revisions" ADD CONSTRAINT "deployment_revisions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_environment_id_project_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."project_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_service_id_project_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."project_services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_running_revision_fk" FOREIGN KEY ("id","running_revision_id") REFERENCES "public"."deployment_revisions"("deployment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_deployment_events_deployment" ON "deployment_events" USING btree ("deployment_id","occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_deployment_events_received_at" ON "deployment_events" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "idx_deployment_revisions_history" ON "deployment_revisions" USING btree ("deployment_id","deployed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_deployment_revisions_commit" ON "deployment_revisions" USING btree ("org_id","commit");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_deployments_live_unit" ON "deployments" USING btree ("environment_id","kind","name",coalesce("preview_pull_request", 0)) WHERE "deployments"."removed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_deployments_live_engine_ref" ON "deployments" USING btree ("environment_id","engine","engine_namespace","engine_name") WHERE "deployments"."removed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_deployments_project_env_name" ON "deployments" USING btree ("project_id","environment_id","name","id");--> statement-breakpoint
CREATE INDEX "idx_deployments_service" ON "deployments" USING btree ("service_id") WHERE "deployments"."service_id" IS NOT NULL;