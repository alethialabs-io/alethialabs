CREATE TABLE "git_app_registration_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"return_slug" text NOT NULL,
	"started_by" uuid NOT NULL,
	"owner_type" "git_account_type" NOT NULL,
	"owner_login" text,
	"app_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "git_app_registration_states_owner_shape" CHECK (("git_app_registration_states"."owner_type" = 'organization') = ("git_app_registration_states"."owner_login" IS NOT NULL)),
	CONSTRAINT "git_app_registration_states_name_length" CHECK (char_length("git_app_registration_states"."app_name") BETWEEN 1 AND 34),
	CONSTRAINT "git_app_registration_states_expiry" CHECK ("git_app_registration_states"."expires_at" > "git_app_registration_states"."created_at")
);
--> statement-breakpoint
ALTER TABLE "git_app_registrations" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "git_app_registrations" ADD COLUMN "owner_login" text;--> statement-breakpoint
ALTER TABLE "git_app_registrations" ADD COLUMN "owner_type" "git_account_type";--> statement-breakpoint
CREATE INDEX "idx_git_app_registration_states_open" ON "git_app_registration_states" USING btree ("expires_at");