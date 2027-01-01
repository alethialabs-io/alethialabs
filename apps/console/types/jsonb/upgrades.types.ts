// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the cluster upgrade columns (lib/db/schema/upgrades.ts, #10691). Re-exported
// from types/jsonb.types.ts; import them from "@/types/jsonb.types" like every other JSONB shape.
//
// No shape here mirrors a Go struct yet: the pre-flight job (#10710) has not been built. When it is,
// its finding type joins packages/core/upgrade/readback's vocabulary fixture (or its own), and
// tests/lib/db/upgrades-vocabulary.test.ts gains the key comparison deployments-vocabulary has.

/**
 * One pre-flight finding, stored BY REFERENCE in `cluster_upgrade_runs.preflight_findings`. The
 * report itself is the signed pre-flight receipt (`preflight_receipt_ref`); this is what the run and
 * the approver need without opening it. The database CHECKs that `check` is a string and `outcome`
 * one of UPGRADE_PREFLIGHT_OUTCOMES.
 */
export interface UpgradePreflightFinding {
	/** The check that produced it, e.g. "pdb_zero_disruptions", "deprecated_api", "argocd_health". */
	check: string;
	/** "block" stops the request; "warn" needs a named acknowledgement; "pass" is recorded as run. */
	outcome: "pass" | "warn" | "block";
	/** The check's machine code for this finding, when it has one. */
	code?: string;
	/** The object it names ("payments/api-pdb"), never its content. */
	subject?: string;
	/** The evidence item inside the receipt that carries the detail. */
	evidence_ref?: string;
	/** The person who acknowledged a warning (profile id) and when (RFC 3339). */
	acknowledged_by?: string;
	acknowledged_at?: string;
}
