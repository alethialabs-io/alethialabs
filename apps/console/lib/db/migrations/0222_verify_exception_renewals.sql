CREATE TABLE "environment_pending_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"controls" text[] NOT NULL,
	"reason" text NOT NULL,
	"created_by" uuid NOT NULL,
	"expiry" timestamp with time zone NOT NULL,
	"renews_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_job_id" uuid,
	"consumed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "environment_pending_exceptions_reason_len" CHECK (char_length(reason) BETWEEN 1 AND 500),
	CONSTRAINT "environment_pending_exceptions_controls" CHECK (cardinality(controls) BETWEEN 1 AND 50)
);
--> statement-breakpoint
CREATE TABLE "org_exception_policy" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"max_hours" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "org_exception_policy_max_hours_range" CHECK (max_hours IS NULL OR max_hours BETWEEN 1 AND 2160)
);
--> statement-breakpoint
ALTER TABLE "environment_pending_exceptions" ADD CONSTRAINT "environment_pending_exceptions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_pending_exceptions" ADD CONSTRAINT "environment_pending_exceptions_environment_id_project_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."project_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_pending_exceptions" ADD CONSTRAINT "environment_pending_exceptions_renews_job_id_jobs_id_fk" FOREIGN KEY ("renews_job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_pending_exceptions" ADD CONSTRAINT "environment_pending_exceptions_consumed_job_id_jobs_id_fk" FOREIGN KEY ("consumed_job_id") REFERENCES "public"."jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "environment_pending_exceptions_one_open" ON "environment_pending_exceptions" USING btree ("environment_id") WHERE consumed_at IS NULL AND cancelled_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_environment_pending_exceptions_org" ON "environment_pending_exceptions" USING btree ("org_id");