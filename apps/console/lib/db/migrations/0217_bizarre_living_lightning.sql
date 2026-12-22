CREATE TABLE "connector_pairings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"code_hash" text NOT NULL,
	"result" jsonb,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "connector_pairings_provider" CHECK ("connector_pairings"."provider" IN ('aws', 'azure', 'gcp', 'alibaba')),
	CONSTRAINT "connector_pairings_code_hash_shape" CHECK ("connector_pairings"."code_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "connector_pairings_result_iff_submitted" CHECK (("connector_pairings"."result" IS NULL) = ("connector_pairings"."submitted_at" IS NULL)),
	CONSTRAINT "connector_pairings_result_size" CHECK ("connector_pairings"."result" IS NULL OR (jsonb_typeof("connector_pairings"."result") = 'object' AND octet_length("connector_pairings"."result"::text) <= 2048)),
	CONSTRAINT "connector_pairings_window" CHECK ("connector_pairings"."expires_at" > "connector_pairings"."created_at")
);
--> statement-breakpoint
ALTER TABLE "connector_pairings" ADD CONSTRAINT "connector_pairings_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_pairings_code_hash_key" ON "connector_pairings" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "idx_connector_pairings_org_user" ON "connector_pairings" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_connector_pairings_expires" ON "connector_pairings" USING btree ("expires_at");