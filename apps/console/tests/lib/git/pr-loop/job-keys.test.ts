// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): a loop job's idempotency key round-trips to the pull request, head and plan row it
// was queued for, and nothing else parses as one — an approval key, a truncated SHA, another prefix.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import {
	designFileJobKey,
	parseDesignFileJobKey,
	parsePrPlanJobKey,
	prPlanJobKey,
} from "@/lib/git/pr-loop/job-keys";
import { isPullRequestPlanJob } from "@/lib/git/pr-loop/plan-outcome";

const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const SHA = "a".repeat(40);

describe("loop job keys", () => {
	it("round-trips a design-file key and a plan key", () => {
		expect(parseDesignFileJobKey(designFileJobKey(PR, SHA))).toEqual({ pullRequestId: PR, headSha: SHA });
		expect(parsePrPlanJobKey(prPlanJobKey(PR))).toBe(PR);
	});

	it("parses nothing that is not one of its own keys", () => {
		expect(parseDesignFileJobKey(`git-pr-design:${PR}:${"a".repeat(7)}`)).toBeNull();
		expect(parseDesignFileJobKey(`git-pr-plan:${PR}`)).toBeNull();
		expect(parseDesignFileJobKey("f".repeat(64))).toBeNull();
		expect(parsePrPlanJobKey("f".repeat(64))).toBeNull();
		expect(parsePrPlanJobKey(`git-pr-plan:${PR}:x`)).toBeNull();
		expect(parsePrPlanJobKey(null)).toBeNull();
	});

	it("marks a PLAN as a pull request's only when it carries a plan key", () => {
		expect(isPullRequestPlanJob({ job_type: "PLAN", idempotency_key: prPlanJobKey(PR) })).toBe(true);
		expect(isPullRequestPlanJob({ job_type: "PLAN", idempotency_key: null })).toBe(false);
		expect(isPullRequestPlanJob({ job_type: "PLAN", idempotency_key: "f".repeat(64) })).toBe(false);
		expect(isPullRequestPlanJob({ job_type: "DEPLOY", idempotency_key: prPlanJobKey(PR) })).toBe(false);
	});
});
