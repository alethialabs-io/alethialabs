// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8417: a pull-request loop job that ends WITHOUT the job-status route — failed by the stale-job
// sweep, cancelled while queued, expired unclaimed — still records a candidate PLAN's row and moves the
// check. settleLoopJobById reads the job by id and does both; it tells the caller whether the job was a
// candidate PLAN, whose end must not move its environment.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({
	planPullRequestCandidate: vi.fn(),
	getProjectAsFormData: vi.fn(),
}));

import { designFileJobKey, prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import { type SettleDeps, settleLoopJobById } from "@/lib/git/pr-loop/job-ended";

const ROW = "7a1c7f5e-1f4a-4c55-9a51-6f5b2c0e9d22";
const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const HEAD = "a".repeat(40);

type JobRow = Awaited<ReturnType<SettleDeps["loopJobById"]>>;

/** Recording dependencies whose job lookup answers `job`. */
function deps(job: JobRow) {
	return {
		loopJobById: vi.fn(async (): Promise<JobRow> => job),
		recordPullRequestPlanOutcome: vi.fn(async () => true),
		advance: vi.fn(async () => {}),
	} satisfies SettleDeps;
}

beforeEach(() => vi.clearAllMocks());

describe("settleLoopJobById", () => {
	it("records a candidate PLAN's row, then advances the check, and says it was one", async () => {
		const job = { job_type: "PLAN" as const, idempotency_key: prPlanJobKey(ROW), execution_metadata: null };
		const d = deps(job);
		expect(await settleLoopJobById("job-1", "FAILED", d)).toEqual({ pullRequestPlan: true });
		expect(d.recordPullRequestPlanOutcome).toHaveBeenCalledWith("job-1", job, "FAILED", null);
		expect(d.advance).toHaveBeenCalledWith(job, "FAILED");
		expect(d.recordPullRequestPlanOutcome.mock.invocationCallOrder[0]).toBeLessThan(d.advance.mock.invocationCallOrder[0]);
	});

	it("advances a DESIGN_FILE job's check without a plan row", async () => {
		const job = { job_type: "DESIGN_FILE" as const, idempotency_key: designFileJobKey(PR, HEAD), execution_metadata: null };
		const d = deps(job);
		expect(await settleLoopJobById("job-2", "CANCELLED", d)).toEqual({ pullRequestPlan: false });
		expect(d.recordPullRequestPlanOutcome).not.toHaveBeenCalled();
		expect(d.advance).toHaveBeenCalledWith(job, "CANCELLED");
	});

	it("changes nothing for an environment's own PLAN, another job type, or a job that is gone", async () => {
		for (const job of [
			{ job_type: "PLAN" as const, idempotency_key: null, execution_metadata: null },
			{ job_type: "DEPLOY" as const, idempotency_key: prPlanJobKey(ROW), execution_metadata: null },
			null,
		]) {
			const d = deps(job);
			expect(await settleLoopJobById("job-3", "FAILED", d)).toEqual({ pullRequestPlan: false });
			expect(d.recordPullRequestPlanOutcome).not.toHaveBeenCalled();
			expect(d.advance).not.toHaveBeenCalled();
		}
	});

	it("never throws: a failing advance still reports a candidate PLAN, a failing read reports none", async () => {
		const job = { job_type: "PLAN" as const, idempotency_key: prPlanJobKey(ROW), execution_metadata: null };
		const d = deps(job);
		d.advance.mockRejectedValue(new Error("GitHub 502"));
		expect(await settleLoopJobById("job-4", "FAILED", d)).toEqual({ pullRequestPlan: true });
		const broken = deps(null);
		broken.loopJobById.mockRejectedValue(new Error("db down"));
		expect(await settleLoopJobById("job-5", "FAILED", broken)).toEqual({ pullRequestPlan: false });
	});
});
