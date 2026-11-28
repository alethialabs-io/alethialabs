CREATE TABLE "guest_pass" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"sender_org_id" uuid NOT NULL,
	"issued_by_user_id" uuid,
	"allowance_month" text NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"redeemed_at" timestamp with time zone,
	"redeemed_org_id" uuid,
	"credit_id" uuid,
	CONSTRAINT "guest_pass_codeHash_unique" UNIQUE("code_hash"),
	CONSTRAINT "guest_pass_status_known" CHECK (status IN ('issued', 'redeemed', 'revoked')),
	CONSTRAINT "guest_pass_month_shape" CHECK (allowance_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "guest_pass_revoked_shape" CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
	CONSTRAINT "guest_pass_redeemed_shape" CHECK ((status = 'redeemed') = (redeemed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "guest_pass_redeemer" (
	"person_key" text PRIMARY KEY NOT NULL,
	"pass_id" uuid,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_credit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"source" text NOT NULL,
	"plan" text NOT NULL,
	"mode" text NOT NULL,
	"term_days" integer NOT NULL,
	"seats" integer,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"provider_deferral" text DEFAULT 'not_needed' NOT NULL,
	"redeemed_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_credit_source_known" CHECK (source IN ('gift', 'guest_pass')),
	CONSTRAINT "plan_credit_plan_known" CHECK (plan IN ('team', 'enterprise')),
	CONSTRAINT "plan_credit_mode_known" CHECK (mode IN ('granted', 'extended', 'upgraded', 'renewal_deferred', 'queued')),
	CONSTRAINT "plan_credit_provider_deferral_known" CHECK (provider_deferral IN ('not_needed', 'pending', 'applied')),
	CONSTRAINT "plan_credit_term_positive" CHECK (term_days > 0),
	CONSTRAINT "plan_credit_seats_positive" CHECK (seats IS NULL OR seats > 0),
	CONSTRAINT "plan_credit_window" CHECK (ends_at > starts_at)
);
--> statement-breakpoint
CREATE TABLE "plan_credit_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"organization_id" uuid,
	"credit_id" uuid,
	"gift_id" uuid,
	"pass_id" uuid,
	"actor_email" text,
	"payload" jsonb NOT NULL,
	"dedupe_key" text,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_credit_event_dedupeKey_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "plan_credit_event_kind_known" CHECK (kind IN ('gift_created', 'gift_revoked', 'gift_redeemed', 'pass_issued', 'pass_revoked', 'pass_redeemed', 'credit_ending_7d', 'credit_ending_1d', 'credit_ended', 'provider_deferral_pending'))
);
--> statement-breakpoint
CREATE TABLE "plan_gift" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"plan" text NOT NULL,
	"term_months" integer NOT NULL,
	"seats" integer,
	"note" text,
	"status" text DEFAULT 'issued' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by_email" text,
	"revoked_at" timestamp with time zone,
	"redeemed_at" timestamp with time zone,
	"redeemed_by_user_id" uuid,
	"redeemed_org_id" uuid,
	"credit_id" uuid,
	CONSTRAINT "plan_gift_codeHash_unique" UNIQUE("code_hash"),
	CONSTRAINT "plan_gift_plan_known" CHECK (plan IN ('team', 'enterprise')),
	CONSTRAINT "plan_gift_term_known" CHECK (term_months IN (1, 3, 12)),
	CONSTRAINT "plan_gift_status_known" CHECK (status IN ('issued', 'redeemed', 'revoked')),
	CONSTRAINT "plan_gift_seats_positive" CHECK (seats IS NULL OR seats > 0),
	CONSTRAINT "plan_gift_note_length" CHECK (note IS NULL OR char_length(note) <= 2000),
	CONSTRAINT "plan_gift_revoked_shape" CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by_email IS NOT NULL)),
	CONSTRAINT "plan_gift_redeemed_shape" CHECK ((status = 'redeemed') = (redeemed_at IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "organization_billing" ADD COLUMN "gift_plan" "billing_plan";--> statement-breakpoint
ALTER TABLE "organization_billing" ADD COLUMN "gift_plan_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guest_pass" ADD CONSTRAINT "guest_pass_sender_org_id_organization_id_fk" FOREIGN KEY ("sender_org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_pass" ADD CONSTRAINT "guest_pass_issued_by_user_id_user_id_fk" FOREIGN KEY ("issued_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_pass" ADD CONSTRAINT "guest_pass_redeemed_org_id_organization_id_fk" FOREIGN KEY ("redeemed_org_id") REFERENCES "public"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_pass" ADD CONSTRAINT "guest_pass_credit_id_plan_credit_id_fk" FOREIGN KEY ("credit_id") REFERENCES "public"."plan_credit"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guest_pass_redeemer" ADD CONSTRAINT "guest_pass_redeemer_pass_id_guest_pass_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."guest_pass"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit" ADD CONSTRAINT "plan_credit_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit" ADD CONSTRAINT "plan_credit_redeemed_by_user_id_user_id_fk" FOREIGN KEY ("redeemed_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit_event" ADD CONSTRAINT "plan_credit_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit_event" ADD CONSTRAINT "plan_credit_event_credit_id_plan_credit_id_fk" FOREIGN KEY ("credit_id") REFERENCES "public"."plan_credit"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit_event" ADD CONSTRAINT "plan_credit_event_gift_id_plan_gift_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."plan_gift"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_credit_event" ADD CONSTRAINT "plan_credit_event_pass_id_guest_pass_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."guest_pass"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_gift" ADD CONSTRAINT "plan_gift_redeemed_by_user_id_user_id_fk" FOREIGN KEY ("redeemed_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_gift" ADD CONSTRAINT "plan_gift_redeemed_org_id_organization_id_fk" FOREIGN KEY ("redeemed_org_id") REFERENCES "public"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_gift" ADD CONSTRAINT "plan_gift_credit_id_plan_credit_id_fk" FOREIGN KEY ("credit_id") REFERENCES "public"."plan_credit"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "guest_pass_sender_month_idx" ON "guest_pass" USING btree ("sender_org_id","allowance_month");--> statement-breakpoint
CREATE INDEX "plan_credit_org_idx" ON "plan_credit" USING btree ("organization_id","ends_at");--> statement-breakpoint
CREATE INDEX "plan_credit_ends_idx" ON "plan_credit" USING btree ("ends_at");--> statement-breakpoint
CREATE INDEX "plan_credit_event_undelivered_idx" ON "plan_credit_event" USING btree ("kind","created_at") WHERE delivered_at IS NULL;--> statement-breakpoint
CREATE INDEX "plan_credit_event_org_idx" ON "plan_credit_event" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "plan_gift_status_idx" ON "plan_gift" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE "organization_billing" ADD CONSTRAINT "organization_billing_gift_plan_shape" CHECK ((gift_plan IS NULL) = (gift_plan_ends_at IS NULL));