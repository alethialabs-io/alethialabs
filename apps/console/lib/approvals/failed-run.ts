// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the Approvals strip says about a run that failed. Pure, so the strip and its test share it.

import { failureHeadline } from "@/lib/jobs/failure-headline";

/** A refusal before apply: the verifier stopped it, or the runner says nothing was applied. */
const NOTHING_APPLIED = /^\s*verify:|nothing was applied|before apply/i;

/**
 * What the strip says about a run that failed (the approved mockup's failed state, re-audit 3): a short
 * reason for the Run cell — the verdict's own plain-words headline, never the raw error, which stays in
 * the job log the cell links to — and whether the After cell may say nothing was left half-applied.
 * That is said only when the error shows the run stopped before applying; an apply that failed part
 * way leaves what it made, and the strip must not say otherwise.
 */
export function failedRunFacts(error: string | null): { reason: string | null; nothingApplied: boolean } {
	return { reason: failureHeadline([], error, null), nothingApplied: error !== null && NOTHING_APPLIED.test(error) };
}
