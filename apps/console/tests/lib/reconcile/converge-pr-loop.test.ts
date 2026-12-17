// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8417: a PLAN the convergence loop cancels because no runner claimed it in time never reaches the
// job-status route. When it is a pull request's candidate PLAN its check must still move, so every
// expired PLAN is handed to settleLoopJobById (which ignores an environment's own PLAN); other expired
// job types are not.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/db/env-status", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/env-status")>()),
	transitionEnv: vi.fn().mockResolvedValue(false),
}));
const settleLoopJobById = vi.fn(async (_jobId: string, _status: string) => ({ pullRequestPlan: true }));
vi.mock("@/lib/git/pr-loop/job-ended", () => ({
	settleLoopJobById: (jobId: string, status: string) => settleLoopJobById(jobId, status),
}));

import { convergeEnvStatuses } from "@/lib/reconcile/converge";

beforeEach(() => vi.clearAllMocks());

describe("convergeEnvStatuses — an expired pull-request loop job (#8417)", () => {
	it("settles each expired PLAN as CANCELLED, and no other expired job", async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce([
				{ job_id: "j-plan", job_type: "PLAN", environment_id: "e1", org_id: "o1", project_id: "p1" },
				{ job_id: "j-deploy", job_type: "DEPLOY", environment_id: "e2", org_id: "o1", project_id: "p1" },
			])
			.mockResolvedValue([]);
		const out = await convergeEnvStatuses({ execute } as never);
		expect(out.expired).toBe(2);
		expect(settleLoopJobById.mock.calls).toEqual([["j-plan", "CANCELLED"]]);
	});
});
