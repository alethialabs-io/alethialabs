// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A consumed request whose job failed (re-audit 3): the strip's Run cell carries a short reason and the
// After cell says no receipt, never the raw verifier error that overflowed and clipped its cell.

import { describe, expect, it } from "vitest";
import { failedRunFacts } from "@/components/approvals/approval-outcome";

const VERIFY =
	'verify: LEASTPRIV-001 failed: aws_iam_role_policy.ci_deployer grants Action "*" on Resource "*" to the CI deployer role. Checks are fail-closed, so nothing was applied.';

describe("failedRunFacts", () => {
	it("gives the Run cell the verdict's short reason, not the raw error, with the identifier as written", () => {
		const { reason } = failedRunFacts(VERIFY);
		expect(reason).toBe('aws_iam_role_policy.ci_deployer grants Action "*" on Resource "*" to the CI deployer role.');
		expect(reason).not.toContain("verify:");
		expect(reason).not.toContain("fail-closed");
	});

	it("says nothing was left half-applied only for a run that stopped before applying", () => {
		expect(failedRunFacts(VERIFY).nothingApplied).toBe(true);
		expect(failedRunFacts("Error: error creating NodePool: googleapi: Error 403: Insufficient regional quota").nothingApplied).toBe(false);
		expect(failedRunFacts(null)).toEqual({ reason: null, nothingApplied: false });
	});
});
