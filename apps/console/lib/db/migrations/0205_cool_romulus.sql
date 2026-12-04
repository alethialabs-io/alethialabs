CREATE TYPE "public"."access_change_feature" AS ENUM('sso_policy', 'group_mapping', 'scim', 'audit_stream', 'sign_in_policy');--> statement-breakpoint
CREATE TYPE "public"."access_change_status" AS ENUM('pending', 'approved', 'rejected', 'expired', 'applied', 'failed');--> statement-breakpoint
CREATE TABLE "access_change_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"feature" "access_change_feature" NOT NULL,
	"tool" text NOT NULL,
	"summary" text NOT NULL,
	"change" jsonb NOT NULL,
	"change_sha256" text NOT NULL,
	"reason" text,
	"idempotency_key" text NOT NULL,
	"requester_user_id" uuid NOT NULL,
	"requester_credential" "actor_credential" NOT NULL,
	"requester_credential_ref" text,
	"status" "access_change_status" DEFAULT 'pending' NOT NULL,
	"approver_user_id" uuid,
	"approver_session_id" uuid,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	"outcome" text,
	"applied_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_change_requests_sha256_hex" CHECK (change_sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "access_change_requests_decision_shape" CHECK (status NOT IN ('approved', 'rejected', 'applied', 'failed') OR (approver_user_id IS NOT NULL AND decided_at IS NOT NULL)),
	CONSTRAINT "access_change_requests_applied_shape" CHECK ((status = 'applied') = (applied_at IS NOT NULL)),
	CONSTRAINT "access_change_requests_outcome_shape" CHECK (outcome IS NULL OR status = 'failed'),
	CONSTRAINT "access_change_requests_expiry_after_create" CHECK (expires_at > created_at),
	CONSTRAINT "access_change_requests_reason_length" CHECK (reason IS NULL OR char_length(reason) <= 500),
	CONSTRAINT "access_change_requests_decision_reason_length" CHECK (decision_reason IS NULL OR char_length(decision_reason) <= 500),
	CONSTRAINT "access_change_requests_summary_length" CHECK (char_length(summary) BETWEEN 1 AND 500),
	CONSTRAINT "access_change_requests_key_length" CHECK (char_length(idempotency_key) BETWEEN 8 AND 200)
);
--> statement-breakpoint
CREATE INDEX "idx_access_change_requests_org_status" ON "access_change_requests" USING btree ("org_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_access_change_requests_idempotency" ON "access_change_requests" USING btree ("org_id","requester_user_id","idempotency_key");