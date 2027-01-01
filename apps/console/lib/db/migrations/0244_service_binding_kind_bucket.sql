-- A bucket is a stored service binding kind (#10878, refs #10683). Additive only: no existing row
-- changes, and nothing in this migration uses the new value, so it is safe inside the migrator's
-- transaction. IF NOT EXISTS makes a re-run a no-op. Whether a design may bind a bucket is decided by
-- the design contract (lib/validations/design-contract.ts), not by this enum.
ALTER TYPE "public"."service_binding_kind" ADD VALUE IF NOT EXISTS 'bucket';
