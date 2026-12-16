// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8417: a pull-request loop job the claim route refuses (a snapshot whose signature does not verify, a
// capability or token-handoff refusal, a design-file bundle the store does not hold, a lapsed org) never
// reaches the job-status route. recordJobFailed is the one place every claim-time refusal goes through,
// so it must move the pull request's check: a candidate PLAN records its row and then advances, a
// DESIGN_FILE job advances, and neither moves an environment.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/addons/chart-scan-finalize", () => ({ finalizeChartScan: vi.fn() }));
vi.mock("@/lib/addons/iac-scan-finalize", () => ({ finalizeIacScan: vi.fn() }));
const transitionEnv = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/db/env-status", () => ({ transitionEnv: (...a: unknown[]) => transitionEnv(...a) }));
vi.mock("@/lib/jobs/finalize-deployment", () => ({ setIacSourceStatus: vi.fn().mockResolvedValue(undefined) }));
const settlePromotionForJob = vi.fn().mockResolvedValue(false);
vi.mock("@/lib/promotions/settle", () => ({ settlePromotionForJob: (...a: unknown[]) => settlePromotionForJob(...a) }));
const recordPullRequestPlanOutcome = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/git/pr-loop/plan-outcome", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/git/pr-loop/plan-outcome")>();
	return { ...actual, recordPullRequestPlanOutcome: (...a: unknown[]) => recordPullRequestPlanOutcome(...a) };
});
const advanceAfterLoopJobEnded = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/git/pr-loop/advance", () => ({
	advanceAfterLoopJobEnded: (...a: unknown[]) => advanceAfterLoopJobEnded(...a),
}));

import { designFileJobKey, prPlanJobKey } from "@/lib/git/pr-loop/job-keys";
import { type FailedJob, recordJobFailed } from "@/lib/jobs/job-failed";
import type { Logger } from "@/lib/observability/log";

const ROW = "7a1c7f5e-1f4a-4c55-9a51-6f5b2c0e9d22";
const PR = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const HEAD = "a".repeat(40);
const jlogError = vi.fn();
const jlog = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: jlogError, child: vi.fn() } satisfies Partial<Logger>;

/** A failed job of `job_type` with `idempotency_key`, on environment `env-1`. */
function failed(job_type: FailedJob["job_type"], idempotency_key: string | null, environment_id: string | null = "env-1"): FailedJob {
	return { job_type, idempotency_key, project_id: "proj-1", environment_id, org_id: "org-1", execution_metadata: null };
}

/** Runs recordJobFailed as the claim route does for a refused job. */
function refuse(job: FailedJob) {
	return recordJobFailed({} as never, "job-1", job, "config_snapshot signature verification failed", jlog as never);
}

beforeEach(() => vi.clearAllMocks());

describe("recordJobFailed — a pull-request loop job refused at claim (#8417)", () => {
	it("records a candidate PLAN's row, then advances the check, and leaves the environment alone", async () => {
		const job = failed("PLAN", prPlanJobKey(ROW));
		await refuse(job);
		expect(recordPullRequestPlanOutcome).toHaveBeenCalledWith("job-1", job, "FAILED", null);
		expect(advanceAfterLoopJobEnded).toHaveBeenCalledWith(job, "FAILED");
		expect(recordPullRequestPlanOutcome.mock.invocationCallOrder[0]).toBeLessThan(
			advanceAfterLoopJobEnded.mock.invocationCallOrder[0],
		);
		expect(transitionEnv).not.toHaveBeenCalled();
		expect(settlePromotionForJob).not.toHaveBeenCalled();
	});

	it("advances the check of a DESIGN_FILE job", async () => {
		const job = failed("DESIGN_FILE", designFileJobKey(PR, HEAD), null);
		await refuse(job);
		expect(advanceAfterLoopJobEnded).toHaveBeenCalledWith(job, "FAILED");
		expect(recordPullRequestPlanOutcome).not.toHaveBeenCalled();
	});

	it("does not advance an environment's own PLAN, and a failing advance never throws", async () => {
		await refuse(failed("PLAN", null));
		expect(advanceAfterLoopJobEnded).not.toHaveBeenCalled();
		expect(transitionEnv).toHaveBeenCalledWith(expect.anything(), "env-1", "planFailed", "job-1", expect.anything());

		advanceAfterLoopJobEnded.mockRejectedValueOnce(new Error("GitHub 502"));
		await expect(refuse(failed("DESIGN_FILE", designFileJobKey(PR, HEAD), null))).resolves.toBeUndefined();
		expect(jlogError).toHaveBeenCalledWith("advance pull request check error", expect.anything());
	});
});

describe("recordJobFailed — the promotion a failed PLAN or DEPLOY backs (#9492)", () => {
	it.each(["PLAN", "DEPLOY"] as const)("settles the promotion of a failed %s as FAILED", async (type) => {
		await refuse(failed(type, null));
		expect(settlePromotionForJob).toHaveBeenCalledWith("job-1", "FAILED");
	});

	it("touches no promotion for a job type a promotion never waits on", async () => {
		await refuse(failed("DESTROY", null));
		expect(settlePromotionForJob).not.toHaveBeenCalled();
	});
});
