CREATE TABLE "idp_claim_value_seen" (
	"org_id" uuid NOT NULL,
	"sso_provider_id" uuid NOT NULL,
	"claim_value" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idp_claim_value_seen_sso_provider_id_claim_value_pk" PRIMARY KEY("sso_provider_id","claim_value"),
	CONSTRAINT "idp_claim_value_seen_value_length" CHECK (char_length(claim_value) BETWEEN 1 AND 512)
);
--> statement-breakpoint
ALTER TABLE "idp_claim_value_seen" ADD CONSTRAINT "idp_claim_value_seen_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idp_claim_value_seen" ADD CONSTRAINT "idp_claim_value_seen_sso_provider_id_sso_provider_id_fk" FOREIGN KEY ("sso_provider_id") REFERENCES "public"."sso_provider"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idp_claim_value_seen_org_seen_idx" ON "idp_claim_value_seen" USING btree ("org_id","last_seen_at");