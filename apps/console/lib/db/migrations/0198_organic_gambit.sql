CREATE TYPE "public"."git_install_request_resolution" AS ENUM('installed', 'approved', 'withdrawn', 'superseded');--> statement-breakpoint
CREATE TABLE "git_install_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"registration_id" uuid,
	"org_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"request_id" text,
	"account_id" text,
	"account_login" text,
	"requester_id" text,
	"requester_login" text,
	"expires_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolution" "git_install_request_resolution",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_install_requests_resolved_shape" CHECK (("git_install_requests"."resolved_at" IS NULL) = ("git_install_requests"."resolution" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "git_install_requests" ADD CONSTRAINT "git_install_requests_registration_id_git_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."git_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_git_install_requests_open" ON "git_install_requests" USING btree (coalesce("registration_id", '00000000-0000-0000-0000-000000000000'::uuid),"org_id") WHERE "git_install_requests"."resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_git_install_requests_account" ON "git_install_requests" USING btree ("account_id") WHERE "git_install_requests"."resolved_at" IS NULL;