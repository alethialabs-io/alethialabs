// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G5 (#6879): a pull request's candidate PLAN is not the environment's plan. When one ends, the
// job-status route records the outcome on its `git_pr_plans` row and does NOT move the environment's
// status, record the environment's cost or advance a promotion. An ordinary PLAN of the same
// environment still does all three — the control that shows the difference is the key, not the job.
// The candidate's end also moves the pull request's check forward (advanceAfterPlan).

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The alert lifecycle the route drives on a job's end (lib/alerts/*): stubbed, asserted elsewhere.
vi.mock("@/lib/alerts/job-failure", () => ({
	emitJobFailureAlert: vi.fn(),
	resolveJobSuccess: vi.fn(),
	resolveEnvironmentDestroyed: vi.fn(),
}));
vi.mock("@/lib/alerts/drift-alerts", () => ({ applyDriftScan: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));
vi.mock("@/lib/billing/runner-minutes-alert", () => ({ checkRunnerMinutesThreshold: vi.fn(async () => undefined) }));

const verifyRunnerToken = vi.fn();
vi.mock("@/lib/runners/auth", () => ({
	verifyRunnerToken: (req: Request) => verifyRunnerToken(req),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: vi.fn(() => ({ _: { schema: {}, fullSchema: {} } })),
}));
import { getServiceDb } from "@/lib/db";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/billing/meter", () => ({ reportJobUsageOnce: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/analytics/server", () => ({ captureServer: vi.fn() }));
vi.mock("@/lib/runners/state-lock", () => ({ releaseStateLocksForJob: vi.fn().mockResolvedValue(0) }));

const transitionEnv = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/db/env-status", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/db/env-status")>()),
	transitionEnv: (...a: unknown[]) => transitionEnv(...a),
}));
const recordEnvironmentCost = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/cost/record-environment-cost", () => ({
	recordEnvironmentCost: (...a: unknown[]) => recordEnvironmentCost(...a),
}));
const advancePromotionOnPlan = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/promotions/lifecycle", () => ({
	advancePromotionOnPlan: (...a: unknown[]) => advancePromotionOnPlan(...a),
	finalizePromotionOnDeploy: vi.fn().mockResolvedValue(undefined),
}));
const settleEnvForCancelledJob = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/jobs/settle-env", () => ({
	settleEnvForCancelledJob: (...a: unknown[]) => settleEnvForCancelledJob(...a),
}));
const settlePromotionForJob = vi.fn().mockResolvedValue(false);
vi.mock("@/lib/promotions/settle", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/promotions/settle")>();
	return { ...actual, settlePromotionForJob: (...a: unknown[]) => settlePromotionForJob(...a) };
});
const recordPullRequestPlanOutcome = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/git/pr-loop/plan-outcome", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/git/pr-loop/plan-outcome")>();
	return {
		...actual,
		recordPullRequestPlanOutcome: (...a: unknown[]) => recordPullRequestPlanOutcome(...a),
	};
});

const advanceAfterPlan = vi.fn().mockResolvedValue(undefined);
const advanceAfterDesignFile = vi.fn().mockResolvedValue(undefined);
const advanceAfterLoopJobEnded = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/git/pr-loop/advance", () => ({
	advanceAfterPlan: (...a: unknown[]) => advanceAfterPlan(...a),
	advanceAfterDesignFile: (...a: unknown[]) => advanceAfterDesignFile(...a),
	advanceAfterLoopJobEnded: (...a: unknown[]) => advanceAfterLoopJobEnded(...a),
}));

const PLAN_ROW = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const DIGEST = "e".repeat(64);

/** A stub db whose re-SELECT of the job returns `job`. */
function mockDb(job: Record<string, unknown>) {
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		execute: () => Promise.resolve([{ applied: true }]),
		update: () => ({ set: () => ({ where: () => ({ catch: () => Promise.resolve() }) }) }),
		select: () => db,
		from: () => db,
		where: () => db,
		limit: () => Promise.resolve([job]),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
}

/** A succeeded PLAN of environment `env-1`, with `idempotency_key`. */
function planJob(idempotency_key: string | null): Record<string, unknown> {
	return {
		job_type: "PLAN",
		project_id: "proj-1",
		environment_id: "env-1",
		org_id: "org-1",
		user_id: "user-1",
		cloud_identity_id: null,
		config_snapshot: {},
		execution_metadata: {
			cost_breakdown: { totalMonthlyCost: "1" },
			verify_receipt: { receipt: { plan_sha256: DIGEST }, algorithm: "ed25519" },
		},
		destroy_plan: false,
		idempotency_key,
		provider: "aws",
		traceparent: null,
		created_at: new Date(),
		claimed_at: new Date(),
	};
}

beforeAll(async () => {
	await import("@/app/api/jobs/[id]/status/route");
}, 60_000);

/** Invokes the PUT route. */
async function put(body: unknown) {
	const { PUT } = await import("@/app/api/jobs/[id]/status/route");
	return PUT(new Request("https://console.local/api/jobs/job-1/status", { method: "PUT", body: JSON.stringify(body) }), {
		params: Promise.resolve({ id: "job-1" }),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	verifyRunnerToken.mockResolvedValue({ runnerId: "11111111-1111-1111-1111-111111111111", tokenHash: "h", error: null });
});

describe("PUT /api/jobs/[id]/status — a pull request's candidate PLAN", () => {
	it("records the outcome with the digest and leaves the environment, its cost and promotions alone", async () => {
		mockDb(planJob(`git-pr-plan:${PLAN_ROW}`));
		const res = await put({ status: "SUCCESS", execution_metadata: { cost_breakdown: { totalMonthlyCost: "1" } } });
		expect(res.status).toBe(200);
		expect(recordPullRequestPlanOutcome).toHaveBeenCalledWith(
			"job-1",
			expect.objectContaining({ job_type: "PLAN" }),
			"SUCCESS",
			DIGEST,
		);
		expect(advanceAfterPlan).toHaveBeenCalledOnce();
		expect(transitionEnv).not.toHaveBeenCalled();
		expect(recordEnvironmentCost).not.toHaveBeenCalled();
		expect(advancePromotionOnPlan).not.toHaveBeenCalled();
	});

	it("still moves the environment for an ordinary PLAN", async () => {
		mockDb(planJob(null));
		const res = await put({ status: "SUCCESS", execution_metadata: { cost_breakdown: { totalMonthlyCost: "1" } } });
		expect(res.status).toBe(200);
		expect(recordPullRequestPlanOutcome).not.toHaveBeenCalled();
		expect(advanceAfterPlan).not.toHaveBeenCalled();
		expect(transitionEnv).toHaveBeenCalledWith(expect.anything(), "env-1", "planSuccess", "job-1", expect.anything());
		expect(recordEnvironmentCost).toHaveBeenCalled();
	});

	it("records the plan's cost from the STORED metadata when the SUCCESS post carries none (prod, 2026-12-22)", async () => {
		// The runner's real order: plan metadata merged by a PROCESSING post, then a bare SUCCESS.
		mockDb(planJob(null));
		const res = await put({ status: "SUCCESS" });
		expect(res.status).toBe(200);
		expect(recordEnvironmentCost).toHaveBeenCalledWith(
			expect.objectContaining({ planJobId: "job-1", costBreakdown: { totalMonthlyCost: "1" } }),
		);
	});

	it("returns a DEPLOYED environment to ACTIVE after its plan, not to DRAFT (#9424)", async () => {
		// The stub answers every SELECT with this one row, so the environment read sees the deploy stamp.
		mockDb({ ...planJob(null), last_deployed_at: new Date("2026-12-01T00:00:00Z") });
		const res = await put({ status: "SUCCESS", execution_metadata: { cost_breakdown: { totalMonthlyCost: "1" } } });
		expect(res.status).toBe(200);
		expect(transitionEnv).toHaveBeenCalledWith(
			expect.anything(),
			"env-1",
			"planSuccessDeployed",
			"job-1",
			expect.anything(),
		);
		expect(transitionEnv).not.toHaveBeenCalledWith(expect.anything(), "env-1", "planSuccess", "job-1", expect.anything());
	});

	it("returns an environment a failed first deploy may have left resources in to FAILED, not DRAFT (#9449)", async () => {
		// No deploy stamp, but the environment read reports a DEPLOY that began applying and never succeeded.
		mockDb({ ...planJob(null), last_deployed_at: null, partial: true });
		const res = await put({ status: "SUCCESS", execution_metadata: { cost_breakdown: { totalMonthlyCost: "1" } } });
		expect(res.status).toBe(200);
		expect(transitionEnv).toHaveBeenCalledWith(
			expect.anything(),
			"env-1",
			"planSuccessPartial",
			"job-1",
			expect.anything(),
		);
		expect(transitionEnv).not.toHaveBeenCalledWith(expect.anything(), "env-1", "planSuccess", "job-1", expect.anything());
	});

	it("advances a FAILED candidate once, through recordJobFailed — the path claim-time refusals share (#8417)", async () => {
		mockDb(planJob(`git-pr-plan:${PLAN_ROW}`));
		const res = await put({ status: "FAILED", error_message: "tofu plan failed" });
		expect(res.status).toBe(200);
		expect(recordPullRequestPlanOutcome).toHaveBeenCalledWith("job-1", expect.anything(), "FAILED", null);
		expect(advanceAfterLoopJobEnded).toHaveBeenCalledOnce();
		expect(advanceAfterLoopJobEnded).toHaveBeenCalledWith(expect.objectContaining({ job_type: "PLAN" }), "FAILED");
		expect(advanceAfterPlan).not.toHaveBeenCalled();
		expect(transitionEnv).not.toHaveBeenCalled();
	});
});

describe("PUT /api/jobs/[id]/status — a CANCELLED report and the promotion it backs (#9492)", () => {
	it("settles the promotion an ordinary PLAN backs as CANCELLED", async () => {
		mockDb(planJob(null));
		const res = await put({ status: "CANCELLED", error_message: "cancelled by the runner" });
		expect(res.status).toBe(200);
		expect(settlePromotionForJob).toHaveBeenCalledWith("job-1", "CANCELLED");
		// …and the environment leaves the in-flight status the plan's enqueue set (#9519).
		expect(settleEnvForCancelledJob).toHaveBeenCalledWith(expect.anything(), "job-1", "runnerCancelled");
	});

	it("leaves promotions alone for a pull request's candidate PLAN, which backs none", async () => {
		mockDb(planJob(`git-pr-plan:${PLAN_ROW}`));
		const res = await put({ status: "CANCELLED", error_message: "cancelled by the runner" });
		expect(res.status).toBe(200);
		expect(recordPullRequestPlanOutcome).toHaveBeenCalledWith("job-1", expect.anything(), "CANCELLED", null);
		expect(settlePromotionForJob).not.toHaveBeenCalled();
	});
});
