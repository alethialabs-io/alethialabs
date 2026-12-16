// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The APPLY-APPROVAL machine against real Postgres, under 16 concurrent actors (PX-L5, #9383; spec
// §4.4 step 3: "two approvals of one request").
//
// The machine is not declared yet (PX-L5d, #9390, declares it). Its two contended transitions are the
// DECISION (pending → approved | rejected, lib/approvals/decide.ts) and the CONSUME (approved →
// consumed, lib/approvals/gate.ts, in the transaction that queues the job). Both are a row lock plus
// a compare-and-set on the status, and both are driven here exactly as the console and the queue gate
// drive them, sixteen at a time:
//
//   * sixteen people deciding one request (half approve, half reject) produce exactly ONE decision,
//     and the row says whose;
//   I4 sixteen agent requests queuing a deploy on one approval: exactly one job stands, and it carries
//     the consumed approval bound to the plan digest; the other fifteen roll back with their jobs.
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
import { actorDatabase, DB_ACTORS, race, runSettings } from "../exercise/state/invariants-db";

const ORG = randomUUID();
const REQUESTER = randomUUID();
const DIGEST = createHash("sha256").update(ORG).digest("hex");
const actors = actorDatabase();
const db = () => getServiceDb();
let projectId: string;
let envId: string;
let planId: string;

/**
 * A pending deploy approval of the seeded plan, requested by an agent; returns its id. A request stays
 * live (uq_apply_approvals_live_request) while pending or approved, so each round names its own requester.
 */
async function requestApproval(requester: string): Promise<string> {
	const [row] = await db()
		.insert(applyApprovals)
		.values({
			org_id: ORG,
			project_id: projectId,
			environment_id: envId,
			plan_job_id: planId,
			operation: "deploy",
			plan_sha256: DIGEST,
			requester_user_id: requester,
			requester_credential: "agent_oauth",
			expires_at: new Date(Date.now() + 60 * 60_000),
		})
		.returning({ id: applyApprovals.id });
	return row.id;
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
		expect(row.consumed_job_id).toBe(stood[0].jobId);
		const deploys = await db()
			.select({ id: jobs.id, approval_id: jobs.approval_id, plan_sha256: jobs.plan_sha256 })
			.from(jobs)
			.where(and(eq(jobs.org_id, ORG), eq(jobs.job_type, "DEPLOY")));
		expect(deploys).toEqual([{ id: stood[0].jobId, approval_id: approvalId, plan_sha256: DIGEST }]);
	});
});
