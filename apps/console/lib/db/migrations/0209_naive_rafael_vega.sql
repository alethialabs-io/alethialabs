CREATE TABLE "scim_connection_profile" (
	"connection_id" text PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"auth_mode" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_connection_profile_name_length" CHECK (char_length(name) BETWEEN 1 AND 80),
	CONSTRAINT "scim_connection_profile_auth_mode_known" CHECK (auth_mode IN ('bearer', 'oauth'))
);
--> statement-breakpoint
ALTER TABLE "scim_connection_profile" ADD CONSTRAINT "scim_connection_profile_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scim_connection_profile_org_idx" ON "scim_connection_profile" USING btree ("org_id");