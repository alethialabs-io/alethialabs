ALTER TABLE "authz_tuple_repair" DROP CONSTRAINT "authz_tuple_repair_kind";--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ALTER COLUMN "org_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ALTER COLUMN "principal_type" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ALTER COLUMN "principal_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ALTER COLUMN "effect" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ALTER COLUMN "resource_type" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD COLUMN "parent_type" text;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD COLUMN "parked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD COLUMN "narrows" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_team_member_team_user" ON "team_member" USING btree ("team_id","user_id");--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD CONSTRAINT "authz_tuple_repair_shape" CHECK (("authz_tuple_repair"."kind" IN ('remove', 'sync') AND "authz_tuple_repair"."org_id" IS NOT NULL AND "authz_tuple_repair"."principal_type" IS NOT NULL AND "authz_tuple_repair"."principal_id" IS NOT NULL AND "authz_tuple_repair"."effect" IS NOT NULL AND "authz_tuple_repair"."resource_type" IS NOT NULL) OR ("authz_tuple_repair"."kind" = 'team_member' AND "authz_tuple_repair"."principal_id" IS NOT NULL AND "authz_tuple_repair"."resource_id" IS NOT NULL) OR ("authz_tuple_repair"."kind" = 'edge' AND "authz_tuple_repair"."resource_type" IS NOT NULL AND "authz_tuple_repair"."resource_id" IS NOT NULL AND "authz_tuple_repair"."parent_type" IS NOT NULL AND "authz_tuple_repair"."parent_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "authz_tuple_repair" ADD CONSTRAINT "authz_tuple_repair_kind" CHECK ("authz_tuple_repair"."kind" IN ('remove', 'sync', 'team_member', 'edge'));--> statement-breakpoint
-- Rows queued before this migration: a removed ALLOW and a deny sync take access away, so they are
-- claimed first like the rows the triggers now mark.
UPDATE "authz_tuple_repair" SET "narrows" = true WHERE ("kind" = 'remove' AND "effect" = 'allow') OR ("kind" = 'sync' AND "effect" = 'deny');