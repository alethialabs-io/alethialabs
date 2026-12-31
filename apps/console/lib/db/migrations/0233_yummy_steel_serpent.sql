CREATE TABLE "entitlement_experiment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"feature_key" text NOT NULL,
	"effect" text NOT NULL,
	"amount" integer,
	"arms" jsonb NOT NULL,
	"salt" text NOT NULL,
	"eligibility" jsonb NOT NULL,
	"touches_price" boolean NOT NULL,
	"excludes_eu_consumers" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "entitlement_experiment_key_unique" UNIQUE("key"),
	CONSTRAINT "entitlement_experiment_key_slug" CHECK ("entitlement_experiment"."key" ~ '^[a-z0-9][a-z0-9-]{2,79}$'),
	CONSTRAINT "entitlement_experiment_effect_adds" CHECK (effect IN ('enable', 'raise_limit')),
	CONSTRAINT "entitlement_experiment_not_protected" CHECK (feature_key NOT IN ('agentPolicy', 'enforcedSso', 'sessionPolicy', 'requireSecondFactor', 'sso', 'scim', 'groupMapping', 'customRoles', 'auditStream', 'activityExport', 'advancedAlerting')),
	CONSTRAINT "entitlement_experiment_amount_only_on_raise" CHECK ("entitlement_experiment"."amount" IS NULL OR ("entitlement_experiment"."effect" = 'raise_limit' AND "entitlement_experiment"."amount" >= 0)),
	CONSTRAINT "entitlement_experiment_arms_two_or_more" CHECK (jsonb_typeof("entitlement_experiment"."arms") = 'array' AND jsonb_array_length("entitlement_experiment"."arms") >= 2),
	CONSTRAINT "entitlement_experiment_price_excludes_eu_consumers" CHECK (NOT "entitlement_experiment"."touches_price" OR "entitlement_experiment"."excludes_eu_consumers"),
	CONSTRAINT "entitlement_experiment_touches_price_derived" CHECK (touches_price = (feature_key IN ('runner.includedMinutes', 'runner.overage', 'ai.sessionCredits', 'ai.weeklyCredits', 'ai.perUserSessionCredits', 'ai.perUserWeeklyCredits'))),
	CONSTRAINT "entitlement_experiment_state_known" CHECK (state IN ('draft', 'running', 'stopped')),
	CONSTRAINT "entitlement_experiment_reason_given" CHECK (length(btrim("entitlement_experiment"."reason")) > 0),
	CONSTRAINT "entitlement_experiment_salt_given" CHECK (length("entitlement_experiment"."salt") >= 8)
);
--> statement-breakpoint
CREATE TABLE "entitlement_experiment_assignment" (
	"experiment_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"arm" text NOT NULL,
	"grant_id" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entitlement_experiment_assignment_experiment_id_organization_id_pk" PRIMARY KEY("experiment_id","organization_id"),
	CONSTRAINT "entitlement_experiment_assignment_arm_named" CHECK (length(btrim("entitlement_experiment_assignment"."arm")) > 0)
);
--> statement-breakpoint
ALTER TABLE "entitlement_experiment_assignment" ADD CONSTRAINT "entitlement_experiment_assignment_experiment_id_entitlement_experiment_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."entitlement_experiment"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlement_experiment_assignment" ADD CONSTRAINT "entitlement_experiment_assignment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_entitlement_experiment_assignment_org" ON "entitlement_experiment_assignment" USING btree ("organization_id");