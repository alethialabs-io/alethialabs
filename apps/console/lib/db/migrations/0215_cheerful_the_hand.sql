CREATE TABLE "gitops_credential_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"environment_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"issuer" text,
	"subject" text NOT NULL,
	"audience" text NOT NULL,
	"jwks" jsonb,
	"jwks_fetched_at" timestamp with time zone,
	"repos" text[] NOT NULL,
	"last_refresh_at" timestamp with time zone,
	"last_refresh_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitops_credential_bindings_repos_count" CHECK (cardinality("gitops_credential_bindings"."repos") BETWEEN 1 AND 32),
	CONSTRAINT "gitops_credential_bindings_issuer_iff_jwks" CHECK (("gitops_credential_bindings"."issuer" IS NULL) = ("gitops_credential_bindings"."jwks" IS NULL)),
	CONSTRAINT "gitops_credential_bindings_jwks_size" CHECK ("gitops_credential_bindings"."jwks" IS NULL OR pg_column_size("gitops_credential_bindings"."jwks") <= 65536)
);
--> statement-breakpoint
ALTER TABLE "gitops_credential_bindings" ADD CONSTRAINT "gitops_credential_bindings_environment_id_project_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."project_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gitops_credential_bindings_environment_uq" ON "gitops_credential_bindings" USING btree ("environment_id");