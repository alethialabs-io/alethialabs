// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A JOB OF A PROJECT IS THAT PROJECT'S OPERATION (#6121, lib/jobs/operation.ts), against real
// Postgres and the edition's PDP: re-running a project's deploy, or cancelling it, takes `deploy` on
// the project — the org-level job permissions alone are not enough.
//
// One org, one project P with a finished deploy and a queued deploy, authored by an admin who never
// acts. Three operators act: OPERATOR holds the operator role (job create/edit, project deploy);
// NO_DEPLOY holds the same role and an explicit deny on deploying P; NO_VIEW holds the same role and
// an explicit deny on viewing P (so P's jobs are not visible to it — lib/jobs/visibility.ts). Each is
// written the way the app writes it — the Postgres row, then its tuple mirror — so the enterprise
// PDP reads them too.
//
// The other half of the rule — that a re-run goes through the fresh-run entry point, its environment
// guard and the project's current configuration — is tests/integration/jobs-rerun-entry.test.ts.
//
// WHAT IS MOCKED: the CLI guard's credential resolution (`authorizeCli`, to the same caller), and
// the scaler. The console actions run under `runWithActor`, as the read router binds an actor.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ user: "", org: "" }));
vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz/guard")>()),
	authorizeCli: async () => ({
		actor: { userId: h.user, orgId: h.org, credential: "session" },
		credential: "session",
		orgScope: [h.org, h.user],
	}),
}));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));

import { POST as cliCancel } from "@/app/api/cli/jobs/[id]/cancel/route";
import { POST as cliRerun } from "@/app/api/cli/jobs/[id]/rerun/route";
import {
	deployWithExceptionAction,
	endExceptionAction,
	renewExceptionAction,
	withdrawRenewalAction,
} from "@/app/server/actions/evidence-exceptions";
import { cancelJob, recordVerifyOverride, rerunJob } from "@/app/server/actions/jobs";
import { runWithActor } from "@/lib/authz/actor-context";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	environmentPendingExceptions,
	grants,
	jobs,
	member,
	organization,
	projectEnvironments,
	projects,
	resourceHierarchy,
	user,
} from "@/lib/db/schema";
import { editionState } from "@/lib/enterprise";
import { describeIfDb, purgeAuthzActivityLog, seedJob } from "./db";

const ORG = randomUUID();
const ADMIN = randomUUID(); // authors every row; never acts
const OPERATOR = randomUUID(); // may deploy P
const NO_DEPLOY = randomUUID(); // the same role, and an explicit deny on deploying P
const NO_VIEW = randomUUID(); // the same role, and an explicit deny on viewing P
const USERS = [ADMIN, OPERATOR, NO_DEPLOY, NO_VIEW];
const P = randomUUID();
/** A deploy of P in `status`, seeded for ONE case — no case depends on another's leftovers. */
function deployOfP(status: "SUCCESS" | "QUEUED"): Promise<string> {
	return seedJob(ADMIN, ORG, { project_id: P, job_type: "DEPLOY", status });
}

/** Cancels `jobId` from the CLI as `userId`; returns the HTTP status. */
async function cliCancelAs(userId: string, jobId: string): Promise<number> {
	h.user = userId;
	h.org = ORG;
	const res = await cliCancel(new Request(`https://console.test/api/cli/jobs/${jobId}/cancel`, { method: "POST" }), {
		params: Promise.resolve({ id: jobId }),
	});
	return res.status;
}

/** Re-runs `jobId` from the CLI (`alethia jobs rerun`) as `userId`; returns the HTTP status. */
async function cliRerunAs(userId: string, jobId: string): Promise<number> {
	h.user = userId;
	h.org = ORG;
	const res = await cliRerun(new Request(`https://console.test/api/cli/jobs/${jobId}/rerun`, { method: "POST" }), {
		params: Promise.resolve({ id: jobId }),
	});
	return res.status;
}

/** Runs an action as `userId` in the org. */
function actAs<T>(userId: string, run: () => Promise<T>): Promise<T> {
	return runWithActor({ userId, orgId: ORG, credential: "session" }, run);
}

/** The job's current status. */
async function statusOf(jobId: string): Promise<string | undefined> {
	const [row] = await getServiceDb().select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
	return row?.status;
}

/** How many jobs P has. */
async function jobsOnP(): Promise<number> {
	return (await getServiceDb().select({ id: jobs.id }).from(jobs).where(eq(jobs.project_id, P))).length;
}

describeIfDb("acting on a project's job takes the project's permission for its operation", () => {
	beforeAll(async () => {
		const state = editionState();
		const expected = process.env.ALETHIA_EDITION === "enterprise" ? "enterprise" : "community";
		if (state.kind !== expected) {
			throw new Error(`the ${expected} edition did not load (${JSON.stringify(state)}); this suite would measure another engine`);
		}

		const db = getServiceDb();
		await seedAuthz();
		await db.insert(user).values(USERS.map((id) => ({ id, email: `it-6121-op-${id}@example.test` })));
		await db.insert(organization).values({ id: ORG, name: `it-6121-op-${ORG.slice(0, 8)}`, slug: `it-6121-op-${ORG.slice(0, 8)}` });
		await db.insert(member).values([
			{ organizationId: ORG, userId: ADMIN, role: "admin" },
			{ organizationId: ORG, userId: OPERATOR, role: "operator" },
			{ organizationId: ORG, userId: NO_DEPLOY, role: "operator" },
			{ organizationId: ORG, userId: NO_VIEW, role: "operator" },
		]);
		await ensureMemberGrant(ORG, ADMIN, "admin");
		await ensureMemberGrant(ORG, OPERATOR, "operator");
		await ensureMemberGrant(ORG, NO_DEPLOY, "operator");
		await ensureMemberGrant(ORG, NO_VIEW, "operator");
		await db.insert(projects).values({
			id: P,
			user_id: ADMIN,
			org_id: ORG,
			project_name: `it-6121-op-${P.slice(0, 8)}`,
			region: "eu-west-1",
			iac_version: "1.0.0",
		});
		await db.insert(resourceHierarchy).values({ child_type: "project", child_id: P, parent_type: "org", parent_id: ORG });
		await getTupleSync().syncHierarchyEdge({ childType: "project", childId: P, parentType: "org", parentId: ORG });
		for (const [principal, permissionKey] of [
			[NO_DEPLOY, "project:deploy"],
			[NO_VIEW, "project:view"],
		] as const) {
			await db.insert(grants).values({
				org_id: ORG,
				principal_type: "user",
				principal_id: principal,
				effect: "deny",
				permission_key: permissionKey,
				resource_type: "project",
				resource_id: P,
			});
			await getTupleSync().syncScopedGrant({
				orgId: ORG,
				principalType: "user",
				principalId: principal,
				effect: "deny",
				resourceType: "project",
				resourceId: P,
				roleId: null,
				permissionKey,
			});
		}
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(environmentPendingExceptions).where(eq(environmentPendingExceptions.org_id, ORG));
		await db.delete(jobs).where(eq(jobs.org_id, ORG));
		await db.delete(resourceHierarchy).where(eq(resourceHierarchy.parent_id, ORG));
		await db.delete(projects).where(eq(projects.org_id, ORG));
		await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG]));
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(member).where(eq(member.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(inArray(user.id, USERS));
	});

	it("a member with the org's job permissions but without deploy on P cannot re-run P's deploy", async () => {
		const finished = await deployOfP("SUCCESS");
		const before = await jobsOnP();
		expect(await actAs(NO_DEPLOY, () => rerunJob({ jobId: finished }))).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(await jobsOnP()).toBe(before);
	});

	it("…nor from the CLI's re-run, which is the same rerunJob", async () => {
		const finished = await deployOfP("SUCCESS");
		const before = await jobsOnP();
		expect(await cliRerunAs(NO_DEPLOY, finished)).toBe(403);
		expect(await jobsOnP()).toBe(before);
	});

	it("a member who may deploy P is told from the CLI to plan again, and nothing is queued", async () => {
		const finished = await deployOfP("SUCCESS");
		const before = await jobsOnP();
		expect(await cliRerunAs(OPERATOR, finished)).toBe(409);
		expect(await jobsOnP()).toBe(before);
	});

	it("a job of a project the member may not view is not found from the CLI's re-run", async () => {
		const finished = await deployOfP("SUCCESS");
		expect(await cliRerunAs(NO_VIEW, finished)).toBe(404);
		expect(await cliRerunAs(OPERATOR, "not-a-uuid")).toBe(404);
	});

	it("…nor cancel it, in the console", async () => {
		const queued = await deployOfP("QUEUED");
		expect(await actAs(NO_DEPLOY, () => cancelJob({ jobId: queued }))).toMatchObject({
			ok: false,
			error: { kind: "forbidden" },
		});
		expect(await statusOf(queued)).toBe("QUEUED");
	});

	it("…nor from the CLI", async () => {
		const queued = await deployOfP("QUEUED");
		expect(await cliCancelAs(NO_DEPLOY, queued)).toBe(403);
		expect(await statusOf(queued)).toBe("QUEUED");
	});

	it("a member who may deploy P cancels it in the console, with completed_at stamped", async () => {
		const queued = await deployOfP("QUEUED");
		expect(await actAs(OPERATOR, () => cancelJob({ jobId: queued }))).toEqual({ ok: true, data: null });
		const [row] = await getServiceDb()
			.select({ status: jobs.status, completed_at: jobs.completed_at })
			.from(jobs)
			.where(eq(jobs.id, queued));
		expect(row?.status).toBe("CANCELLED");
		expect(row?.completed_at).toBeInstanceOf(Date);
	});

	it("…and from the CLI, through the same cancel", async () => {
		const queued = await deployOfP("QUEUED");
		expect(await cliCancelAs(OPERATOR, queued)).toBe(200);
		const [row] = await getServiceDb()
			.select({ status: jobs.status, completed_at: jobs.completed_at })
			.from(jobs)
			.where(eq(jobs.id, queued));
		expect(row?.status).toBe("CANCELLED");
		expect(row?.completed_at).toBeInstanceOf(Date);
	});

	it("a verification override is refused, as not found, on a job of a project the member may not view", async () => {
		// NO_VIEW holds the org's job edit, so the org-level check passes: only job visibility (which
		// follows project visibility) keeps P's job out of reach.
		const queued = await deployOfP("QUEUED");
		await expect(actAs(NO_VIEW, () => recordVerifyOverride(queued, ["c-1"], "waived"))).rejects.toMatchObject({
			kind: "not-found",
		});
		const overrideOf = async () =>
			(await getServiceDb().select({ v: jobs.verify_override }).from(jobs).where(eq(jobs.id, queued)))[0]?.v;
		expect(await overrideOf()).toBeNull();
		// Positive control: the same role without the deny writes it.
		await actAs(OPERATOR, () => recordVerifyOverride(queued, ["c-1"], "waived"));
		expect(await overrideOf()).toMatchObject({ controls: ["c-1"], by: OPERATOR });
	});

	it("ending a verification exception takes deploy on its project; it is recorded, and ends once", async () => {
		const expiry = new Date(Date.now() + 7 * 86_400_000).toISOString();
		const applied = await seedJob(ADMIN, ORG, {
			project_id: P,
			job_type: "DEPLOY",
			status: "SUCCESS",
			verify_override: { controls: ["KEYLESS-001"], reason: "migrating", by: ADMIN, expiry },
		});
		const overrideOf = async () =>
			(await getServiceDb().select({ v: jobs.verify_override }).from(jobs).where(eq(jobs.id, applied)))[0]?.v;

		// Not visible: not found, and nothing written.
		expect(await actAs(NO_VIEW, () => endExceptionAction({ jobId: applied }))).toMatchObject({
			ok: false,
			error: { kind: "not-found" },
		});
		// Visible, but no deploy on P: refused, and nothing written.
		expect(await actAs(NO_DEPLOY, () => endExceptionAction({ jobId: applied }))).toMatchObject({ ok: false });
		expect((await overrideOf())?.ended_at).toBeUndefined();

		// May deploy P: ended, keeping the record of what was allowed and adding who ended it and why.
		expect(await actAs(OPERATOR, () => endExceptionAction({ jobId: applied, note: "  fixed in the design  " }))).toMatchObject({
			ok: true,
		});
		expect(await overrideOf()).toMatchObject({
			controls: ["KEYLESS-001"],
			reason: "migrating",
			by: ADMIN,
			expiry,
			ended_by: OPERATOR,
			ended_note: "fixed in the design",
		});
		expect(Date.parse((await overrideOf())?.ended_at ?? "")).toBeGreaterThan(Date.now() - 60_000);

		// A second end is a conflict, not a second record.
		expect(await actAs(OPERATOR, () => endExceptionAction({ jobId: applied }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
	});

	it("an exception covers only checks the plan failed, for no longer than the organization allows", async () => {
		const plan = await seedJob(ADMIN, ORG, {
			project_id: P,
			job_type: "PLAN",
			status: "SUCCESS",
			execution_metadata: {
				verify_result: {
					verdict: "fail",
					catalog_version: "1",
					provider: "aws",
					summary: { pass: 1, fail: 1, warn: 0, not_evaluable: 0 },
					controls: [
						{ id: "KEYLESS-001", title: "Keyless", severity: "high", status: "fail", provider: "aws" },
						{ id: "ENCRYPT-001", title: "Encryption", severity: "high", status: "pass", provider: "aws" },
					],
				},
			},
		});
		const jobsBefore = await jobsOnP();
		// A check the plan passed is not the attempt's to waive.
		expect(
			await actAs(OPERATOR, () => deployWithExceptionAction({ jobId: plan, controls: ["ENCRYPT-001"], reason: "r", hours: 24 })),
		).toMatchObject({ ok: false, error: { kind: "conflict" } });
		// Past the 7-day default maximum.
		expect(
			await actAs(OPERATOR, () => deployWithExceptionAction({ jobId: plan, controls: ["KEYLESS-001"], reason: "r", hours: 169 })),
		).toMatchObject({ ok: false, error: { kind: "conflict" } });
		// No reason.
		expect(
			await actAs(OPERATOR, () => deployWithExceptionAction({ jobId: plan, controls: ["KEYLESS-001"], reason: "   ", hours: 24 })),
		).toMatchObject({ ok: false });
		// Not visible: not found.
		expect(
			await actAs(NO_VIEW, () => deployWithExceptionAction({ jobId: plan, controls: ["KEYLESS-001"], reason: "r", hours: 24 })),
		).toMatchObject({ ok: false });
		// Nothing was queued by any of them.
		expect(await jobsOnP()).toBe(jobsBefore);
	});

	it("renewing takes deploy on the project, counts from the current end, and waits for the next deploy", async () => {
		const [env] = await getServiceDb()
			.insert(projectEnvironments)
			.values({ project_id: P, user_id: ADMIN, org_id: ORG, name: `it-renew-${randomUUID().slice(0, 8)}`, is_default: true })
			.returning({ id: projectEnvironments.id });
		if (!env) throw new Error("environment not seeded");
		const currentEnd = new Date(Date.now() + 2 * 86_400_000);
		const applied = await seedJob(ADMIN, ORG, {
			project_id: P,
			environment_id: env.id,
			job_type: "DEPLOY",
			status: "SUCCESS",
			verify_override: { controls: ["KEYLESS-001"], reason: "migrating", by: ADMIN, expiry: currentEnd.toISOString() },
		});
		const open = () =>
			getServiceDb()
				.select()
				.from(environmentPendingExceptions)
				.where(
					and(
						eq(environmentPendingExceptions.environment_id, env.id),
						isNull(environmentPendingExceptions.consumed_at),
						isNull(environmentPendingExceptions.cancelled_at),
					),
				);

		// Not visible: not found. Visible without deploy on P: refused. Nothing waits after either.
		expect(await actAs(NO_VIEW, () => renewExceptionAction({ jobId: applied, reason: "r", hours: 24 }))).toMatchObject({
			ok: false,
			error: { kind: "not-found" },
		});
		expect(await actAs(NO_DEPLOY, () => renewExceptionAction({ jobId: applied, reason: "r", hours: 24 }))).toMatchObject({
			ok: false,
		});
		// Counted from the current end (48 h away): +168 h reaches 216 h from now, past the 7-day limit.
		expect(await actAs(OPERATOR, () => renewExceptionAction({ jobId: applied, reason: "r", hours: 168 }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
		expect(await open()).toHaveLength(0);

		// Renewed: the same checks, the new reason, the end 24 h after the current one.
		expect(await actAs(OPERATOR, () => renewExceptionAction({ jobId: applied, reason: "vendor late", hours: 24 }))).toMatchObject({
			ok: true,
		});
		const [first] = await open();
		expect(first).toMatchObject({ controls: ["KEYLESS-001"], reason: "vendor late", created_by: OPERATOR, renews_job_id: applied });
		expect(first?.expiry.getTime()).toBe(currentEnd.getTime() + 24 * 3_600_000);

		// Renewing again replaces it: one waits, and the first is kept as cancelled.
		expect(await actAs(OPERATOR, () => renewExceptionAction({ jobId: applied, reason: "vendor later", hours: 72 }))).toMatchObject({
			ok: true,
		});
		const waiting = await open();
		expect(waiting.map((r) => r.reason)).toEqual(["vendor later"]);

		// Withdrawn once; a second withdraw is a conflict.
		const id = waiting[0]?.id ?? "";
		expect(await actAs(OPERATOR, () => withdrawRenewalAction({ renewalId: id }))).toMatchObject({ ok: true });
		expect(await actAs(OPERATOR, () => withdrawRenewalAction({ renewalId: id }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
		expect(await open()).toHaveLength(0);

		// Ending the exception withdraws a renewal of it that was waiting.
		expect(await actAs(OPERATOR, () => renewExceptionAction({ jobId: applied, reason: "again", hours: 24 }))).toMatchObject({
			ok: true,
		});
		expect(await actAs(OPERATOR, () => endExceptionAction({ jobId: applied }))).toMatchObject({ ok: true });
		expect(await open()).toHaveLength(0);
		// And an ended exception cannot be renewed.
		expect(await actAs(OPERATOR, () => renewExceptionAction({ jobId: applied, reason: "r", hours: 24 }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
	});

	it("an exception that already expired cannot be ended", async () => {
		const lapsed = await seedJob(ADMIN, ORG, {
			project_id: P,
			job_type: "DEPLOY",
			status: "SUCCESS",
			verify_override: { controls: ["KEYLESS-001"], reason: "r", by: ADMIN, expiry: new Date(Date.now() - 60_000).toISOString() },
		});
		expect(await actAs(OPERATOR, () => endExceptionAction({ jobId: lapsed }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
	});

	it("a finished job is not rewritten by a cancel, from either surface", async () => {
		const finished = await deployOfP("SUCCESS");
		expect(await actAs(OPERATOR, () => cancelJob({ jobId: finished }))).toMatchObject({
			ok: false,
			error: { kind: "conflict" },
		});
		expect(await cliCancelAs(OPERATOR, finished)).toBe(400);
		expect(await statusOf(finished)).toBe("SUCCESS");
	});
});
