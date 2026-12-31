ALTER TABLE "project_environments" ADD COLUMN "release_rule" text;--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "release_rule_set_by" uuid;--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "release_rule_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_release_rule_set_by_profiles_id_fk" FOREIGN KEY ("release_rule_set_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_release_rule_value" CHECK (release_rule IS NULL OR release_rule IN ('person', 'on_push'));--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_release_rule_set_at" CHECK ((release_rule IS NULL) = (release_rule_set_at IS NULL));--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_release_rule_set_by" CHECK (release_rule IS NOT NULL OR release_rule_set_by IS NULL);