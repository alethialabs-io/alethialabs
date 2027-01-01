// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The APPLY-APPROVAL machine against real Postgres, under 16 concurrent actors (PX-L5, #9383; spec
// §4.4 step 3: "two approvals of one request").
//
// The machine is declared in lib/state-machines/apply-approval.ts (PX-L5d, #9390), and every move
// observed here is checked against that table. Its two contended transitions are the DECISION
// (`approve` | `reject`: pending → approved | rejected, lib/approvals/decide.ts) and the CONSUME
// (`consume`: approved → consumed, lib/approvals/gate.ts, in the transaction that queues the job). Both
// are a row lock plus a compare-and-set on the status, and both are driven here exactly as the console
// and the queue gate drive them, sixteen at a time:
//
//   * sixteen people deciding one request (half approve, half reject) produce exactly ONE decision,
//     and the row says whose;
//   I4 sixteen agent requests queuing a deploy on one approval: exactly one job stands, and it carries
//     the consumed approval bound to the plan digest; the other fifteen roll back with their jobs;
//   I4 eight people deciding while eight agent requests try to queue on the same undecided request:
//     a job stands only on an approve that committed first, at most one, and every deploy that stands
//     in the org carries a consumed approval of its own plan digest.
//
// Only the PDP is stubbed (proven elsewhere; not the subject).

import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({
		can: async () => ({ allowed: true }),
		enforce: async () => undefined,
	}),
}));

import { decideApproval } from "@/lib/approvals/decide";
import { authorizeApply } from "@/lib/approvals/gate";
import { getServiceDb } from "@/lib/db";
import { applyApprovals, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { APPLY_APPROVAL_MACHINE, type ApplyApprovalEvent, type ApplyApprovalStatus } from "@/lib/state-machines/apply-approval";
import { step } from "@/lib/state-machines/table";
import { actorDatabase, DB_ACTORS, race, runSettings } from "../exercise/state/invariants-db";
import { ApprovalOutbox } from "@/lib/approvals/events";

const ORG = randomUUID();
const REQUESTER = randomUUID();
const DIGEST = createHash("sha256").update(ORG).digest("hex");
const actors = actorDatabase();
const db = () => getServiceDb();
let projectId: string;
let envId: string;
let planId: string;

/**
 * A pending deploy approval of the seeded plan (or of `target`'s), requested by an agent; returns its
 * id. A request stays live (uq_apply_approvals_live_request) while pending or approved, so each round
 * names its own requester.
 */
async function requestApproval(requester: string, target?: { envId: string; planId: string }): Promise<string> {
	const [row] = await db()
		.insert(applyApprovals)
		.values({
			org_id: ORG,
			project_id: projectId,
			environment_id: target?.envId ?? envId,
			plan_job_id: target?.planId ?? planId,
			operation: "deploy",
			plan_sha256: DIGEST,
			requester_user_id: requester,
			requester_credential: "agent_oauth",
			expires_at: new Date(Date.now() + 60 * 60_000),
		})
		.returning({ id: applyApprovals.id });
	return row.id;
}

/**
 * Whether `from` → `to` is the declared table's path through `events`, every step legal: what a status
 * observed after a race must be explained by.
 */
function explained(from: ApplyApprovalStatus, events: readonly ApplyApprovalEvent[], to: ApplyApprovalStatus): boolean {
	let state = from;
	for (const e of events) {
		const r = step(APPLY_APPROVAL_MACHINE, state, e);
		if (!r.ok) return false;
		state = r.to;
	}
	return state === to;
}

/** A fresh environment of the seeded project with one succeeded PLAN, so no earlier round's run makes it stale. */
async function freshTarget(label: string): Promise<{ envId: string; planId: string }> {
	const [e] = await db()
		.insert(projectEnvironments)
		.values({ project_id: projectId, user_id: REQUESTER, name: label, stage: "staging", status: "ACTIVE", is_default: false })
		.returning({ id: projectEnvironments.id });
	const [plan] = await db()
		.insert(jobs)
		.values({ user_id: REQUESTER, org_id: ORG, project_id: projectId, environment_id: e.id, job_type: "PLAN", status: "SUCCESS", plan_sha256: DIGEST, config_snapshot: {}, requires_self_runner: false })
		.returning({ id: jobs.id });
	return { envId: e.id, planId: plan.id };
}

/**
 * Inserts a QUEUED DEPLOY of `target`'s plan as `requester`'s agent and asks the queue gate to cover it
 * with `approvalId`, in one transaction: the job stands only if the gate admitted it.
 */
async function queueDeploy(requester: string, target: { envId: string; planId: string }, approvalId: string) {
	return actors.db.transaction(async (tx) => {
		const [job] = await tx
			.insert(jobs)
			.values({
				user_id: requester,
				org_id: ORG,
				project_id: projectId,
				environment_id: target.envId,
				job_type: "DEPLOY",
				status: "QUEUED",
				plan_job_id: target.planId,
				plan_sha256: DIGEST,
				config_snapshot: {},
				requires_self_runner: false,
			})
			.returning({ id: jobs.id });
		const auth = await authorizeApply(
			tx,
			{ kind: "actor", actor: { userId: requester, orgId: ORG, credential: "agent_oauth" } },
			"deploy",
			{ orgId: ORG, projectId, environmentId: target.envId, jobId: job.id, planJobId: target.planId },
			approvalId,
		);
		return { jobId: job.id, approvalId: auth.approvalId };
	});
}

/** The approval row as it is now. */
async function readApproval(id: string) {
	const [row] = await db()
		.select({
			status: applyApprovals.status,
			approver_user_id: applyApprovals.approver_user_id,
			consumed_job_id: applyApprovals.consumed_job_id,
		})
		.from(applyApprovals)
		.where(eq(applyApprovals.id, id));
	return row;
}

describeIfDb("exercise · the apply-approval machine under concurrent actors (I4)", () => {
	beforeAll(async () => {
		const [p] = await db()
			.insert(projects)
			.values({ user_id: REQUESTER, org_id: ORG, project_name: `px-appr-${ORG.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [e] = await db()
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: REQUESTER, name: "staging", stage: "staging", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
		const [plan] = await db()
			.insert(jobs)
			.values({ user_id: REQUESTER, org_id: ORG, project_id: projectId, environment_id: envId, job_type: "PLAN", status: "SUCCESS", plan_sha256: DIGEST, config_snapshot: {}, requires_self_runner: false })
			.returning({ id: jobs.id });
		planId = plan.id;
	});

	afterAll(async () => {
		await db().update(jobs).set({ approval_id: null }).where(eq(jobs.org_id, ORG));
		await db().delete(applyApprovals).where(eq(applyApprovals.org_id, ORG));
		await db().delete(jobs).where(eq(jobs.org_id, ORG));
		await db().delete(projectEnvironments).where(eq(projectEnvironments.project_id, projectId));
		await db().delete(projects).where(eq(projects.id, projectId));
		await actors.close();
	});

	it(`${DB_ACTORS} people deciding one request at once produce exactly one decision`, async () => {
		const { sequences } = runSettings(10);
		const problems: string[] = [];
		for (let round = 0; round < sequences; round++) {
			const id = await requestApproval(randomUUID());
			const deciders: { userId: string; decision: "approve" | "reject" }[] = Array.from({ length: DB_ACTORS }, (_, i) => ({
				userId: randomUUID(),
				decision: i % 2 === 0 ? "approve" : "reject",
			}));
			const results = await race(DB_ACTORS, (i) =>
				actors.db.transaction((tx) =>
					decideApproval(
						tx,
						{ actor: { userId: deciders[i].userId, orgId: ORG, credential: "session" }, sessionId: randomUUID(), sessionCreatedAt: new Date() },
						id,
						{ decision: deciders[i].decision, reason: "exercise" },
						new ApprovalOutbox(),
					),
				),
			);
			const winners = results.flatMap((r, i) => (r.status === "fulfilled" && r.value.ok ? [deciders[i]] : []));
			const row = await readApproval(id);
			if (winners.length !== 1) {
				problems.push(`round ${round}: ${winners.length} decisions landed on one request (row is ${row.status})`);
				continue;
			}
			const want = winners[0].decision === "approve" ? "approved" : "rejected";
			if (row.status !== want || row.approver_user_id !== winners[0].userId) {
				problems.push(`round ${round}: the winner decided ${want} but the row says ${row.status} by ${row.approver_user_id ?? "nobody"}`);
			}
			if (!explained("pending", [winners[0].decision], row.status)) {
				problems.push(`round ${round}: pending → ${row.status} is not the table's ${winners[0].decision}`);
			}
		}
		expect(problems).toEqual([]);
	});

	it(`[I4] ${DB_ACTORS} deploys racing for one approval: exactly one job stands, bound to the consumed approval and its digest`, async () => {
		const approvalId = await requestApproval(REQUESTER);
		await db()
			.update(applyApprovals)
			.set({ status: "approved", approver_user_id: randomUUID(), decided_at: new Date() })
			.where(eq(applyApprovals.id, approvalId));

		const results = await race(DB_ACTORS, () =>
			actors.db.transaction(async (tx) => {
				const [job] = await tx
					.insert(jobs)
					.values({
						user_id: REQUESTER,
						org_id: ORG,
						project_id: projectId,
						environment_id: envId,
						job_type: "DEPLOY",
						status: "QUEUED",
						plan_job_id: planId,
						plan_sha256: DIGEST,
						config_snapshot: {},
						requires_self_runner: false,
					})
					.returning({ id: jobs.id });
				const auth = await authorizeApply(
					tx,
					{ kind: "actor", actor: { userId: REQUESTER, orgId: ORG, credential: "agent_oauth" } },
					"deploy",
					{ orgId: ORG, projectId, environmentId: envId, jobId: job.id, planJobId: planId },
					approvalId,
				);
				return { jobId: job.id, approvalId: auth.approvalId };
			}),
		);
		const stood = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
		expect(stood).toHaveLength(1);
		expect(stood[0].approvalId).toBe(approvalId);

		// The approval is consumed by exactly that job, and every DEPLOY that committed carries it.
		const row = await readApproval(approvalId);
		expect(row.status).toBe("consumed");
		expect(explained("approved", ["consume"], row.status)).toBe(true);
		expect(row.consumed_job_id).toBe(stood[0].jobId);
		const deploys = await db()
			.select({ id: jobs.id, approval_id: jobs.approval_id, plan_sha256: jobs.plan_sha256 })
			.from(jobs)
			.where(and(eq(jobs.org_id, ORG), eq(jobs.job_type, "DEPLOY")));
		expect(deploys).toEqual([{ id: stood[0].jobId, approval_id: approvalId, plan_sha256: DIGEST }]);
	});
	it(`[I4] ${DB_ACTORS / 2} people deciding while ${DB_ACTORS / 2} agents queue on one undecided request: a job stands only on a committed approve`, async () => {
		const { sequences } = runSettings(6);
		const problems: string[] = [];
		for (let round = 0; round < sequences; round++) {
			const requester = randomUUID();
			const target = await freshTarget(`px-appr-mixed-${round}`);
			const id = await requestApproval(requester, target);
			const deciders: { userId: string; decision: "approve" | "reject" }[] = Array.from({ length: DB_ACTORS / 2 }, (_, i) => ({
				userId: randomUUID(),
				decision: i % 2 === 0 ? "approve" : "reject",
			}));
			// Even actors decide, odd actors queue: the two kinds interleave from the first moment.
			const results = await race(DB_ACTORS, async (i) => {
				if (i % 2 === 1) return { kind: "queue" as const, ...(await queueDeploy(requester, target, id)) };
				const d = deciders[i / 2];
				const r = await actors.db.transaction((tx) =>
					decideApproval(
						tx,
						{ actor: { userId: d.userId, orgId: ORG, credential: "session" }, sessionId: randomUUID(), sessionCreatedAt: new Date() },
						id,
						{ decision: d.decision, reason: "exercise" },
						new ApprovalOutbox(),
					),
				);
				return { kind: "decide" as const, ok: r.ok, decider: d };
			});
			const settled = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
			const decisions = settled.flatMap((r) => (r.kind === "decide" && r.ok ? [r.decider] : []));
			const stood = settled.flatMap((r) => (r.kind === "queue" ? [r] : []));
			const row = await readApproval(id);
			if (decisions.length !== 1) {
				problems.push(`round ${round}: ${decisions.length} decisions landed on one request (row is ${row.status})`);
				continue;
			}
			const decision = decisions[0].decision;
			if (stood.length > 1) problems.push(`round ${round}: ${stood.length} deploys stood on one approval`);
			if (stood.length === 1) {
				if (decision !== "approve") problems.push(`round ${round}: a deploy stood on a request that was ${decision}ed`);
				if (stood[0].approvalId !== id) problems.push(`round ${round}: the deploy that stood carries approval ${stood[0].approvalId ?? "none"}`);
				if (row.consumed_job_id !== stood[0].jobId) problems.push(`round ${round}: the approval was consumed by ${row.consumed_job_id ?? "nothing"}, not the deploy that stood`);
			}
			const path: ApplyApprovalEvent[] = stood.length === 1 ? [decision, "consume"] : [decision];
			if (!explained("pending", path, row.status)) {
				problems.push(`round ${round}: pending → ${row.status} is not the table's ${path.join(" → ")}`);
			}
		}
		expect(problems).toEqual([]);

		// Every DEPLOY that stands in the org, from every test above, carries a consumed approval that
		// names it, of its own plan and digest.
		const deploys = await db()
			.select({ id: jobs.id, approval_id: jobs.approval_id, plan_job_id: jobs.plan_job_id, plan_sha256: jobs.plan_sha256 })
			.from(jobs)
			.where(and(eq(jobs.org_id, ORG), eq(jobs.job_type, "DEPLOY")));
		const unbound: string[] = [];
		for (const d of deploys) {
			if (!d.approval_id) {
				unbound.push(`${d.id}: no approval`);
				continue;
			}
			const [a] = await db()
				.select({ status: applyApprovals.status, consumed_job_id: applyApprovals.consumed_job_id, plan_job_id: applyApprovals.plan_job_id, plan_sha256: applyApprovals.plan_sha256 })
				.from(applyApprovals)
				.where(eq(applyApprovals.id, d.approval_id));
			if (!a || a.status !== "consumed" || a.consumed_job_id !== d.id || a.plan_job_id !== d.plan_job_id || a.plan_sha256 !== d.plan_sha256) {
				unbound.push(`${d.id}: approval ${d.approval_id} is ${a ? `${a.status}, consumed by ${a.consumed_job_id ?? "nothing"}` : "missing"}`);
			}
		}
		expect(unbound).toEqual([]);
	});
});
