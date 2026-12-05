ALTER TYPE "public"."approval_operation" ADD VALUE 'delete_project';--> statement-breakpoint
ALTER TABLE "apply_approvals" DROP CONSTRAINT "apply_approvals_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "apply_approvals" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "apply_approvals" ALTER COLUMN "environment_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "apply_approvals" ALTER COLUMN "plan_job_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "apply_approvals" ADD COLUMN "project_name" text;--> statement-breakpoint
ALTER TABLE "apply_approvals" ADD CONSTRAINT "apply_approvals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_apply_approvals_live_project_delete" ON "apply_approvals" USING btree ("project_id","requester_user_id","requester_credential",coalesce("requester_credential_ref", '')) WHERE operation::text = 'delete_project' AND status IN ('pending', 'approved');--> statement-breakpoint
ALTER TABLE "apply_approvals" ADD CONSTRAINT "apply_approvals_target_shape" CHECK ((operation::text = 'delete_project') = (environment_id IS NULL AND plan_job_id IS NULL));--> statement-breakpoint
ALTER TABLE "apply_approvals" ADD CONSTRAINT "apply_approvals_delete_project_named" CHECK (operation::text <> 'delete_project' OR project_name IS NOT NULL);