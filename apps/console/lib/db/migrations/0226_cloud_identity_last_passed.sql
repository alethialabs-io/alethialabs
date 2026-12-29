ALTER TABLE "cloud_identities" ADD COLUMN "last_passed_at" timestamp with time zone;--> statement-breakpoint
-- Backfill (an approximation): before this column the only timestamp was last_tested_at, which
-- moves on every check, pass or fail. Where the account is connected now, its most recent check
-- passed, so that check is its last pass. Every other row stays NULL ("never passed" as far as
-- the record goes) rather than reading as passed on the strength of a check that failed.
UPDATE "cloud_identities"
   SET "last_passed_at" = "last_tested_at"
 WHERE "status" = 'connected' AND "last_tested_at" IS NOT NULL;
