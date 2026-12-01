-- #7989: the plan sold as Pro has the internal id `pro`, not `team`. Custom migration: drizzle-kit
-- would DROP and re-CREATE `billing_plan` (casting through text), which cannot carry the stored
-- `team` rows across and fails on the programmables that take a `billing_plan` argument.
-- `RENAME VALUE` rewrites every stored value in place, atomically. The meta snapshot is the schema
-- after this migration, so the next `db:generate` reports no change.
--
-- Rewritten in step: the text columns whose CHECK lists the plan, and the JSONB copies the code
-- reads back as a `billing_plan` (a pilot's previous plan is written back to the billing row when
-- the pilot ends). Left as written, on purpose: `commerce_order.product_id` (the order record, as it
-- was sold), `paddle_transaction.custom_data` (the provider's copy; reads accept both ids for one
-- release) and pinned widget snapshots (display only).
ALTER TABLE "early_access_request" DROP CONSTRAINT "early_access_request_plan_known";--> statement-breakpoint
ALTER TABLE "plan_credit" DROP CONSTRAINT "plan_credit_plan_known";--> statement-breakpoint
ALTER TABLE "plan_gift" DROP CONSTRAINT "plan_gift_plan_known";--> statement-breakpoint
ALTER TYPE "public"."billing_plan" RENAME VALUE 'team' TO 'pro';--> statement-breakpoint
UPDATE "early_access_request" SET "plan_wanted" = 'pro' WHERE "plan_wanted" = 'team';--> statement-breakpoint
UPDATE "plan_credit" SET "plan" = 'pro' WHERE "plan" = 'team';--> statement-breakpoint
UPDATE "plan_gift" SET "plan" = 'pro' WHERE "plan" = 'team';--> statement-breakpoint
UPDATE "enterprise_contract" SET "plan" = 'pro' WHERE "plan" = 'team';--> statement-breakpoint
UPDATE "enterprise_activation" SET "previous_plan" = jsonb_set("previous_plan", '{plan}', '"pro"') WHERE "previous_plan"->>'plan' = 'team';--> statement-breakpoint
UPDATE "enterprise_event" SET "payload" = jsonb_set("payload", '{restored}', '"pro"') WHERE "payload"->>'kind' = 'pilot_returned' AND "payload"->>'restored' = 'team';--> statement-breakpoint
UPDATE "plan_credit_event" SET "payload" = jsonb_set("payload", '{plan}', '"pro"') WHERE "payload"->>'plan' = 'team';--> statement-breakpoint
ALTER TABLE "early_access_request" ADD CONSTRAINT "early_access_request_plan_known" CHECK (plan_wanted IN ('pro', 'ai_plus', 'ai_max'));--> statement-breakpoint
ALTER TABLE "plan_credit" ADD CONSTRAINT "plan_credit_plan_known" CHECK (plan IN ('pro'));--> statement-breakpoint
ALTER TABLE "plan_gift" ADD CONSTRAINT "plan_gift_plan_known" CHECK (plan IN ('pro'));
