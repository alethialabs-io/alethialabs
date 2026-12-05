// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the project-delete approval's shape (#8877, migration 0208), against real Postgres.
//
// WHY THIS IS AN INTEGRATION TEST. Every rule here is the DATABASE's, and a mocked db cannot fail a
// CHECK, run a trigger or carry out an ON DELETE:
//   - `apply_approvals_target_shape`: only a `delete_project` may leave `environment_id` and
//     `plan_job_id` null; a deploy, a destroy or a release without them is refused, and a project
//     delete that names either is refused too;
//   - `apply_approvals_delete_project_named`: a project delete carries the project's name;
//   - `apply_approvals_bind_target` (programmables.sql): a project delete still binds its project to
//     its org, and an INSERT must name a project;
//   - the project link is SET NULL: deleting the project keeps the delete's approval, with its name
//     and requester, while an environment-bound approval goes with its environment, as before.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { applyApprovals, jobs, projectEnvironments, projects } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const PERSON = randomUUID();
const DIGEST = "c3".repeat(32);

let projectId: string;
let envId: string;
let planId: string;
const approvalIds: string[] = [];

/** The fields every approval row carries, for `operation` on the seeded project. */
function row(operation: "deploy" | "destroy" | "release" | "delete_project") {
	return {
		org_id: ORG,
		project_id: projectId,
		operation,
		plan_sha256: DIGEST,
		requester_user_id: PERSON,
		requester_credential: "agent_oauth" as const,
		expires_at: new Date(Date.now() + 60 * 60_000),
	};
}

/** The Postgres error code a rejected statement carries (drizzle wraps it in `cause`). */
async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
	const err: unknown = await p.then(
		() => null,
		(e: unknown) => e,
	);
	if (err === null) return undefined;
	const cause = typeof err === "object" && err !== null && "cause" in err ? err.cause : err;
	return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" ? cause.code : "unknown";
}

describeIfDb("project-delete approvals (#8877)", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		const [p] = await db
			.insert(projects)
			.values({ user_id: PERSON, org_id: ORG, project_name: `shop-${PERSON.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectId = p.id;
		const [e] = await db
			.insert(projectEnvironments)
			.values({ project_id: projectId, user_id: PERSON, name: "staging", stage: "staging", status: "DESTROYED", is_default: true })
			.returning({ id: projectEnvironments.id });
		envId = e.id;
		const [j] = await db
			.insert(jobs)
			.values({
				user_id: PERSON,
				org_id: ORG,
				project_id: projectId,
				environment_id: envId,
				job_type: "PLAN",
				status: "SUCCESS",
				plan_sha256: DIGEST,
			})
			.returning({ id: jobs.id });
		planId = j.id;
	});

	afterAll(async () => {
		const db = getServiceDb();
		if (approvalIds.length > 0) await db.delete(applyApprovals).where(inArray(applyApprovals.id, approvalIds));
		await db.delete(jobs).where(eq(jobs.org_id, ORG));
		await db.delete(projects).where(eq(projects.org_id, ORG));
	});

	it("still refuses a deploy, a destroy or a release approval that names no environment or no plan", async () => {
		const db = getServiceDb();
		for (const operation of ["deploy", "destroy", "release"] as const) {
			expect(await pgCode(db.insert(applyApprovals).values({ ...row(operation), environment_id: null, plan_job_id: planId }))).toBe("23514");
			expect(await pgCode(db.insert(applyApprovals).values({ ...row(operation), environment_id: envId, plan_job_id: null }))).toBe("23514");
		}
	});

	it("refuses a project delete that names an environment or a plan, or carries no project name", async () => {
		const db = getServiceDb();
		const del = { ...row("delete_project"), project_name: "shop" };
		expect(await pgCode(db.insert(applyApprovals).values({ ...del, environment_id: envId, plan_job_id: planId }))).toBe("23514");
		expect(await pgCode(db.insert(applyApprovals).values({ ...del, environment_id: envId }))).toBe("23514");
		expect(await pgCode(db.insert(applyApprovals).values({ ...row("delete_project") }))).toBe("23514");
	});

	it("binds a project delete to its project's org, and refuses one that names no project", async () => {
		const db = getServiceDb();
		const del = { ...row("delete_project"), project_name: "shop" };
		expect(await pgCode(db.insert(applyApprovals).values({ ...del, org_id: OTHER_ORG }))).toBe("23514");
		expect(await pgCode(db.insert(applyApprovals).values({ ...del, project_id: null }))).toBe("23514");
	});

	it("keeps the project delete's approval after the project is deleted, and drops the environment-bound one with it", async () => {
		const db = getServiceDb();
		const [del] = await db
			.insert(applyApprovals)
			.values({ ...row("delete_project"), project_name: "shop", status: "consumed", approver_user_id: PERSON, decided_at: new Date(), consumed_at: new Date() })
			.returning({ id: applyApprovals.id });
		const [deploy] = await db
			.insert(applyApprovals)
			.values({ ...row("deploy"), environment_id: envId, plan_job_id: planId })
			.returning({ id: applyApprovals.id });
		approvalIds.push(del.id, deploy.id);

		await db.delete(projects).where(eq(projects.id, projectId));

		const left = await db
			.select({ id: applyApprovals.id, project_id: applyApprovals.project_id, project_name: applyApprovals.project_name, requester: applyApprovals.requester_user_id, approver: applyApprovals.approver_user_id })
			.from(applyApprovals)
			.where(inArray(applyApprovals.id, [del.id, deploy.id]));
		expect(left).toEqual([{ id: del.id, project_id: null, project_name: "shop", requester: PERSON, approver: PERSON }]);
	});
});
