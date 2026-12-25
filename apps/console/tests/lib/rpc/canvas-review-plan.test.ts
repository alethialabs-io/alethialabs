// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6831: the board's server read contract for Deploy. A deploy is offered only for a plan
// `canvas.reviewPlan` calls current, so what is pinned here is each way a plan stops being current
// (no plan, a plan that did not succeed, a design saved since, a run queued since), the three values
// a deploy of the plan carries (job id, design revision, digest), and the deploy state the status
// read derives from the two design fingerprints.
//
// The rules are pure functions and are tested as such. The read is driven over a stubbed database:
// each `select()` answers the next queued result, in the order the read issues them.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted<{ results: unknown[][]; selects: number }>(() => ({ results: [], selects: 0 }));

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(async () => ({ orgId: "org-1", userId: "u1" })),
}));
vi.mock("@/app/server/actions/resolve", () => ({
	resolveActiveEnvironmentId: vi.fn(async () => "env-1"),
}));
vi.mock("@/lib/db", () => {
	/** A chain that resolves to the next queued result; a read past the queue fails the test. */
	const select = () => {
		const index = h.selects++;
		const db: Record<string, unknown> = {};
		Object.assign(db, {
			from: () => db,
			innerJoin: () => db,
			leftJoin: () => db,
			where: () => db,
			orderBy: () => db,
			limit: () => db,
			then: (resolve: (v: unknown) => void, reject: (e: Error) => void) => {
				const own = h.results[index];
				if (own === undefined) reject(new Error(`unexpected select #${index + 1}`));
				else resolve(own);
			},
		});
		return db;
	};
	return { getServiceDb: () => ({ select }), withActorScope: vi.fn(), withScope: vi.fn() };
});
vi.mock("@/lib/billing/job-quota", () => ({ assertJobQuotaAllowed: vi.fn() }));
vi.mock("@/lib/db/signed-job", () => ({ signedJob: vi.fn() }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
// The region-move warning has its own reads and its own suite (tests/integration/region-move.test.ts);
// here it answers "no move", so the select queue below stays the plan read's alone.
vi.mock("@/lib/projects/region-move-write", () => ({ readPendingRegionMove: vi.fn(async () => null) }));

import { type PlanCurrencyFacts, planStaleReason, resolveDeployState } from "@/lib/canvas/component-status";
import { ownSuccessfulDeploy, readReviewPlan } from "@/lib/rpc/procedures/canvas";

const DIGEST = "d00afee3a0a1aa46d3814c234df364d0ffee658def91126693e00cea6ab0f0c9";
const QUEUED_AT = new Date("2026-11-17T10:00:00.000Z");
const DEPLOYED_AT = new Date("2026-11-17T10:20:00.000Z");

/**
 * `execution_metadata.cost_breakdown` in the shape the runner records it — the Go
 * `infracost.CostBreakdown` serialised, amounts as decimal strings — carrying the totals prod plan
 * ec989e29 logged (AWS cluster only, 2026-12-22: "Monthly: $250.24, Diff: $250.24"). Its job page
 * showed that cost while the review panel for the same plan said "not priced". The resource lines
 * are illustrative; the reader takes only the totals and the currency.
 */
const RECORDED_BREAKDOWN = {
	version: "0.2",
	currency: "USD",
	totalMonthlyCost: "250.2400",
	totalHourlyCost: "0.3428",
	pastTotalMonthlyCost: "0",
	diffTotalMonthlyCost: "250.2400",
	timeGenerated: "2026-12-22T08:41:12Z",
	projects: [
		{
			name: "plan",
			breakdown: {
				resources: [{ name: "module.eks.aws_eks_cluster.this", resourceType: "aws_eks_cluster", monthlyCost: "73" }],
				totalMonthlyCost: "250.2400",
				totalHourlyCost: "0.3428",
			},
		},
	],
	summary: { total_monthly: 250.24, total_hourly: 0.3428, diff_monthly: 250.24, resources_with_cost: 5, resources_free: 0, total_resources: 5 },
};

/** A PLAN job row as the read selects it. */
function planRow(over: { status?: string; metadata?: unknown; runner_operator?: string | null } = {}) {
	return {
		id: "plan-1",
		status: over.status ?? "SUCCESS",
		created_at: QUEUED_AT,
		runner_operator: over.runner_operator === undefined ? "managed" : over.runner_operator,
		metadata:
			"metadata" in over
				? over.metadata
				: {
						plan_result: {
							resource_changes: [
								{ address: "aws_vpc.this", type: "aws_vpc", name: "this", change: { actions: ["create"] } },
								{ address: "aws_db_instance.a", type: "aws_db_instance", name: "a", change: { actions: ["update"] } },
								{ address: "aws_sqs_queue.q", type: "aws_sqs_queue", name: "q", change: { actions: ["delete"] } },
							],
						},
						verify_receipt: { receipt: { plan_sha256: DIGEST } },
						cost_breakdown: RECORDED_BREAKDOWN,
						cost_estimate: { status: "priced" },
					},
	};
}

/**
 * Queues the read's selects in the order it issues them: the environment guard, the latest plan,
 * the saved revision, then (only with a plan) the plan's revision and a later run. The cost is read
 * from the plan row itself, not a further select.
 */
function queue(input: {
	environment?: unknown[];
	plan?: unknown;
	savedRevision?: number | null;
	planRevision?: number | null;
	laterRun?: boolean;
	/** The later runs as the read selects them; overrides `laterRun`. */
	laterRuns?: unknown[];
	/** The environment's cluster, read only when the plan's own deploy is the one later run. */
	cluster?: unknown[];
}) {
	const revision = (id: number | null | undefined, fallback: number) =>
		id === null ? [] : [{ id: id ?? fallback }];
	h.results = [
		input.environment ?? [{ id: "env-1" }],
		input.plan ? [input.plan] : [],
		revision(input.savedRevision, 7),
	];
	if (!input.plan) return;
	h.results.push(
		revision(input.planRevision, 7),
		input.laterRuns ?? (input.laterRun ? [{ id: "deploy-1", job_type: "DEPLOY", status: "SUCCESS", plan_job_id: "plan-0", completed_at: null }] : []),
	);
	if (input.cluster) h.results.push(input.cluster);
}

/** A run queued after the plan, as the read selects it. */
function laterRun(over: { id?: string; job_type?: string; status?: string; plan_job_id?: string | null; completed_at?: Date | null } = {}) {
	return {
		id: over.id ?? "deploy-1",
		job_type: over.job_type ?? "DEPLOY",
		status: over.status ?? "SUCCESS",
		plan_job_id: over.plan_job_id === undefined ? "plan-1" : over.plan_job_id,
		completed_at: over.completed_at === undefined ? DEPLOYED_AT : over.completed_at,
	};
}

beforeEach(() => {
	h.results = [];
	h.selects = 0;
});

describe("planStaleReason — the staleness rule", () => {
	const current: PlanCurrencyFacts = { status: "SUCCESS", planRevision: "7", savedRevision: "7", runSincePlan: false };

	it("a successful plan of the saved design, with nothing run since, is current", () => {
		expect(planStaleReason(current)).toBeNull();
	});

	it("no plan job is never current", () => {
		expect(planStaleReason({ ...current, status: null, planRevision: null })).toBe("no-plan");
	});

	it.each(["QUEUED", "CLAIMED", "PROCESSING", "FAILED", "CANCELLED"] as const)(
		"a %s plan is not current, even of the saved design",
		(status) => {
			expect(planStaleReason({ ...current, status })).toBe("plan-not-succeeded");
		},
	);

	it("a design saved after the plan was queued makes it stale", () => {
		expect(planStaleReason({ ...current, savedRevision: "8" })).toBe("design-changed");
	});

	it("revisions are compared as written, not as numbers", () => {
		expect(planStaleReason({ ...current, planRevision: "07" })).toBe("design-changed");
	});

	it("a plan whose revision is not known is stale, never current", () => {
		expect(planStaleReason({ ...current, planRevision: null })).toBe("design-changed");
	});

	it("a build, deploy or destroy queued after the plan makes it stale", () => {
		expect(planStaleReason({ ...current, runSincePlan: true })).toBe("run-since-plan");
	});

	it("names the design change first when the design changed and a run was queued", () => {
		expect(planStaleReason({ ...current, savedRevision: "8", runSincePlan: true })).toBe("design-changed");
	});
});

describe("ownSuccessfulDeploy — when the run since the plan is the plan's own deploy", () => {
	const own = { id: "deploy-1", job_type: "DEPLOY", status: "SUCCESS", plan_job_id: "plan-1", completed_at: null };

	it("is the run when it is the only one, a DEPLOY of this plan, and it succeeded", () => {
		expect(ownSuccessfulDeploy("plan-1", [own])).toBe(own);
	});

	it("is null with no run since", () => {
		expect(ownSuccessfulDeploy("plan-1", [])).toBeNull();
	});

	it("is null when anything else ran too", () => {
		expect(ownSuccessfulDeploy("plan-1", [own, { ...own, id: "destroy-1", job_type: "DESTROY", plan_job_id: null }])).toBeNull();
	});

	it.each([
		["another plan's deploy", { plan_job_id: "plan-0" }],
		["a deploy with no plan", { plan_job_id: null }],
		["a failed deploy", { status: "FAILED" }],
		["a cancelled deploy", { status: "CANCELLED" }],
		["a build", { job_type: "BUILD" }],
		["a destroy", { job_type: "DESTROY" }],
	])("is null for %s", (_name, over) => {
		expect(ownSuccessfulDeploy("plan-1", [{ ...own, ...over }])).toBeNull();
	});
});

describe("resolveDeployState", () => {
	it("an environment with no deployed fingerprint was never deployed, whatever the design", () => {
		expect(resolveDeployState(null, "abc")).toBe("never");
		expect(resolveDeployState(null, null)).toBe("never");
		expect(resolveDeployState("", "abc")).toBe("never");
	});

	it("a saved design that differs from the deployed one is ahead", () => {
		expect(resolveDeployState("abc", "abd")).toBe("ahead");
	});

	it("a saved design equal to the deployed one is in sync", () => {
		expect(resolveDeployState("abc", "abc")).toBe("in-sync");
	});

	it("a deployed environment whose design could not be read is in sync, not ahead", () => {
		expect(resolveDeployState("abc", null)).toBe("in-sync");
	});
});

describe("readReviewPlan (canvas.reviewPlan)", () => {
	it("answers the current plan with the three values a deploy of it carries", async () => {
		queue({ plan: planRow() });
		expect(await readReviewPlan("p1", null)).toEqual({
			environmentId: "env-1",
			planJobId: "plan-1",
			status: "SUCCESS",
			createdAt: QUEUED_AT.toISOString(),
			summary: { create: 1, update: 1, delete: 1, replace: 0 },
			cost: { totalMonthly: 250.24, currency: "USD" },
			costUnpricedReason: null,
			runnerOperator: "managed",
			designRevision: "7",
			savedRevision: "7",
			digest: DIGEST,
			current: true,
			staleReason: null,
			regionMove: null,
			deployed: null,
		});
		// Guard, plan, saved revision, plan revision, later run: nothing else is read.
		expect(h.selects).toBe(5);
	});

	it("an environment with no plan job has nothing to deploy, and reads only what that needs", async () => {
		queue({});
		expect(await readReviewPlan("p1", null)).toEqual({
			environmentId: "env-1",
			planJobId: null,
			status: null,
			createdAt: null,
			summary: null,
			cost: null,
			costUnpricedReason: null,
			runnerOperator: null,
			designRevision: null,
			savedRevision: "7",
			digest: null,
			current: false,
			staleReason: "no-plan",
			regionMove: null,
			deployed: null,
		});
		expect(h.selects).toBe(3);
	});

	it("a design saved after the plan was queued makes the plan stale, and both revisions are answered", async () => {
		queue({ plan: planRow(), savedRevision: 9, planRevision: 7 });
		expect(await readReviewPlan("p1", null)).toMatchObject({
			planJobId: "plan-1",
			designRevision: "7",
			savedRevision: "9",
			current: false,
			staleReason: "design-changed",
		});
	});

	it("a project with no design-write record reads revision 0 on both sides, so its plan is current", async () => {
		queue({ plan: planRow(), savedRevision: null, planRevision: null });
		expect(await readReviewPlan("p1", null)).toMatchObject({
			designRevision: "0",
			savedRevision: "0",
			current: true,
		});
	});

	it("a run queued after the plan makes it stale", async () => {
		queue({ plan: planRow(), laterRun: true });
		expect(await readReviewPlan("p1", null)).toMatchObject({ current: false, staleReason: "run-since-plan" });
	});

	it("a run of ANOTHER plan queued after this one leaves it out of date, not deployed", async () => {
		queue({ plan: planRow(), laterRuns: [laterRun({ plan_job_id: "plan-0" })] });
		expect(await readReviewPlan("p1", null)).toMatchObject({ staleReason: "run-since-plan", deployed: null });
		// No cluster read: nothing was deployed from this plan.
		expect(h.selects).toBe(5);
	});

	it("this plan's own successful deploy, the only run since, answers it as deployed, with the cluster (2026-12-23)", async () => {
		queue({ plan: planRow(), laterRuns: [laterRun()], cluster: [{ id: "cluster-1" }] });
		expect(await readReviewPlan("p1", null)).toMatchObject({
			current: false,
			staleReason: "run-since-plan",
			deployed: { jobId: "deploy-1", completedAt: DEPLOYED_AT.toISOString(), clusterId: "cluster-1" },
		});
		expect(h.selects).toBe(6);
	});

	it("a deployed environment with no cluster row answers no cluster, not a guessed one", async () => {
		queue({ plan: planRow(), laterRuns: [laterRun()], cluster: [] });
		expect((await readReviewPlan("p1", null)).deployed).toEqual({
			jobId: "deploy-1",
			completedAt: DEPLOYED_AT.toISOString(),
			clusterId: null,
		});
	});

	it("a failed own deploy is not deployed", async () => {
		queue({ plan: planRow(), laterRuns: [laterRun({ status: "FAILED" })] });
		expect((await readReviewPlan("p1", null)).deployed).toBeNull();
	});

	it("a failed plan of the saved design is not current", async () => {
		queue({ plan: planRow({ status: "FAILED", metadata: null }) });
		expect(await readReviewPlan("p1", null)).toMatchObject({
			status: "FAILED",
			summary: null,
			cost: null,
			digest: null,
			current: false,
			staleReason: "plan-not-succeeded",
		});
	});

	it("a receipt value that is not a SHA-256 is no digest", async () => {
		for (const plan_sha256 of ["abc", DIGEST.toUpperCase(), `${DIGEST}0`, ""]) {
			h.selects = 0;
			queue({ plan: planRow({ metadata: { verify_receipt: { receipt: { plan_sha256 } } } }) });
			expect((await readReviewPlan("p1", null)).digest).toBeNull();
		}
	});

	it("a plan with no receipt has no digest and stays current: the digest is not part of the rule", async () => {
		queue({ plan: planRow({ metadata: { plan_result: { resource_changes: [] } } }) });
		expect(await readReviewPlan("p1", null)).toMatchObject({
			digest: null,
			summary: { create: 0, update: 0, delete: 0, replace: 0 },
			current: true,
		});
	});

	it("a plan that was never priced has no cost", async () => {
		queue({ plan: planRow({ metadata: { plan_result: { resource_changes: [] } } }) });
		expect((await readReviewPlan("p1", null)).cost).toBeNull();
	});

	it("prices the plan from the breakdown the runner recorded on it (prod plan ec989e29)", async () => {
		queue({ plan: planRow() });
		const answer = await readReviewPlan("p1", null);
		expect(answer.cost).toEqual({ totalMonthly: 250.24, currency: "USD" });
		expect(answer.costUnpricedReason).toBeNull();
	});

	it("an unpriced plan answers the reason the runner recorded (prod, 2026-12-21: no pricing key)", async () => {
		queue({
			plan: planRow({ metadata: { cost_estimate: { status: "unpriced", reason: "no_pricing_key" } } }),
		});
		const answer = await readReviewPlan("p1", null);
		expect(answer.cost).toBeNull();
		expect(answer.costUnpricedReason).toBe("no_pricing_key");
	});

	it("answers who operates the plan's runner, so the unpriced line names the pricing key only to its owner", async () => {
		queue({ plan: planRow({ runner_operator: "self" }) });
		expect((await readReviewPlan("p1", null)).runnerOperator).toBe("self");
		h.selects = 0;
		queue({ plan: planRow({ runner_operator: null }) });
		expect((await readReviewPlan("p1", null)).runnerOperator).toBeNull();
	});

	it("a priced plan answers no unpriced reason, whatever the metadata says", async () => {
		queue({
			plan: planRow({
				metadata: { cost_breakdown: RECORDED_BREAKDOWN, cost_estimate: { status: "unpriced", reason: "estimate_failed" } },
			}),
		});
		const answer = await readReviewPlan("p1", null);
		expect(answer.cost).toEqual({ totalMonthly: 250.24, currency: "USD" });
		expect(answer.costUnpricedReason).toBeNull();
	});

	it("refuses an environment outside the actor's org as NOT_FOUND before any plan is read", async () => {
		queue({ environment: [] });
		await expect(readReviewPlan("p-foreign", null)).rejects.toMatchObject({
			name: "ActionRefusal",
			kind: "not-found",
		});
		expect(h.selects).toBe(1);
	});
});
