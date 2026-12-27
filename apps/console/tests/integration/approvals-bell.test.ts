// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the notifications bell's approvals read (`readApprovalBell`, feedback-system SPEC §5.5)
// against real Postgres and its row security.
//
//   · a request waiting on the viewer is in the bell exactly when the inbox lists it under Waiting on
//     you: the same read decides both;
//   · a decision SOMEONE ELSE made on the viewer's request, plan approval or access change, is in the
//     bell — newest first, saying which way it went and who decided;
//   · the viewer's own decision, a decision older than the window, a request that merely expired, and a
//     teammate's request are not;
//   · an access change is there only for a viewer who may see access changes at all.
//
// The PDP is replaced by a table (`access`), so each case states exactly what the viewer may do.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({ manageMembers: true }));
vi.mock("@/lib/authz", async (importOriginal) => {
	/** The table: every project verb is allowed; `member` answers `manageMembers`. */
	const allowed = (ref: { type: string }) => (ref.type === "member" ? access.manageMembers : true);
	return {
		...(await importOriginal<typeof import("@/lib/authz")>()),
		getPdp: () => ({
			can: async (_a: unknown, _action: string, ref: { type: string }) => ({ allowed: allowed(ref) }),
			enforce: async () => undefined,
			bulkCheck: async (_a: unknown, checks: { resource: { type: string } }[]) =>
				checks.map((c) => ({ allowed: allowed(c.resource) })),
			listAccessible: async () => [],
		}),
	};
});

import { readApprovalBell } from "@/lib/approvals/bell";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb, withScope } from "@/lib/db";
import { accessChangeRequests, applyApprovals, jobs, projectEnvironments, projects, user } from "@/lib/db/schema";
import { queryInboxPage } from "@/lib/queries/approvals-inbox";
import { describeIfDb } from "./db";

// A personal scope: the org is the person. The OTHER person decides; no FK ties a decider to a member.
const PERSON = randomUUID();
const OTHER = randomUUID();
const ORG = PERSON;
const DIGEST = "5b".repeat(32);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const ACTOR: Actor = { credential: "session", userId: PERSON, orgId: ORG, entitlements: COMMUNITY_ENTITLEMENTS };

let project = "";
let staging = "";
const ids = {
	waiting: "",
	deniedByOther: "",
	approvedByOther: "",
	decidedBySelf: "",
	oldDecision: "",
	expiredUnanswered: "",
	teammates: "",
	accessDenied: "",
};

/** The bell as ACTOR sees it. */
function bell() {
	return withScope({ ownerId: PERSON, orgId: ORG }, (tx) => readApprovalBell(tx, ACTOR, [project]));
}

describeIfDb("approvals in the notifications bell", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(user).values([
			{ id: PERSON, name: "Maya Chen", email: `maya-${PERSON}@example.test` },
			{ id: OTHER, name: "Jonas Weber", email: `jonas-${OTHER}@example.test` },
		]);
		const [p] = await db
			.insert(projects)
			.values({ user_id: PERSON, org_id: ORG, project_name: `shop-${PERSON.slice(0, 6)}`, region: "eu-west-1", iac_version: "1.9.5" })
			.returning({ id: projects.id });
		project = p.id;
		const [env] = await db
			.insert(projectEnvironments)
			.values({ project_id: project, user_id: PERSON, name: "staging", stage: "staging", status: "ACTIVE", is_default: true })
			.returning({ id: projectEnvironments.id });
		staging = env.id;
		// The environment's one plan: a waiting request stays waiting only while its plan is current.
		const [plan] = await db
			.insert(jobs)
			.values({
				user_id: PERSON,
				org_id: ORG,
				project_id: project,
				environment_id: staging,
				job_type: "PLAN",
				status: "SUCCESS",
				plan_sha256: DIGEST,
				created_at: new Date(Date.now() - 300 * MINUTE),
			})
			.returning({ id: jobs.id });

		const now = Date.now();
		const target = { org_id: ORG, project_id: project, environment_id: staging, plan_job_id: plan.id, plan_sha256: DIGEST };
		const rows = await db
			.insert(applyApprovals)
			.values([
				// Waiting on the viewer.
				{ ...target, operation: "deploy", requester_user_id: PERSON, requester_credential: "cli_session", created_at: new Date(now - 2 * MINUTE), expires_at: new Date(now + 30 * MINUTE) },
				// Denied by OTHER an hour ago, and approved (then used) by OTHER two hours ago.
				{ ...target, operation: "destroy", requester_user_id: PERSON, requester_credential: "cli_session", status: "rejected", approver_user_id: OTHER, decided_at: new Date(now - 60 * MINUTE), created_at: new Date(now - 70 * MINUTE), expires_at: new Date(now - 10 * MINUTE) },
				{ ...target, operation: "deploy", requester_user_id: PERSON, requester_credential: "cli_session", status: "consumed", approver_user_id: OTHER, decided_at: new Date(now - 120 * MINUTE), consumed_at: new Date(now - 119 * MINUTE), created_at: new Date(now - 130 * MINUTE), expires_at: new Date(now - 70 * MINUTE) },
				// The viewer's own decision on their own request. Asked through a token: one live (pending or
				// approved) request per plan, operation, person and credential (`uq_apply_approvals_live_request`).
				{ ...target, operation: "deploy", requester_user_id: PERSON, requester_credential: "service_token", status: "approved", approver_user_id: PERSON, decided_at: new Date(now - 30 * MINUTE), created_at: new Date(now - 35 * MINUTE), expires_at: new Date(now + 25 * MINUTE) },
				// A decision older than the window.
				{ ...target, operation: "deploy", requester_user_id: PERSON, requester_credential: "cli_session", status: "rejected", approver_user_id: OTHER, decided_at: new Date(now - 8 * DAY), created_at: new Date(now - 8 * DAY - 10 * MINUTE), expires_at: new Date(now - 8 * DAY + 50 * MINUTE) },
				// Nobody answered: it expired.
				{ ...target, operation: "deploy", requester_user_id: PERSON, requester_credential: "cli_session", status: "expired", created_at: new Date(now - 90 * MINUTE), expires_at: new Date(now - 30 * MINUTE) },
				// A teammate's request, decided by OTHER.
				{ ...target, operation: "deploy", requester_user_id: OTHER, requester_credential: "cli_session", status: "rejected", approver_user_id: OTHER, decided_at: new Date(now - 5 * MINUTE), created_at: new Date(now - 15 * MINUTE), expires_at: new Date(now + 45 * MINUTE) },
			])
			.returning({ id: applyApprovals.id });
		[ids.waiting, ids.deniedByOther, ids.approvedByOther, ids.decidedBySelf, ids.oldDecision, ids.expiredUnanswered, ids.teammates] =
			rows.map((r) => r.id);

		// An access change an agent asked for on the viewer's behalf, denied by OTHER 90 minutes ago.
		const [change] = await db
			.insert(accessChangeRequests)
			.values({
				org_id: ORG,
				feature: "sso_policy",
				tool: "request_sso_policy_change",
				summary: "Turn enforced single sign-on on.",
				change: { enforced: true },
				change_sha256: "e".repeat(64),
				idempotency_key: `mcp:access:bell-${PERSON.slice(0, 8)}`,
				requester_user_id: PERSON,
				requester_credential: "agent_oauth",
				status: "rejected",
				approver_user_id: OTHER,
				decided_at: new Date(now - 90 * MINUTE),
				created_at: new Date(now - 100 * MINUTE),
				expires_at: new Date(now + 6 * DAY),
			})
			.returning({ id: accessChangeRequests.id });
		ids.accessDenied = change.id;
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(accessChangeRequests).where(inArray(accessChangeRequests.org_id, [ORG]));
		await db.delete(applyApprovals).where(inArray(applyApprovals.org_id, [ORG]));
		await db.delete(jobs).where(inArray(jobs.org_id, [ORG]));
		await db.delete(projects).where(inArray(projects.id, [project]));
		await db.delete(user).where(inArray(user.id, [PERSON, OTHER]));
	});

	it("carries what waits on the viewer first, then others' decisions on their requests, newest first", async () => {
		access.manageMembers = true;
		const { entries, waitingMore } = await bell();
		expect(entries.map((e) => e.key)).toEqual([
			`waiting:${ids.waiting}`,
			`decided:${ids.deniedByOther}`,
			`decided:${ids.accessDenied}`,
			`decided:${ids.approvedByOther}`,
		]);
		expect(waitingMore).toBe(false);
		const denied = entries.find((e) => e.id === ids.deniedByOther);
		expect(denied).toMatchObject({ kind: "approval", decision: "denied", operation: "destroy", person_name: "Jonas Weber", environment_name: "staging" });
		// A used approval was approved: its effective status reads `consumed`, its decision does not change.
		expect(entries.find((e) => e.id === ids.approvedByOther)?.decision).toBe("approved");
		expect(entries.find((e) => e.id === ids.accessDenied)).toMatchObject({ kind: "access", decision: "denied", summary: "Turn enforced single sign-on on." });
		const waiting = entries.find((e) => e.id === ids.waiting);
		expect(waiting).toMatchObject({ reason: "waiting", decision: null, person_name: "Maya Chen" });
	});

	it("says a request waits on the viewer exactly when the inbox lists it under Waiting on you", async () => {
		access.manageMembers = true;
		const [{ entries }, inbox] = await Promise.all([
			bell(),
			withScope({ ownerId: PERSON, orgId: ORG }, (tx) => queryInboxPage(tx, ACTOR, [project], "mine", {}, { limit: 50 })),
		]);
		expect(entries.filter((e) => e.reason === "waiting").map((e) => e.id)).toEqual(inbox.rows.map((r) => r.id));
	});

	it("leaves out the viewer's own decision, an old one, an expired request and a teammate's request", async () => {
		const { entries } = await bell();
		const shown = new Set(entries.map((e) => e.id));
		for (const id of [ids.decidedBySelf, ids.oldDecision, ids.expiredUnanswered, ids.teammates]) {
			expect(shown.has(id)).toBe(false);
		}
	});

	it("shows an access change only to a viewer who may see access changes", async () => {
		access.manageMembers = false;
		const { entries } = await bell();
		expect(entries.some((e) => e.kind === "access")).toBe(false);
		access.manageMembers = true;
	});
});
