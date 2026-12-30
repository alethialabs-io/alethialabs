// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the approvals inbox read (`queryInboxPage`, approvals final design 2026-12-26 §9) against
// real Postgres and its row security.
//
//   · the waiting tabs page soonest-expiry first under an ascending cursor, with no row skipped or
//     repeated, and the tab split is the server's: a project the viewer cannot deploy is On others,
//     with who can decide; a rule-blocked request stays Waiting on you, with its block;
//   · Decided is newest first, and a used approval carries its job's outcome (status, times, the first
//     line of its error, the receipt);
//   · a row carries the plan job's counts and verdict, read in SQL;
//   · access changes are rows of the same list for a viewer who may see them, and absent — rows and
//     facet — for one who may not;
//   · the facets count the unfiltered universe whatever the filter.
//
// The PDP is replaced by a table (`DENIED`), so each case states exactly what the viewer may do.

import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ deniedProjects: new Set<string>(), manageMembers: true }));
vi.mock("@/lib/authz", async (importOriginal) => {
	/** The table: a project in `deniedProjects` refuses every verb; `member` answers `manageMembers`. */
	const allowed = (action: string, ref: { type: string; id?: string }) =>
		ref.type === "member" ? access.manageMembers : !(ref.id && access.deniedProjects.has(ref.id));
	return {
		...(await importOriginal<typeof import("@/lib/authz")>()),
		getPdp: () => ({
			can: async (_a: unknown, action: string, ref: { type: string; id?: string }) => ({ allowed: allowed(action, ref) }),
			enforce: async () => undefined,
			bulkCheck: async (_a: unknown, checks: { action: string; resource: { type: string; id?: string } }[]) =>
				checks.map((c) => ({ allowed: allowed(c.action, c.resource) })),
			listAccessible: async () => [],
		}),
	};
});

import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb, withScope } from "@/lib/db";
import { accessChangeRequests, applyApprovals, jobs, orgAgentPolicy, projectEnvironments, projects, user } from "@/lib/db/schema";
import { type InboxFilter, type InboxRow, type InboxView, queryInboxPage } from "@/lib/queries/approvals-inbox";
import { decodeKeysetAscCursor, decodeKeysetCursor } from "@/lib/queries/keyset";
import type { ExecutionMetadata } from "@/types/jsonb.types";
import { describeIfDb } from "./db";

// A personal scope: the org is the person, so "who can decide" asks the one person there is.
const PERSON = randomUUID();
const ORG = PERSON;
const DIGEST = "7a".repeat(32);
const MINUTE = 60_000;
const CLIENT_ID = `https://inbox-${PERSON.slice(0, 8)}.example.test/client.json`;

const ACTOR: Actor = { credential: "session", userId: PERSON, orgId: ORG, entitlements: COMMUNITY_ENTITLEMENTS };

let projectA: string;
let projectB: string;
let stagingA: string;
let productionA: string;
let stagingB: string;
const ids = {
	soonA: "",
	laterA: "",
	onB: "",
	blockedProd: "",
	rejected: "",
	consumed: "",
	accessChange: "",
	consumedJob: "",
};

/** One page of `view` as ACTOR. */
function inbox(view: InboxView, filter: InboxFilter = {}, cursor?: string | null, limit = 50) {
	const position = cursor ? ((view === "decided" ? decodeKeysetCursor(cursor) : decodeKeysetAscCursor(cursor)) ?? undefined) : undefined;
	return withScope({ ownerId: PERSON, orgId: ORG }, (tx) =>
		queryInboxPage(tx, ACTOR, [projectA, projectB], view, filter, { cursor: position, limit }),
	);
}

/** The ids of a page's rows, in order. */
const idsOf = (rows: InboxRow[]) => rows.map((r) => r.id);

/**
 * Inserts a PLAN job carrying `meta`, `ageMinutes` old, and returns its id. A waiting request stays
 * waiting only while its plan is current (lib/approvals/binding.ts): no run on the environment since,
 * and no newer succeeded plan — so each environment's live requests share its ONE newest plan.
 */
async function planJob(project: string, environment: string, meta: ExecutionMetadata = {}, ageMinutes = 300): Promise<string> {
	const [job] = await getServiceDb()
		.insert(jobs)
		.values({
			user_id: PERSON,
			org_id: ORG,
			project_id: project,
			environment_id: environment,
			job_type: "PLAN",
			status: "SUCCESS",
			plan_sha256: DIGEST,
			execution_metadata: meta,
			created_at: new Date(Date.now() - ageMinutes * MINUTE),
		})
		.returning({ id: jobs.id });
	return job.id;
}

describeIfDb("approvals inbox", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(user).values({ id: PERSON, name: "Maya Chen", email: `maya-${PERSON}@example.test` });
		const [a] = await db
			.insert(projects)
			.values({ user_id: PERSON, org_id: ORG, project_name: `checkout-${PERSON.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		const [b] = await db
			.insert(projects)
			.values({ user_id: PERSON, org_id: ORG, project_name: `billing-${PERSON.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		projectA = a.id;
		projectB = b.id;
		const envs = await db
			.insert(projectEnvironments)
			.values([
				{ project_id: projectA, user_id: PERSON, name: "staging", stage: "staging", status: "ACTIVE", is_default: true },
				{ project_id: projectA, user_id: PERSON, name: "production", stage: "production", status: "ACTIVE" },
				{ project_id: projectB, user_id: PERSON, name: "staging", stage: "staging", status: "ACTIVE", is_default: true },
			])
			.returning({ id: projectEnvironments.id, project_id: projectEnvironments.project_id, name: projectEnvironments.name });
		stagingA = envs.find((e) => e.project_id === projectA && e.name === "staging")?.id ?? "";
		productionA = envs.find((e) => e.project_id === projectA && e.name === "production")?.id ?? "";
		stagingB = envs.find((e) => e.project_id === projectB)?.id ?? "";

		// Agents are kept off production, so the production agent request is rule-blocked.
		await db.insert(orgAgentPolicy).values({ org_id: ORG, agents_may_not_apply_to_production: true });

		// The plan the decided requests were bound to, before the run that used one of them (−201 min).
		const planOld = await planJob(projectA, stagingA, {}, 400);
		// The current plan of staging A, made after that run: both waiting requests there are bound to it.
		const counted = await planJob(projectA, stagingA, {
			plan_result: {
				resource_changes: [
					{ address: "a.one", change: { actions: ["create"] } },
					{ address: "a.two", change: { actions: ["update"] } },
					{ address: "a.three", change: { actions: ["delete", "create"] } },
					{ address: "a.four", change: { actions: ["delete"] } },
					{ address: "a.five", change: { actions: ["no-op"] } },
				],
			},
			verify_result: { verdict: "warn", catalog_version: "test", provider: "aws", summary: { pass: 10, fail: 0, warn: 2, not_evaluable: 0 }, controls: [] },
		}, 60);
		const planProd = await planJob(projectA, productionA);
		const planB = await planJob(projectB, stagingB);
		const now = Date.now();
		const base = { org_id: ORG, plan_sha256: DIGEST, requester_user_id: PERSON } as const;
		const rows = await db
			.insert(applyApprovals)
			.values([
				// Waiting, created in the reverse of their expiry order, so the order under test is expiry's.
				{ ...base, project_id: projectA, environment_id: stagingA, plan_job_id: counted, operation: "deploy", requester_credential: "cli_session", created_at: new Date(now - 1 * MINUTE), expires_at: new Date(now + 9 * MINUTE) },
				{ ...base, project_id: projectA, environment_id: stagingA, plan_job_id: counted, operation: "deploy", requester_credential: "service_token", created_at: new Date(now - 30 * MINUTE), expires_at: new Date(now + 50 * MINUTE) },
				{ ...base, project_id: projectB, environment_id: stagingB, plan_job_id: planB, operation: "deploy", requester_credential: "cli_session", created_at: new Date(now - 5 * MINUTE), expires_at: new Date(now + 20 * MINUTE) },
				{ ...base, project_id: projectA, environment_id: productionA, plan_job_id: planProd, operation: "deploy", requester_credential: "agent_oauth", requester_credential_ref: CLIENT_ID, created_at: new Date(now - 2 * MINUTE), expires_at: new Date(now + 40 * MINUTE) },
				// Decided.
				{ ...base, project_id: projectA, environment_id: stagingA, plan_job_id: planOld, operation: "destroy", requester_credential: "cli_session", status: "rejected", approver_user_id: PERSON, decided_at: new Date(now - 100 * MINUTE), decision_reason: "not now", created_at: new Date(now - 110 * MINUTE), expires_at: new Date(now - 50 * MINUTE) },
			])
			.returning({ id: applyApprovals.id });
		[ids.soonA, ids.laterA, ids.onB, ids.blockedProd, ids.rejected] = rows.map((r) => r.id);

		// A used approval and the job it started, which failed with a multi-line error and sealed a receipt.
		const [run] = await db
			.insert(jobs)
			.values({
				user_id: PERSON,
				org_id: ORG,
				project_id: projectA,
				environment_id: stagingA,
				job_type: "DEPLOY",
				status: "FAILED",
				started_at: new Date(now - 200 * MINUTE),
				completed_at: new Date(now - 195 * MINUTE),
				error_message: "tofu apply failed\nsecond line of detail",
				created_at: new Date(now - 201 * MINUTE),
			})
			.returning({ id: jobs.id });
		ids.consumedJob = run.id;
		// Only the receipt's presence is read, so its body is left empty.
		await db.execute(sql`update jobs set execution_metadata = '{"verify_receipt": {}}'::jsonb where id = ${run.id}`);
		const [consumed] = await db
			.insert(applyApprovals)
			.values({
				...base,
				project_id: projectA,
				environment_id: stagingA,
				plan_job_id: planOld,
				operation: "deploy",
				requester_credential: "cli_session",
				status: "consumed",
				approver_user_id: PERSON,
				decided_at: new Date(now - 205 * MINUTE),
				consumed_at: new Date(now - 201 * MINUTE),
				consumed_job_id: run.id,
				created_at: new Date(now - 210 * MINUTE),
				expires_at: new Date(now - 150 * MINUTE),
			})
			.returning({ id: applyApprovals.id });
		ids.consumed = consumed.id;

		// A waiting access change, expiring between the two project A requests.
		const [change] = await db
			.insert(accessChangeRequests)
			.values({
				org_id: ORG,
				feature: "sso_policy",
				tool: "request_sso_policy_change",
				summary: "Turn enforced single sign-on on.",
				change: { enforced: true },
				change_sha256: "c".repeat(64),
				idempotency_key: `mcp:access:inbox-${PERSON.slice(0, 8)}`,
				requester_user_id: PERSON,
				requester_credential: "cli_session",
				created_at: new Date(now - 3 * MINUTE),
				expires_at: new Date(now + 30 * MINUTE),
			})
			.returning({ id: accessChangeRequests.id });
		ids.accessChange = change.id;
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(accessChangeRequests).where(inArray(accessChangeRequests.org_id, [ORG]));
		await db.delete(applyApprovals).where(inArray(applyApprovals.org_id, [ORG]));
		await db.delete(jobs).where(inArray(jobs.org_id, [ORG]));
		await db.delete(orgAgentPolicy).where(inArray(orgAgentPolicy.org_id, [ORG]));
		await db.delete(projects).where(inArray(projects.id, [projectA, projectB]));
		await db.delete(user).where(inArray(user.id, [PERSON]));
	});

	it("puts what the viewer can decide in Waiting on you, soonest expiry first, access changes merged in", async () => {
		access.deniedProjects = new Set([projectB]);
		access.manageMembers = true;
		const page = await inbox("mine");
		expect(idsOf(page.rows)).toEqual([ids.soonA, ids.accessChange, ids.blockedProd, ids.laterA]);
		const blocked = page.rows.find((r) => r.id === ids.blockedProd);
		expect(blocked?.block).toBe("agents_not_on_production");
		expect(page.rows.find((r) => r.id === ids.accessChange)?.kind).toBe("access");
	});

	it("pages the waiting tab by an ascending cursor without skipping or repeating a row", async () => {
		access.deniedProjects = new Set([projectB]);
		const seen: string[] = [];
		let cursor: string | null = null;
		for (let i = 0; i < 6; i++) {
			const page = await inbox("mine", {}, cursor, 1);
			seen.push(...idsOf(page.rows));
			cursor = page.nextCursor;
			if (!cursor) break;
		}
		expect(seen).toEqual([ids.soonA, ids.accessChange, ids.blockedProd, ids.laterA]);
		// The cursor carries its order: an ascending cursor is not a Decided cursor.
		const first = await inbox("mine", {}, null, 1);
		expect(first.nextCursor && decodeKeysetCursor(first.nextCursor)).toBeNull();
	});

	it("puts what the viewer cannot decide On others, saying who can", async () => {
		access.deniedProjects = new Set([projectB]);
		const page = await inbox("others");
		expect(idsOf(page.rows)).toEqual([ids.onB]);
		expect(page.rows[0]?.tab).toBe("others");
		// The PDP refuses project B to everyone here, so nobody is named.
		expect(page.rows[0]?.deciders).toEqual({ names: [], more: 0, partial: false, viewerAt: null, refused: null });
	});

	it("has nothing On others when the viewer can decide everything", async () => {
		access.deniedProjects = new Set();
		access.manageMembers = true;
		expect((await inbox("others")).rows).toEqual([]);
	});

	it("lists Decided newest first, with the used job's outcome", async () => {
		const page = await inbox("decided");
		expect(idsOf(page.rows)).toEqual([ids.rejected, ids.consumed]);
		const used = page.rows.find((r) => r.id === ids.consumed);
		expect(used?.kind === "approval" ? used.outcome : null).toMatchObject({
			job_id: ids.consumedJob,
			job_status: "FAILED",
			job_error: "tofu apply failed",
			has_receipt: true,
		});
	});

	it("carries the plan job's counts and verdict on the row", async () => {
		access.deniedProjects = new Set();
		const page = await inbox("mine");
		const row = page.rows.find((r) => r.id === ids.soonA);
		expect(row?.kind === "approval" ? row.plan_counts : null).toEqual({ create: 1, update: 1, replace: 1, delete: 1 });
		expect(row?.kind === "approval" ? [row.verify_verdict, row.verify_warnings] : null).toEqual(["warn", 2]);
	});

	it("hides access changes, rows and facet, from a viewer who may not see them", async () => {
		access.deniedProjects = new Set();
		access.manageMembers = false;
		const page = await inbox("mine");
		expect(page.rows.some((r) => r.kind === "access")).toBe(false);
		expect(page.facets?.operation.some((o) => o.value === "access")).toBe(false);
		access.manageMembers = true;
		const shown = await inbox("mine");
		expect(shown.facets?.operation.find((o) => o.value === "access")?.count).toBe(1);
	});

	it("counts facets over the unfiltered universe and filters in the query", async () => {
		access.deniedProjects = new Set();
		access.manageMembers = true;
		const all = await inbox("mine");
		const filtered = await inbox("mine", { operation: ["access"] });
		expect(idsOf(filtered.rows)).toEqual([ids.accessChange]);
		expect(filtered.facets?.operation).toEqual(all.facets?.operation);
		const deploys = await inbox("mine", { operation: ["deploy"], environment: [stagingA] });
		expect(idsOf(deploys.rows)).toEqual([ids.soonA, ids.laterA]);
		expect(deploys.facets).toEqual(all.facets);
		const agents = await inbox("mine", { credential: ["agent_oauth"] });
		expect(agents.facets).toEqual(all.facets);
		expect(all.universeEmpty).toBe(false);
	});
});
