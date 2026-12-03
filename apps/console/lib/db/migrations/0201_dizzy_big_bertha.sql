CREATE TYPE "public"."support_inbound_status" AS ENUM('received', 'threaded', 'case_created', 'unmatched', 'rejected', 'failed');--> statement-breakpoint
CREATE TABLE "support_inbound_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ses_message_id" text NOT NULL,
	"s3_key" text NOT NULL,
	"rfc_message_id" text,
	"from_address" text NOT NULL,
	"subject" text,
	"received_at" timestamp with time zone NOT NULL,
	"verdicts" jsonb NOT NULL,
	"status" "support_inbound_status" DEFAULT 'received' NOT NULL,
	"reason" text,
	"case_id" uuid,
	"support_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "support_messages" ADD COLUMN "email_message_id" text;--> statement-breakpoint
ALTER TABLE "support_inbound_emails" ADD CONSTRAINT "support_inbound_emails_case_id_support_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."support_cases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_inbound_emails" ADD CONSTRAINT "support_inbound_emails_support_message_id_support_messages_id_fk" FOREIGN KEY ("support_message_id") REFERENCES "public"."support_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_support_inbound_emails_ses_message_id" ON "support_inbound_emails" USING btree ("ses_message_id");--> statement-breakpoint
CREATE INDEX "idx_support_inbound_emails_status" ON "support_inbound_emails" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_support_messages_email_message_id" ON "support_messages" USING btree ("email_message_id") WHERE email_message_id IS NOT NULL;