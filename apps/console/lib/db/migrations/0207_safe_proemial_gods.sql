CREATE TABLE "cli_idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"caller" text NOT NULL,
	"key_sha256" text NOT NULL,
	"request_sha256" text NOT NULL,
	"state" text DEFAULT 'in_progress' NOT NULL,
	"claim_token" uuid NOT NULL,
	"locked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"response_status" integer,
	"response_content_type" text,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cli_idempotency_keys_caller_shape" CHECK (caller ~ '^(user|service_token):[0-9a-f-]{36}$'),
	CONSTRAINT "cli_idempotency_keys_key_sha256_hex" CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "cli_idempotency_keys_request_sha256_hex" CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "cli_idempotency_keys_state" CHECK (state IN ('in_progress', 'completed')),
	CONSTRAINT "cli_idempotency_keys_response_shape" CHECK ((state = 'completed') = (response_status IS NOT NULL) AND (state = 'completed' OR response_body IS NULL)),
	CONSTRAINT "cli_idempotency_keys_status_range" CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
	CONSTRAINT "cli_idempotency_keys_expiry_after_create" CHECK (expires_at > created_at)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_cli_idempotency_keys_scope" ON "cli_idempotency_keys" USING btree ("org_id","caller","key_sha256");--> statement-breakpoint
CREATE INDEX "idx_cli_idempotency_keys_expires_at" ON "cli_idempotency_keys" USING btree ("expires_at");