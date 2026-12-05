ALTER TYPE "public"."approval_operation" ADD VALUE 'release';--> statement-breakpoint
ALTER TABLE "authz_activity_log" ADD COLUMN "details" jsonb;