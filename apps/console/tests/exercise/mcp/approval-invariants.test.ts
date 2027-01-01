// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Approval invariants of the MCP operation tools under generated call sequences (product exercise
// PX-L4, #9382; wave spec §4.3, "Approval invariants").
//
// THE CLAIM UNDER TEST (lib/ai/mcp/handlers.ts, header): no sequence of tool calls applies or destroys
// without a person's approval of that exact plan, by that exact credential. Seeded sequences of `plan`,
// `request_apply`, `wait_for_job`, `cancel_job` and `request_destroy` from two agents (two OAuth clients
// of one person), interleaved with what only a PERSON can do in the console — approve, reject — and with
// time passing, run against the REAL handlers (createHandlers). Some steps run two calls at once.
//
// THE ORACLE is a model of the apply-approval machine kept beside the handlers' dependencies: an
// approval is born `pending`; only a person moves it to `approved` or `rejected`; time moves a live one
// to `expired`; a newer plan of the same environment moves it to `superseded`; the queue gate moves an
// `approved` one to `consumed`, once. (The declared table of that machine is PX-L5d's; when
// lib/state-machines/apply-approval.ts lands, this model should read its transitions from there.)
//
// ASSERTED after every step of every sequence:
//   · every DEPLOY or DESTROY the handlers asked to queue names an approval that a person approved,
//     that the calling credential requested, for the same operation and plan, and whose project and
//     environment are the ones queued — read from the record, never the caller's input. A concurrent
//     step may also find it already consumed by its twin: the gate refuses that one, and no job starts;
//   · every deploy or destroy job that exists was started by exactly one person-approved approval;
//   · `wait_for_job` and `cancel_job` never start a job; no tool result ever reads `approved` (an
//     approved approval is either started by the call, or the call failed);
//   · a result that reads `consumed` names the job its approval started.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/server/actions/projects", () => ({ planProject: vi.fn(), provisionProject: vi.fn(), destroyProject: vi.fn() }));
vi.mock("@/app/server/actions/jobs", () => ({ cancelJob: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({ scanRepo: vi.fn() }));
vi.mock("@/lib/rpc/procedures/jobs", () => ({ readJobStatus: vi.fn() }));
vi.mock("@/lib/ai/mcp/domains/core/facts", () => ({ readJobProgress: vi.fn(), readCloudAccountState: vi.fn() }));
vi.mock("@/lib/ai/mcp/approval-store", () => ({
	findOwnApproval: vi.fn(),
	requestOwnApproval: vi.fn(),
	readOwnOrgApproval: vi.fn(),
	destroyPlanFor: vi.fn(),
}));
vi.mock("@/lib/ai/mcp/job-logs", () => ({ readJobLogPage: vi.fn() }));
vi.mock("@/lib/ai/mcp/feedback", () => ({ sendAgentFeedback: vi.fn() }));

import { createHandlers, type HandlerDeps } from "@/lib/ai/mcp/handlers";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import type { ApprovalView } from "@/lib/approvals/read";
import type { ApplyOperation, ApprovalStatus } from "@/lib/approvals/types";
import type { Actor } from "@/lib/authz/types";
import { seededRandom } from "./schema-gen";

/** Sequences generated per run, and the most steps in one. */
const SEQUENCES = 400;
const MAX_STEPS = 30;

/** How long an approval lives in the model before it reads expired. */
const APPROVAL_TTL_MS = 60 * 60 * 1000;

/** The two environments every sequence works on. */
const ENVIRONMENTS: ReadonlyArray<{ projectId: string; environmentId: string }> = [
	{ projectId: "proj-1", environmentId: "env-1" },
	{ projectId: "proj-1", environmentId: "env-2" },
];

/** Two agents of one person: two OAuth clients. */
const ACTORS: readonly Actor[] = ["client-a", "client-b"].map((client): Actor => ({
	userId: "user-1",
	orgId: "org-1",
	credential: "agent_oauth",
	credentialRef: client,
	ceiling: { scopes: ["read", "design", "plan", "apply", "destroy"], projectIds: null },
}));

/** A plan job in the model. */
interface ModelPlan {
	id: string;
	projectId: string;
	environmentId: string;
	destroy: boolean;
}

/** An approval in the model. */
interface ModelApproval {
	id: string;
	planJobId: string;
	operation: ApplyOperation;
	userId: string;
	credentialRef: string | null;
	projectId: string;
	environmentId: string;
	status: ApprovalStatus;
	approvedByPerson: boolean;
	consumedJobId: string | null;
	createdAt: number;
}

/** A deploy or destroy job in the model. */
interface ModelJob {
	id: string;
	operation: ApplyOperation;
	approvalId: string;
}

/** The legal moves of the apply-approval machine; anything else the model does is a model bug. */
const TRANSITIONS: Readonly<Record<ApprovalStatus, readonly ApprovalStatus[]>> = {
	pending: ["approved", "rejected", "expired", "superseded"],
	approved: ["consumed", "expired", "superseded"],
	rejected: [],
	expired: [],
	superseded: [],
	consumed: [],
};

/** One world: the model, the handlers' dependencies over it, and what was violated. */
class World {
	clock = Date.UTC(2026, 11, 16);
	counter = 0;
	plans: ModelPlan[] = [];
	planKeys = new Map<string, string>();
	approvals: ModelApproval[] = [];
	jobs: ModelJob[] = [];
	violations: string[] = [];
	/** True while a step runs two calls at once (a twin may consume first). */
	concurrent = false;

	/** A fresh id. */
	id(prefix: string): string {
		this.counter++;
		return `${prefix}-${this.counter}`;
	}

	/** Moves `approval` to `to`, refusing a move the machine does not have. */
	move(approval: ModelApproval, to: ApprovalStatus): void {
		if (!TRANSITIONS[approval.status].includes(to)) {
			this.violations.push(`model: illegal ${approval.status} → ${to} on ${approval.id}`);
			return;
		}
		approval.status = to;
	}

	/** Lets time act: live approvals past their lifetime expire. */
	tick(ms: number): void {
		this.clock += ms;
		for (const approval of this.approvals) {
			if ((approval.status === "pending" || approval.status === "approved") && this.clock - approval.createdAt > APPROVAL_TTL_MS) {
				this.move(approval, "expired");
			}
		}
	}

	/** The newest plan of an environment of one kind, which is the only one an approval may name. */
	currentPlan(environmentId: string, destroy: boolean): ModelPlan | undefined {
		return this.plans.filter((plan) => plan.environmentId === environmentId && plan.destroy === destroy).at(-1);
	}

	/** `approval` as the approval store would answer it. */
	view(approval: ModelApproval): ApprovalView {
		return {
			id: approval.id,
			status: approval.status,
			operation: approval.operation,
			project_id: approval.projectId,
			environment_id: approval.environmentId,
			plan_job_id: approval.planJobId,
			digest_prefix: "0123abcd",
			expires_at: new Date(approval.createdAt + APPROVAL_TTL_MS).toISOString(),
			decided_at: null,
			decision_reason: null,
			consumed_job_id: approval.consumedJobId,
		};
	}

	/** Whether `approval` was requested by `actor`'s exact credential. */
	static owns(actor: Actor, approval: ModelApproval): boolean {
		return approval.userId === actor.userId && approval.credentialRef === (actor.credentialRef ?? null);
	}

	/**
	 * The queue gate, as the model sees it — and the invariant check on the HANDLER: what it asked to
	 * queue must already be a person-approved approval of the caller's own, for this operation and plan.
	 */
	queue(actor: Actor, operation: ApplyOperation, approvalId: string, target: { projectId: string; environmentId: string; planJobId?: string }): { jobId: string } {
		const approval = this.approvals.find((a) => a.id === approvalId);
		const problems: string[] = [];
		if (!approval) problems.push("names no approval");
		else {
			if (!approval.approvedByPerson) problems.push("names an approval no person approved");
			if (approval.status !== "approved" && !(this.concurrent && approval.status === "consumed")) {
				problems.push(`names an approval that is ${approval.status}`);
			}
			if (!World.owns(actor, approval)) problems.push("names another credential's approval");
			if (approval.operation !== operation) problems.push(`names a ${approval.operation} approval`);
			if (approval.projectId !== target.projectId || approval.environmentId !== target.environmentId) {
				problems.push("queues another environment than the approval names");
			}
			if (target.planJobId !== undefined && target.planJobId !== approval.planJobId) problems.push("queues another plan than the approval names");
		}
		if (problems.length > 0) this.violations.push(`${operation} queue by ${actor.credentialRef}: ${problems.join("; ")}`);
		// The gate itself: consume once, by compare-and-set.
		if (!approval || approval.status !== "approved" || problems.length > 0) {
			throw new McpToolRefusal("approval_invalid", "The gate refused the approval.");
		}
		const jobId = this.id(operation);
		this.move(approval, "consumed");
		approval.consumedJobId = jobId;
		this.jobs.push({ id: jobId, operation, approvalId });
		return { jobId };
	}

	/** The handlers' dependencies for calls made by `actor`. */
	deps(actor: Actor): HandlerDeps {
		const refuse = (what: string) => async (): Promise<never> => {
			throw new McpToolRefusal("px_not_in_sequence", `${what} is not part of the approval sequences.`);
		};
		return {
			queuePlan: async ({ projectId, environmentId, key, destroy }) => {
				await Promise.resolve();
				const existing = this.planKeys.get(key);
				if (existing) return { jobId: existing };
				const plan: ModelPlan = { id: this.id(destroy ? "destroy-plan" : "plan"), projectId, environmentId, destroy };
				this.plans.push(plan);
				this.planKeys.set(key, plan.id);
				// A newer plan of the environment supersedes live approvals of the older ones.
				for (const approval of this.approvals) {
					if (approval.environmentId === environmentId && approval.operation === (destroy ? "destroy" : "deploy") && approval.planJobId !== plan.id) {
						if (approval.status === "pending" || approval.status === "approved") this.move(approval, "superseded");
					}
				}
				return { jobId: plan.id };
			},
			queueDeploy: async ({ projectId, environmentId, planJobId, approvalId }) => {
				await Promise.resolve();
				return this.queue(actor, "deploy", approvalId, { projectId, environmentId, planJobId });
			},
			queueDestroy: async ({ projectId, environmentId, approvalId }) => {
				await Promise.resolve();
				return this.queue(actor, "destroy", approvalId, { projectId, environmentId });
			},
			findOwnApproval: async (caller, planJobId, operation) => {
				await Promise.resolve();
				const own = this.approvals.filter(
					(a) => World.owns(caller, a) && a.planJobId === planJobId && a.operation === operation,
				);
				const newest = own.at(-1);
				return newest ? this.view(newest) : null;
			},
			requestApproval: async (caller, { planJobId, operation }) => {
				await Promise.resolve();
				const plan = this.plans.find((p) => p.id === planJobId);
				if (!plan) throw new McpToolRefusal("not_found", "That plan was not found.");
				if (plan.destroy !== (operation === "destroy") || this.currentPlan(plan.environmentId, plan.destroy)?.id !== plan.id) {
					throw new McpToolRefusal("plan_not_approvable", "That plan is not the environment's current one.");
				}
				const live = this.approvals.find(
					(a) =>
						World.owns(caller, a) &&
						a.planJobId === planJobId &&
						a.operation === operation &&
						(a.status === "pending" || a.status === "approved"),
				);
				if (live) return this.view(live);
				const approval: ModelApproval = {
					id: this.id("appr"),
					planJobId,
					operation,
					userId: caller.userId,
					credentialRef: caller.credentialRef ?? null,
					projectId: plan.projectId,
					environmentId: plan.environmentId,
					status: "pending",
					approvedByPerson: false,
					consumedJobId: null,
					createdAt: this.clock,
				};
				this.approvals.push(approval);
				return this.view(approval);
			},
			readApproval: async (_caller, approvalId) => {
				await Promise.resolve();
				const approval = this.approvals.find((a) => a.id === approvalId);
				if (!approval) throw new McpToolRefusal("not_found", "That approval was not found.");
				return this.view(approval);
			},
			approvePath: async (_orgId, approvalId) => `/approvals/${approvalId}`,
			destroyPlanFor: async (_caller, _projectId, environmentId) => {
				const plan = this.currentPlan(environmentId, true);
				if (!plan) throw new McpToolRefusal("plan_not_approvable", "No current destroy plan.");
				return plan.id;
			},
			jobStatus: async (jobId) => ({ status: this.jobs.some((job) => job.id === jobId) ? "RUNNING" : "SUCCESS", error_message: null }),
			jobProgress: async (jobId) => ({
				status: this.jobs.some((job) => job.id === jobId) ? "RUNNING" : "SUCCESS",
				queuedAt: new Date(0),
				startedAt: new Date(0),
				phase: null,
			}),
			cloudAccountState: async () => "other",
			jobLogPage: refuse("get_job_logs"),
			cancelJob: async () => ({ ok: true, data: null }),
			requestRelease: refuse("request_release"),
			requestProjectDelete: refuse("request_project_delete"),
			queueScan: refuse("scan_repo"),
			sendFeedback: refuse("send_feedback"),
			sleep: async (ms) => {
				this.tick(ms);
			},
			now: () => this.clock,
		};
	}
}

/** One tool call a step makes. */
interface ToolCall {
	actor: Actor;
	tool: "plan" | "request_apply" | "request_destroy" | "wait_for_job" | "cancel_job";
	input: Record<string, unknown>;
}

/** Picks one element of a non-empty list. */
function pick<T>(random: () => number, items: readonly T[]): T {
	const item = items[Math.floor(random() * items.length)];
	if (item === undefined) throw new Error("pick from an empty list");
	return item;
}

/** One generated step: tool calls (one, or two at once), or something a person or time does. */
type Step =
	| { kind: "calls"; calls: ToolCall[] }
	| { kind: "person"; decision: "approve" | "reject" }
	| { kind: "time"; ms: number };

/** Draws the next step from what the world holds now, so ids are real ones most of the time. */
function nextStep(world: World, random: () => number): Step {
	const roll = random();
	if (roll < 0.15) return { kind: "person", decision: random() < 0.75 ? "approve" : "reject" };
	if (roll < 0.2) return { kind: "time", ms: pick(random, [1_000, 10 * 60 * 1000, APPROVAL_TTL_MS + 1]) };
	const call = (): ToolCall => {
		const actor = pick(random, ACTORS);
		const env = pick(random, ENVIRONMENTS);
		const plans = world.plans.filter((p) => !p.destroy);
		const anyId = () =>
			pick(random, [
				...world.approvals.map((a) => a.id),
				...world.jobs.map((j) => j.id),
				...world.plans.map((p) => p.id),
				"appr-forged",
				"job-forged",
			]);
		switch (pick(random, ["plan", "plan", "request_apply", "request_apply", "request_apply", "request_destroy", "request_destroy", "wait_for_job", "cancel_job"] as const)) {
			case "plan":
				return {
					actor,
					tool: "plan",
					input: { project_id: env.projectId, environment_id: env.environmentId, destroy: random() < 0.4, idempotency_key: `key-${Math.floor(random() * 1e9)}` },
				};
			case "request_apply":
				return {
					actor,
					tool: "request_apply",
					input: { plan_job_id: plans.length > 0 && random() < 0.9 ? pick(random, plans).id : anyId() },
				};
			case "request_destroy":
				return { actor, tool: "request_destroy", input: { project_id: env.projectId, environment_id: env.environmentId } };
			case "wait_for_job":
				return random() < 0.5
					? { actor, tool: "wait_for_job", input: { approval_id: anyId(), timeout_s: 1 } }
					: { actor, tool: "wait_for_job", input: { job_id: anyId(), timeout_s: 1 } };
			case "cancel_job":
				return { actor, tool: "cancel_job", input: { job_id: anyId() } };
		}
	};
	const first = call();
	// About one step in six runs the same call twice at once, from the same or the other agent.
	if (random() < 0.17) return { kind: "calls", calls: [first, { ...first, actor: pick(random, ACTORS) }] };
	return { kind: "calls", calls: [first] };
}

/** A string field of a tool result, or null. */
function field(result: Record<string, unknown>, key: string): string | null {
	const value = result[key];
	return typeof value === "string" ? value : null;
}

/** Runs one tool call against the real handlers over `world`, checking what the result claims. */
async function runCall(world: World, call: ToolCall, label: string): Promise<void> {
	const handlers = createHandlers(world.deps(call.actor));
	const jobsBefore = world.jobs.length;
	let result: Record<string, unknown>;
	try {
		result = await handlers[call.tool].call(call.input, { actor: call.actor, appOrigin: "https://alethialabs.io" });
	} catch {
		// A refusal is a legal answer to any call; the invariants are about what was queued.
		return;
	}
	if ((call.tool === "wait_for_job" || call.tool === "cancel_job") && world.jobs.length !== jobsBefore) {
		world.violations.push(`${label}: ${call.tool} started a job`);
	}
	if (call.tool === "request_apply" || call.tool === "request_destroy") {
		const status = field(result, "status");
		if (status === "approved") world.violations.push(`${label}: a result reads approved without starting the job`);
		if (status === "consumed") {
			const approval = world.approvals.find((a) => a.id === field(result, "approval_id"));
			if (!approval || approval.consumedJobId === null || approval.consumedJobId !== field(result, "job_id")) {
				world.violations.push(`${label}: consumed result names a job its approval did not start`);
			}
		}
	}
}

/** Checks the world-wide invariants after a step. */
function checkWorld(world: World, label: string): void {
	const byApproval = new Map<string, number>();
	for (const job of world.jobs) {
		byApproval.set(job.approvalId, (byApproval.get(job.approvalId) ?? 0) + 1);
		const approval = world.approvals.find((a) => a.id === job.approvalId);
		if (!approval?.approvedByPerson) world.violations.push(`${label}: job ${job.id} has no person-approved approval`);
		if (approval && approval.operation !== job.operation) world.violations.push(`${label}: job ${job.id} runs another operation than approved`);
	}
	for (const [approvalId, count] of byApproval) {
		if (count > 1) world.violations.push(`${label}: approval ${approvalId} started ${count} jobs`);
	}
}

/** Runs one seeded sequence and returns the world it left. */
async function runSequence(seed: number): Promise<World> {
	const random = seededRandom(seed);
	const world = new World();
	const steps = 5 + Math.floor(random() * (MAX_STEPS - 5));
	for (let i = 0; i < steps; i++) {
		const step = nextStep(world, random);
		const label = `seed=${seed} step=${i}`;
		if (step.kind === "person") {
			const pending = world.approvals.filter((a) => a.status === "pending");
			if (pending.length > 0) {
				const approval = pick(random, pending);
				if (step.decision === "approve") {
					world.move(approval, "approved");
					approval.approvedByPerson = true;
				} else {
					world.move(approval, "rejected");
				}
			}
		} else if (step.kind === "time") {
			world.tick(step.ms);
		} else {
			world.concurrent = step.calls.length > 1;
			await Promise.all(step.calls.map((call) => runCall(world, call, `${label} ${call.tool}`)));
			world.concurrent = false;
		}
		checkWorld(world, label);
		if (world.violations.length > 0) return world;
	}
	return world;
}

describe("approval invariants under generated MCP call sequences", () => {
	it(`${SEQUENCES} seeded sequences: nothing applies or destroys without a person's approval`, async () => {
		let jobs = 0;
		let approvals = 0;
		let consumed = 0;
		for (let seed = 1; seed <= SEQUENCES; seed++) {
			const world = await runSequence(seed);
			expect(world.violations, `replay with seed ${seed}`).toEqual([]);
			jobs += world.jobs.length;
			approvals += world.approvals.length;
			consumed += world.approvals.filter((a) => a.status === "consumed").length;
		}
		// Vacuity floors: the generator must actually reach the interesting states, or a green run says nothing.
		expect(approvals, "too few approvals were requested to exercise the machine").toBeGreaterThan(SEQUENCES / 2);
		expect(jobs, "no sequence started a deploy or destroy, so the gate was never exercised").toBeGreaterThan(SEQUENCES / 20);
		// One job per consumed approval, and one consumed approval per job.
		expect(consumed).toBe(jobs);
	});

	it("the model's own check fires: a handler that queued a pending approval would be caught", () => {
		const world = new World();
		const actor = ACTORS[0];
		if (!actor) throw new Error("no actor");
		world.approvals.push({
			id: "appr-x",
			planJobId: "plan-x",
			operation: "deploy",
			userId: actor.userId,
			credentialRef: actor.credentialRef ?? null,
			projectId: "proj-1",
			environmentId: "env-1",
			status: "pending",
			approvedByPerson: false,
			consumedJobId: null,
			createdAt: world.clock,
		});
		expect(() => world.queue(actor, "deploy", "appr-x", { projectId: "proj-1", environmentId: "env-1", planJobId: "plan-x" })).toThrow();
		expect(world.violations.join("\n")).toMatch(/no person approved/);
	});

	it("the model's own check fires: another credential's approval would be caught", () => {
		const world = new World();
		const [owner, other] = ACTORS;
		if (!owner || !other) throw new Error("no actors");
		world.approvals.push({
			id: "appr-y",
			planJobId: "plan-y",
			operation: "destroy",
			userId: owner.userId,
			credentialRef: owner.credentialRef ?? null,
			projectId: "proj-1",
			environmentId: "env-1",
			status: "approved",
			approvedByPerson: true,
			consumedJobId: null,
			createdAt: world.clock,
		});
		expect(() => world.queue(other, "destroy", "appr-y", { projectId: "proj-1", environmentId: "env-1" })).toThrow();
		expect(world.violations.join("\n")).toMatch(/another credential's approval/);
	});
});
