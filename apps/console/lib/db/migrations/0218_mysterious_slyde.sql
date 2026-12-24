CREATE TABLE "git_bot_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" "git_provider" NOT NULL,
	"host" text NOT NULL,
	"namespace" text NOT NULL,
	"token_kind" text NOT NULL,
	"client_id" text,
	"secret" jsonb NOT NULL,
	"token_id" text,
	"token_expires_at" timestamp with time zone,
	"rotated_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_used_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_bot_credentials_provider" CHECK ("git_bot_credentials"."provider" IN ('gitlab', 'bitbucket')),
	CONSTRAINT "git_bot_credentials_token_kind" CHECK ("git_bot_credentials"."token_kind" IN ('gitlab_group_token', 'gitlab_project_token', 'bitbucket_oauth_consumer')),
	CONSTRAINT "git_bot_credentials_status" CHECK ("git_bot_credentials"."status" IN ('active', 'revoked')),
	CONSTRAINT "git_bot_credentials_kind_matches_provider" CHECK (("git_bot_credentials"."provider" = 'bitbucket') = ("git_bot_credentials"."token_kind" = 'bitbucket_oauth_consumer')),
	CONSTRAINT "git_bot_credentials_namespace_lower" CHECK ("git_bot_credentials"."namespace" = lower("git_bot_credentials"."namespace") AND "git_bot_credentials"."namespace" <> '')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "git_bot_credentials_org_namespace_uq" ON "git_bot_credentials" USING btree ("org_id","provider","host","namespace");