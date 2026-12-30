CREATE TABLE "authz_tuple_repair" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"org_id" uuid NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" uuid NOT NULL,
	"effect" text NOT NULL,
	"role_id" uuid,
	"permission_key" text,
	"permission_keys" text[] DEFAULT '{}'::text[] NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() + interval '1 minute' NOT NULL,
	"alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "authz_tuple_repair_kind" CHECK ("authz_tuple_repair"."kind" IN ('remove', 'sync')),
	CONSTRAINT "authz_tuple_repair_principal_type" CHECK ("authz_tuple_repair"."principal_type" IN ('user', 'team')),
	CONSTRAINT "authz_tuple_repair_effect" CHECK ("authz_tuple_repair"."effect" IN ('allow', 'deny'))
);
--> statement-breakpoint
CREATE INDEX "idx_authz_tuple_repair_due" ON "authz_tuple_repair" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "idx_authz_tuple_repair_created" ON "authz_tuple_repair" USING btree ("created_at");