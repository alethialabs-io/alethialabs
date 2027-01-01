// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the backup and restore columns (lib/db/schema/backups.ts, #10692).
// Re-exported from types/jsonb.types.ts; import them from "@/types/jsonb.types" like every other JSONB
// shape.
//
// No shape here mirrors a Go struct yet: the drill job has not been built. When it is, its check
// result type joins a Go vocabulary fixture, and tests/lib/db/backups-vocabulary.test.ts gains the key
// comparison deployments-vocabulary has. Until then this file is not enrolled in the Go mirror lock
// (packages/core/jsonbmirror), and claims no mirror.

/**
 * One check a restore drill ran against its throwaway copy, stored BY REFERENCE in
 * `restore_drills.checks`. The check's full output is in the signed drill receipt (`receipt_ref`).
 * This holds only what the Backups tab and the Restorable badge need without opening the receipt.
 * The database CHECKs that `check` is a string and `outcome` is one of DRILL_CHECK_OUTCOMES.
 */
export interface RestoreDrillCheck {
	/** The check that ran, e.g. "connect", "select_1", "largest_table_row_count". */
	check: string;
	/** "pass" or "fail". A drill succeeds only when every check passed. */
	outcome: "pass" | "fail";
	/** The evidence item inside the receipt that carries the detail. */
	evidence_ref?: string;
	/** What the check measured, as a number: a row count or milliseconds. Never a row's content. */
	measured?: number;
}
