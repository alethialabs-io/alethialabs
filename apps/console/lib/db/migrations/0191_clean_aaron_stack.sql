CREATE TYPE "public"."design_proposal_origin" AS ENUM('scan', 'rescan', 'agent');--> statement-breakpoint
CREATE TYPE "public"."design_proposal_status" AS ENUM('scanning', 'failed', 'ready', 'closed');--> statement-breakpoint
CREATE TYPE "public"."git_account_type" AS ENUM('user', 'organization');--> statement-breakpoint
CREATE TYPE "public"."git_installation_status" AS ENUM('pending_owner', 'active', 'suspended', 'removed');--> statement-breakpoint
CREATE TYPE "public"."git_pr_plan_status" AS ENUM('queued', 'running', 'succeeded', 'failed', 'skipped', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."git_pull_request_kind" AS ENUM('proposal', 'change', 'external');--> statement-breakpoint
CREATE TYPE "public"."git_pull_request_state" AS ENUM('open', 'closed', 'merged');--> statement-breakpoint
CREATE TYPE "public"."git_repository_selection" AS ENUM('all', 'selected');--> statement-breakpoint
CREATE TYPE "public"."git_webhook_outcome" AS ENUM('received', 'processed', 'ignored', 'failed');--> statement-breakpoint
CREATE TYPE "public"."project_management_mode" AS ENUM('ui', 'git');--> statement-breakpoint
ALTER TYPE "public"."provision_job_type" ADD VALUE 'DESIGN_FILE';--> statement-breakpoint
CREATE TABLE "design_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid,
	"origin" "design_proposal_origin" NOT NULL,
	"status" "design_proposal_status" NOT NULL,
	"scan_job_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"inferred_stacks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"changeset" jsonb,
	"failure" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cached_input_tokens" integer,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_proposals_revision_nonnegative" CHECK ("design_proposals"."revision" >= 0),
	CONSTRAINT "design_proposals_ready_has_changeset" CHECK ("design_proposals"."status" <> 'ready' OR "design_proposals"."changeset" IS NOT NULL),
	CONSTRAINT "design_proposals_failed_has_failure" CHECK ("design_proposals"."status" <> 'failed' OR "design_proposals"."failure" IS NOT NULL),
	CONSTRAINT "design_proposals_tokens_nonnegative" CHECK (coalesce("design_proposals"."input_tokens", 0) >= 0 AND coalesce("design_proposals"."output_tokens", 0) >= 0 AND coalesce("design_proposals"."cached_input_tokens", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "git_app_registrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"host" text NOT NULL,
	"api_base_url" text NOT NULL,
	"app_id" text NOT NULL,
	"slug" text NOT NULL,
	"client_id" text NOT NULL,
	"secrets" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_app_registrations_host_app_id_key" UNIQUE("host","app_id"),
	CONSTRAINT "git_app_registrations_host_slug_key" UNIQUE("host","slug")
);
--> statement-breakpoint
CREATE TABLE "git_installation_repos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"git_installation_id" uuid NOT NULL,
	"org_id" uuid,
	"provider_repo_id" text NOT NULL,
	"full_name" text NOT NULL,
	"default_branch" text NOT NULL,
	"private" boolean NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_installation_repos_installation_repo_key" UNIQUE("git_installation_id","provider_repo_id"),
	CONSTRAINT "git_installation_repos_org_id_present" CHECK ("git_installation_repos"."org_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "git_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"registration_id" uuid,
	"installation_id" text NOT NULL,
	"account_id" text NOT NULL,
	"account_login" text NOT NULL,
	"account_type" "git_account_type" NOT NULL,
	"repository_selection" "git_repository_selection" NOT NULL,
	"org_id" uuid NOT NULL,
	"installed_by" uuid NOT NULL,
	"status" "git_installation_status" NOT NULL,
	"permissions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "git_pr_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"org_id" uuid,
	"environment_id" uuid NOT NULL,
	"head_sha" text NOT NULL,
	"file_blob_sha" text NOT NULL,
	"design_revision" text,
	"plan_job_id" uuid,
	"plan_sha256" text,
	"status" "git_pr_plan_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_pr_plans_pull_request_env_head_key" UNIQUE("pull_request_id","environment_id","head_sha"),
	CONSTRAINT "git_pr_plans_org_id_present" CHECK ("git_pr_plans"."org_id" IS NOT NULL),
	CONSTRAINT "git_pr_plans_head_sha_commit" CHECK (head_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
	CONSTRAINT "git_pr_plans_plan_sha256_hex" CHECK ("git_pr_plans"."plan_sha256" IS NULL OR "git_pr_plans"."plan_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "git_pull_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"org_id" uuid,
	"number" integer NOT NULL,
	"head_sha" text NOT NULL,
	"base_ref" text NOT NULL,
	"state" "git_pull_request_state" NOT NULL,
	"kind" "git_pull_request_kind" NOT NULL,
	"proposal_id" uuid,
	"check_run_id" text,
	"comment_id" text,
	"is_fork" boolean NOT NULL,
	"author_id" text,
	"author_login" text,
	"merged_by_id" text,
	"merged_by_login" text,
	"merge_commit_sha" text,
	"merged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_pull_requests_repo_number_key" UNIQUE("repo_id","number"),
	CONSTRAINT "git_pull_requests_org_id_present" CHECK ("git_pull_requests"."org_id" IS NOT NULL),
	CONSTRAINT "git_pull_requests_number_positive" CHECK ("git_pull_requests"."number" > 0),
	CONSTRAINT "git_pull_requests_head_sha_commit" CHECK (head_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
	CONSTRAINT "git_pull_requests_merge_commit_sha_commit" CHECK (merge_commit_sha IS NULL OR merge_commit_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
	CONSTRAINT "git_pull_requests_merged_shape" CHECK (("git_pull_requests"."state" = 'merged') = ("git_pull_requests"."merged_at" IS NOT NULL AND "git_pull_requests"."merge_commit_sha" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "git_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" text NOT NULL,
	"registration_id" uuid,
	"event" text NOT NULL,
	"action" text,
	"installation_id" text,
	"git_installation_id" uuid,
	"org_id" uuid,
	"outcome" "git_webhook_outcome" DEFAULT 'received' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_webhook_deliveries_delivery_id_key" UNIQUE("delivery_id"),
	CONSTRAINT "git_webhook_deliveries_processed_shape" CHECK (("git_webhook_deliveries"."outcome" = 'received') = ("git_webhook_deliveries"."processed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "management_mode" "project_management_mode" DEFAULT 'ui' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "design_repo_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "design_branch" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "design_path" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "last_synced_sha" text;--> statement-breakpoint
ALTER TABLE "project_source_repos" ADD COLUMN "installation_repo_id" uuid;--> statement-breakpoint
ALTER TABLE "project_source_repos" ADD COLUMN "last_scanned_sha" text;--> statement-breakpoint
ALTER TABLE "design_proposals" ADD CONSTRAINT "design_proposals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_installation_repos" ADD CONSTRAINT "git_installation_repos_git_installation_id_git_installations_id_fk" FOREIGN KEY ("git_installation_id") REFERENCES "public"."git_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_installations" ADD CONSTRAINT "git_installations_registration_id_git_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."git_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pr_plans" ADD CONSTRAINT "git_pr_plans_pull_request_id_git_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."git_pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pr_plans" ADD CONSTRAINT "git_pr_plans_environment_id_project_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."project_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pr_plans" ADD CONSTRAINT "git_pr_plans_plan_job_id_jobs_id_fk" FOREIGN KEY ("plan_job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD CONSTRAINT "git_pull_requests_repo_id_git_installation_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."git_installation_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD CONSTRAINT "git_pull_requests_proposal_id_design_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."design_proposals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_webhook_deliveries" ADD CONSTRAINT "git_webhook_deliveries_registration_id_git_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."git_app_registrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_webhook_deliveries" ADD CONSTRAINT "git_webhook_deliveries_git_installation_id_git_installations_id_fk" FOREIGN KEY ("git_installation_id") REFERENCES "public"."git_installations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_design_proposals_org" ON "design_proposals" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_design_proposals_open_per_project" ON "design_proposals" USING btree ("project_id") WHERE project_id IS NOT NULL AND status <> 'closed';--> statement-breakpoint
CREATE INDEX "idx_git_installation_repos_org" ON "git_installation_repos" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_git_installations_app_installation" ON "git_installations" USING btree (coalesce("registration_id", '00000000-0000-0000-0000-000000000000'::uuid),"installation_id");--> statement-breakpoint
CREATE INDEX "idx_git_installations_org" ON "git_installations" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_git_pr_plans_org" ON "git_pr_plans" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_git_pr_plans_plan_job" ON "git_pr_plans" USING btree ("plan_job_id");--> statement-breakpoint
CREATE INDEX "idx_git_pull_requests_org" ON "git_pull_requests" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_git_pull_requests_proposal" ON "git_pull_requests" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "idx_git_webhook_deliveries_outcome" ON "git_webhook_deliveries" USING btree ("outcome","received_at");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_design_repo_id_git_installation_repos_id_fk" FOREIGN KEY ("design_repo_id") REFERENCES "public"."git_installation_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_source_repos" ADD CONSTRAINT "project_source_repos_installation_repo_id_git_installation_repos_id_fk" FOREIGN KEY ("installation_repo_id") REFERENCES "public"."git_installation_repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_git_mode_names_its_file" CHECK ("projects"."management_mode" <> 'git' OR ("projects"."design_repo_id" IS NOT NULL AND "projects"."design_branch" IS NOT NULL AND "projects"."design_path" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_last_synced_sha_commit" CHECK ("projects"."last_synced_sha" IS NULL OR "projects"."last_synced_sha" ~ '^[0-9a-f]{40}([0-9a-f]{24})?$');--> statement-breakpoint
ALTER TABLE "project_source_repos" ADD CONSTRAINT "project_source_repos_last_scanned_sha_commit" CHECK ("project_source_repos"."last_scanned_sha" IS NULL OR "project_source_repos"."last_scanned_sha" ~ '^[0-9a-f]{40}([0-9a-f]{24})?$');