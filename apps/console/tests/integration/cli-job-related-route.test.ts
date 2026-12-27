// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/jobs/{id}/related — what `alethia jobs get` shows around a job: the plan → deploy
// chain, and the approval request the plan carries or the deploy consumed. The page's own readers
// (readJobRelatedAs, readJobApprovalOf), behind the CLI route's org boundary.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeIfDb } from "./db";

const visibleProjects = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({
		can: async () => ({ allowed: true }),
		enforce: async () => undefined,
		bulkCheck: async (_a: unknown, checks: unknown[]) => checks.map(() => ({ allowed: true })),
		listAccessible: async () => visibleProjects.ids,
	}),
}));
vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeCli: vi.fn(),
}));

import { GET } from "@/app/api/cli/jobs/[id]/related/route";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { applyApprovals, jobs, projectEnvironments, projects, user } from "@/lib/db/schema";

// A personal scope: the org is the person.
const PERSON = randomUUID();
const ORG = PERSON;
const STRANGER = randomUUID();
const DIGEST = "7c".repeat(32);
const MINUTE = 60_000;

let project = "";
let planId = "";
let deployId = "";
let approvalId = "";
let strangerJob = "";

const bodySchema = z.object({
	related: z.object({ chain: z.array(z.object({ id: z.string(), job_type: z.string() })), rerun_of: z.string().nullable() }),
	approval: z.object({ id: z.string(), status: z.string(), consumed_job_id: z.string().nullable() }).nullable(),
});

/** Points the stubbed guard at PERSON's session. */
function actingAsPerson(): void {
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { credential: "session", userId: PERSON, orgId: ORG },
		credential: "session",
		orgScope: [ORG],
	});
}

/** Drives the route for job `id`. */
async function related(id: string) {
	return GET(new Request(`http://console.test/api/cli/jobs/${id}/related`), { params: Promise.resolve({ id }) });
}

describeIfDb("GET /api/cli/jobs/{id}/related", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(user).values([
			{ id: PERSON, name: "Maya Chen", email: `maya-${PERSON}@example.test` },
			{ id: STRANGER, name: "Ola Berg", email: `ola-${STRANGER}@example.test` },
		]);
		const [p] = await db
			.insert(projects)
			.values({ user_id: PERSON, org_id: ORG, project_name: `shop-${PERSON.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		project = p.id;
		visibleProjects.ids = [project];
		const [env] = await db
			.insert(projectEnvironments)
			.values({ project_id: project, user_id: PERSON, name: "staging", stage: "staging", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		const now = Date.now();
		const [plan] = await db
			.insert(jobs)
			.values({
				user_id: PERSON,
				org_id: ORG,
				project_id: project,
				environment_id: env.id,
				job_type: "PLAN",
				status: "SUCCESS",
				plan_sha256: DIGEST,
				created_at: new Date(now - 30 * MINUTE),
			})
			.returning({ id: jobs.id });
		planId = plan.id;
		const [approval] = await db
			.insert(applyApprovals)
			.values({
				org_id: ORG,
				project_id: project,
				environment_id: env.id,
				plan_job_id: planId,
				plan_sha256: DIGEST,
				operation: "deploy",
				requester_user_id: PERSON,
				requester_credential: "cli_session",
				status: "approved",
				// A decided request names who decided it (apply_approvals_decision_shape).
				approver_user_id: PERSON,
				decided_at: new Date(now - 20 * MINUTE),
				created_at: new Date(now - 25 * MINUTE),
				expires_at: new Date(now + 35 * MINUTE),
			})
			.returning({ id: applyApprovals.id });
		approvalId = approval.id;
		const [deploy] = await db
			.insert(jobs)
			.values({
				user_id: PERSON,
				org_id: ORG,
				project_id: project,
				environment_id: env.id,
				job_type: "DEPLOY",
				status: "FAILED",
				plan_job_id: planId,
				approval_id: approvalId,
				created_at: new Date(now - 10 * MINUTE),
			})
			.returning({ id: jobs.id });
		deployId = deploy.id;
		const [foreign] = await db
			.insert(jobs)
			.values({ user_id: STRANGER, org_id: STRANGER, job_type: "PLAN", status: "SUCCESS", created_at: new Date(now - 5 * MINUTE) })
			.returning({ id: jobs.id });
		strangerJob = foreign.id;
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(jobs).where(eq(jobs.id, deployId));
		await db.delete(applyApprovals).where(inArray(applyApprovals.org_id, [ORG]));
		await db.delete(jobs).where(inArray(jobs.org_id, [ORG, STRANGER]));
		await db.delete(projects).where(inArray(projects.id, [project]));
		await db.delete(user).where(inArray(user.id, [PERSON, STRANGER]));
	});

	it("reads a deploy's plan → deploy chain and the approval request it consumed", async () => {
		actingAsPerson();
		const res = await related(deployId);
		expect(res.status).toBe(200);
		const body = bodySchema.parse(await res.json());
		expect(body.related.chain.map((j) => [j.id, j.job_type])).toEqual([
			[planId, "PLAN"],
			[deployId, "DEPLOY"],
		]);
		expect(body.approval?.id).toBe(approvalId);
	});

	it("reads a succeeded plan's newest approval request, and the same chain", async () => {
		actingAsPerson();
		const body = bodySchema.parse(await (await related(planId)).json());
		expect(body.approval?.id).toBe(approvalId);
		expect(body.related.chain.map((j) => j.id)).toEqual([planId, deployId]);
	});

	it("answers another org's job, and an id that is not one, as not found", async () => {
		actingAsPerson();
		expect((await related(strangerJob)).status).toBe(404);
		expect((await related("not-a-uuid")).status).toBe(404);
		expect((await related(randomUUID())).status).toBe(404);
	});
});
