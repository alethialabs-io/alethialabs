CREATE TABLE "enterprise_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"lead_id" uuid,
	"organization_id" uuid,
	"actor_email" text,
	"payload" jsonb NOT NULL,
	"dedupe_key" text,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enterprise_event_dedupeKey_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "enterprise_event_kind_known" CHECK (kind IN ('lead_created', 'lead_updated', 'lead_received_notice', 'lead_copy_notice'))
);
--> statement-breakpoint
CREATE TABLE "enterprise_lead" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requester_user_id" uuid,
	"requester_email" text NOT NULL,
	"source_org_id" uuid,
	"name" text NOT NULL,
	"company" text NOT NULL,
	"company_size" text NOT NULL,
	"need" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"owner_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enterprise_lead_size_known" CHECK (company_size IN ('1_10', '11_50', '51_200', '201_1000', 'over_1000')),
	CONSTRAINT "enterprise_lead_status_known" CHECK (status IN ('new', 'pilot', 'contract_sent', 'closed')),
	CONSTRAINT "enterprise_lead_name_length" CHECK (char_length(name) BETWEEN 1 AND 200),
	CONSTRAINT "enterprise_lead_company_length" CHECK (char_length(company) BETWEEN 1 AND 200),
	CONSTRAINT "enterprise_lead_need_length" CHECK (char_length(need) BETWEEN 1 AND 2000)
);
--> statement-breakpoint
ALTER TABLE "enterprise_event" ADD CONSTRAINT "enterprise_event_lead_id_enterprise_lead_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."enterprise_lead"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_event" ADD CONSTRAINT "enterprise_event_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_lead" ADD CONSTRAINT "enterprise_lead_requester_user_id_user_id_fk" FOREIGN KEY ("requester_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enterprise_lead" ADD CONSTRAINT "enterprise_lead_source_org_id_organization_id_fk" FOREIGN KEY ("source_org_id") REFERENCES "public"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enterprise_event_undelivered_idx" ON "enterprise_event" USING btree ("kind","created_at") WHERE delivered_at IS NULL;--> statement-breakpoint
CREATE INDEX "enterprise_event_lead_idx" ON "enterprise_event" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "enterprise_event_org_idx" ON "enterprise_event" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "enterprise_lead_created_idx" ON "enterprise_lead" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "enterprise_lead_status_idx" ON "enterprise_lead" USING btree ("status","created_at");