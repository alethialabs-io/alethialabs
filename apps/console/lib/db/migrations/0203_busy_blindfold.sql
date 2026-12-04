ALTER TYPE "public"."project_status" ADD VALUE 'RELEASED';--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_environments" ADD COLUMN "released_by" uuid;--> statement-breakpoint
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_released_by_profiles_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;