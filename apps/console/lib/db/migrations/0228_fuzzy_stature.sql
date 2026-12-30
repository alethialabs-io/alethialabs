ALTER TABLE "projects" ADD COLUMN "create_key_sha256" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "create_request_sha256" text;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_org_id_create_key" ON "projects" USING btree ("org_id","create_key_sha256") WHERE "projects"."create_key_sha256" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_create_key_shape" CHECK (("projects"."create_key_sha256" IS NULL) = ("projects"."create_request_sha256" IS NULL) AND ("projects"."create_key_sha256" IS NULL OR ("projects"."create_key_sha256" ~ '^[0-9a-f]{64}$' AND "projects"."create_request_sha256" ~ '^[0-9a-f]{64}$'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" VALIDATE CONSTRAINT "projects_create_key_shape";