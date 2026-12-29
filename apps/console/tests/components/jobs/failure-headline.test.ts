// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The failed-job verdict's headline (re-audit 3): a sentence that opens with a code identifier keeps
// the identifier exactly as written, where the old capitalisation printed "Aws_iam_role_policy…".

import { describe, expect, it } from "vitest";
import { failureHeadline, startsWithIdentifier } from "@/components/jobs/job-failure-summary";

describe("failureHeadline", () => {
	it("keeps a resource address that opens a verifier refusal exactly as written", () => {
		const message =
			'verify: LEASTPRIV-001 failed: aws_iam_role_policy.ci_deployer grants Action "*" on Resource "*" to the CI deployer role. Checks are fail-closed, so nothing was applied.';
		expect(failureHeadline([], message, null)).toBe('aws_iam_role_policy.ci_deployer grants Action "*" on Resource "*" to the CI deployer role.');
	});

	it("still capitalises a plain-words sentence", () => {
		expect(failureHeadline([], "the runner lost its connection to the cluster", null)).toBe("The runner lost its connection to the cluster.");
	});

	it("keeps the runner's hint as written when it opens with an identifier", () => {
		expect(failureHeadline([], null, { failure_hint: "module.vpc could not be read" })).toBe("module.vpc could not be read.");
	});
});

describe("startsWithIdentifier", () => {
	it("reads addresses, paths, snake_case and camelCase as identifiers, and words as words", () => {
		expect(startsWithIdentifier("aws_iam_role_policy.ci_deployer grants")).toBe(true);
		expect(startsWithIdentifier("module.vpc: missing")).toBe(true);
		expect(startsWithIdentifier("iamRole is missing")).toBe(true);
		expect(startsWithIdentifier("google_container_node_pool[0] failed")).toBe(true);
		expect(startsWithIdentifier("the account has no quota")).toBe(false);
		expect(startsWithIdentifier("Error. Something went wrong")).toBe(false);
	});
});
