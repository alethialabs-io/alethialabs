CREATE TABLE "enterprise_activation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"lead_id" uuid,
	"source_contract_id" uuid,
	"pilot_id" uuid,
	"contact_email" text NOT NULL,
	"contact_name" text,
	"sales_owner_email" text NOT NULL,
	"organization_id" uuid,
	"org_bound_by" text,
	"org_bound_at" timestamp with time zone,
	"seats" integer NOT NULL,
	"term_start" timestamp with time zone,
	"term_end" timestamp with time zone,
	"pilot_days" integer,
	"order_form_reference" text,
	"order_form_key" text,
	"order_form_sha256" text,
	"order_form_bytes" integer,
	"order_form_countersigned_at" timestamp with time zone,
	"order_form_acknowledged_at" timestamp with time zone,
	"link_generation" integer DEFAULT 1 NOT NULL,
	"link_expires_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'sent' NOT NULL,
	"billing" jsonb,
	"previous_plan" jsonb,
	"pro_handover" jsonb,
	"contract_id" uuid,
	"activated_at" timestamp with time zone,
	"activated_by_user_id" uuid,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by_email" text,
	"created_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enterprise_activation_kind_known" CHECK (kind IN ('contract', 'pilot')),
	CONSTRAINT "enterprise_activation_state_known" CHECK (state IN ('sent', 'revoked', 'scheduled', 'active', 'converted', 'ended')),
	CONSTRAINT "enterprise_activation_binder_known" CHECK (org_bound_by IS NULL OR org_bound_by IN ('staff', 'contact')),
	CONSTRAINT "enterprise_activation_seats_positive" CHECK (seats > 0),
	CONSTRAINT "enterprise_activation_contact_lower" CHECK (contact_email = lower(contact_email)),
	CONSTRAINT "enterprise_activation_term_order" CHECK (term_end IS NULL OR term_start IS NULL OR term_end > term_start),
	CONSTRAINT "enterprise_activation_contract_shape" CHECK (kind <> 'contract' OR (term_start IS NOT NULL AND term_end IS NOT NULL AND order_form_key IS NOT NULL
				AND order_form_reference IS NOT NULL AND order_form_countersigned_at IS NOT NULL AND pilot_days IS NULL)),
	CONSTRAINT "enterprise_activation_pilot_shape" CHECK (kind <> 'pilot' OR (pilot_days IS NOT NULL AND order_form_key IS NULL AND pilot_id IS NULL)),
	CONSTRAINT "enterprise_activation_bound_when_used" CHECK (state IN ('sent', 'revoked') OR organization_id IS NOT NULL),
	CONSTRAINT "enterprise_activation_revoked_shape" CHECK ((state = 'revoked') = (revoked_at IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "enterprise_event" DROP CONSTRAINT "enterprise_event_kind_known";--> statement-breakpoint
ALTER TABLE "enterprise_event" ADD COLUMN "activation_id" uuid;--> statement-breakpoint
ALTER TABLE "enterprise_activation" ADD CONSTRAINT "enterprise_activation_lead_id_enterprise_lead_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."enterprise_lead"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_activation" ADD CONSTRAINT "enterprise_activation_pilot_id_enterprise_activation_id_fk" FOREIGN KEY ("pilot_id") REFERENCES "public"."enterprise_activation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_activation" ADD CONSTRAINT "enterprise_activation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_activation" ADD CONSTRAINT "enterprise_activation_activated_by_user_id_user_id_fk" FOREIGN KEY ("activated_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enterprise_activation_created_idx" ON "enterprise_activation" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "enterprise_activation_org_idx" ON "enterprise_activation" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "enterprise_activation_lead_idx" ON "enterprise_activation" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "enterprise_activation_state_idx" ON "enterprise_activation" USING btree ("state","term_end");--> statement-breakpoint
ALTER TABLE "enterprise_event" ADD CONSTRAINT "enterprise_event_activation_id_enterprise_activation_id_fk" FOREIGN KEY ("activation_id") REFERENCES "public"."enterprise_activation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enterprise_event_activation_idx" ON "enterprise_event" USING btree ("activation_id");--> statement-breakpoint
ALTER TABLE "enterprise_event" ADD CONSTRAINT "enterprise_event_kind_known" CHECK (kind IN ('lead_created', 'lead_updated', 'lead_received_notice', 'lead_copy_notice', 'activation_created', 'activation_resent', 'activation_revoked', 'activation_org_bound', 'activation_order_form_acknowledged', 'activation_activated', 'activation_started', 'pilot_extended', 'pilot_converted', 'pilot_ended', 'pilot_returned', 'activation_link_notice', 'activation_started_notice', 'pro_handover_notice', 'pilot_ended_notice', 'pilot_returned_notice', 'contract_ending_notice', 'contract_ended_notice', 'contract_lapsed_notice', 'contract_lapsed'));