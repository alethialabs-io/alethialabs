// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the demo seed's approvals (lib/seed/approvals.ts) read back through the inbox's own
// read (`queryInboxPage`), as the demo owner who signs in to a sandbox env would see them.
//
// What this holds the seed to. Nothing else runs the seed, so without this test a seed whose requests
// had quietly gone `superseded` would show the same empty inbox the seed was written to fix:
//
//   · every waiting request is bound to its environment's CURRENT plan, so it is waiting and not
//     superseded. The seeded deploys run after the seeded plans; the waiting rows must not be bound to
//     those plans;
//   · Waiting on you holds the destroy, the >25-resource plan and the production second-person review,
//     each with the review kind that sends it to the full review, plus the access change;
//   · On others holds the owner's own request, which the second-approver rule hands to someone else;
//   · Decided holds the used, denied and expired requests, and the used one carries its run's outcome;
//   · the requesters are an agent, the CLI and a service token.
//
// The two rules that come from the enterprise edition (the second-person review, and "on others" for
// your own request) are asserted under the edition this pass runs. Under community both requests read
// as ordinary waiting rows, which is the product's behaviour there too.
//
// The PDP is replaced, as in approvals-inbox.test.ts, by one that allows everything: the demo owner
// owns the org. The seed's OpenFGA tuples (`seedAuthz`) are not written here.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, ne } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("@/lib/authz", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/authz")>()),
	getPdp: () => ({
		can: async () => ({ allowed: true }),
		enforce: async () => undefined,
		bulkCheck: async (_a: unknown, checks: unknown[]) => checks.map(() => ({ allowed: true })),
		listAccessible: async () => [],
	}),
}));

import { enterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import type { Actor } from "@/lib/authz/types";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { getServiceDb, withScope } from "@/lib/db";
import { applyApprovals, member, organization, organizationBilling, user } from "@/lib/db/schema";
import { type InboxRow, type InboxView, queryInboxPage } from "@/lib/queries/approvals-inbox";
import { seedApprovals } from "@/lib/seed/approvals";
import {
	makeIds,
	resolveOwner,
	seedConnectors,
	seedFleet,
	seedJobsAndEvidence,
	seedOrgAndPeople,
	seedProjects,
	teardownOrg,
} from "@/lib/seed/builders";
import { DEMO } from "@/lib/seed/catalog";
import { describeIfDb } from "./db";

const SLUG = `demo-it-${randomUUID().slice(0, 8)}`;
const OWNER_EMAIL = `dana-${SLUG}@acme.example`;
const id = makeIds(SLUG);

let ownerId = "";
let projectIds: string[] = [];
let actor: Actor;

/** One page of `view` as the demo owner. */
function inbox(view: InboxView) {
	return withScope({ ownerId, orgId: ownerId }, (tx) => queryInboxPage(tx, actor, projectIds, view, {}, { limit: 50 }));
}

/** The approval rows of a page, by id. */
function approvals(rows: InboxRow[]) {
	return new Map(rows.flatMap((r) => (r.kind === "approval" ? [[r.id, r] as const] : [])));
}

describeIfDb("the demo seed's approvals", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		ownerId = await resolveOwner(db, OWNER_EMAIL, id);
		actor = { credential: "session", userId: ownerId, orgId: ownerId, entitlements: COMMUNITY_ENTITLEMENTS };
		const ctx = { db, ownerId, orgId: ownerId, ownerEmail: OWNER_EMAIL, slug: SLUG, id, now: new Date() };
		await seedOrgAndPeople(ctx);
		const connectors = await seedConnectors(ctx);
		const seeded = await seedProjects(ctx, connectors);
		await seedFleet(ctx);
		await seedJobsAndEvidence(ctx, seeded, connectors);
		await seedApprovals(ctx, seeded, connectors);
		projectIds = seeded.map((s) => s.projectId);
	}, 60_000);

	afterAll(async () => {
		const db = getServiceDb();
		await teardownOrg(db, ownerId, id, SLUG);
		await db.delete(member).where(eq(member.organizationId, ownerId));
		await db.delete(organizationBilling).where(eq(organizationBilling.organizationId, ownerId));
		await db.delete(organization).where(eq(organization.id, ownerId));
		await db.delete(user).where(inArray(user.id, [ownerId, ...DEMO.members.map((m) => id(`user:${m.email}`))]));
	});

	it("puts the destroy, the big plan and the production review on the owner, each sent to the full review", async () => {
		const enterprise = (await enterpriseAgentPolicy()) !== null;
		const page = await inbox("mine");
		const rows = approvals(page.rows);
		expect(rows.get(id("approval:destroy-dev"))).toMatchObject({ operation: "destroy", requester_credential: "agent_oauth", review_kind: "destroy" });
		const big = rows.get(id("approval:checkout-rollout"));
		expect(big).toMatchObject({ requester_credential: "service_token", review_kind: "big_plan" });
		const counts = big?.plan_counts;
		expect(counts ? counts.create + counts.update + counts.replace + counts.delete : 0).toBeGreaterThan(25);
		expect(rows.get(id("approval:prod-read-replica"))).toMatchObject({
			requester_credential: "cli_session",
			environment_stage: "production",
			review_kind: enterprise ? "second_person" : null,
		});
		expect(page.rows.some((r) => r.kind === "access" && r.id === id("access-change:idle-timeout"))).toBe(true);
		// The owner's own request is on someone else under the second-approver rule, and on them without it.
		expect(rows.has(id("approval:storefront-tls"))).toBe(!enterprise);
	});

	it("hands the owner's own request to someone else under the second-approver rule", async () => {
		const enterprise = (await enterpriseAgentPolicy()) !== null;
		const rows = approvals((await inbox("others")).rows);
		expect(rows.has(id("approval:storefront-tls"))).toBe(enterprise);
	});

	it("keeps every waiting request bound to its environment's current plan", async () => {
		const waiting = [...(await inbox("mine")).rows, ...(await inbox("others")).rows].filter((r) => r.kind === "approval");
		expect(waiting.map((r) => r.id).sort()).toEqual(
			[
				id("approval:destroy-dev"),
				id("approval:checkout-rollout"),
				id("approval:prod-read-replica"),
				id("approval:storefront-tls"),
				id("approval:data-prod-agent-blocked"),
				id("approval:data-staging-expiring"),
				id("approval:storefront-release"),
			].sort(),
		);
		expect(waiting.every((r) => r.status === "pending")).toBe(true);
	});

	it("lists the used, denied and expired requests as decided, the used one with its run", async () => {
		const page = await inbox("decided");
		const rows = approvals(page.rows);
		// Newest request first: the stopped staging deploy's request was used hours ago; the two used ones
		// before it were asked when the applies in force were planned (lib/seed/evidence.ts), two and
		// three days ago.
		expect(page.rows.filter((r) => r.kind === "approval").map((r) => r.id)).toEqual([
			id("approval:data-prod-denied"),
			id("approval:staging-deploy-stopped"),
			id("approval:dev-expired"),
			id("approval:prod-deploy-used"),
			id("approval:staging-deploy-used"),
		]);
		expect(rows.get(id("approval:staging-deploy-used"))?.outcome).toMatchObject({
			job_id: id("job:payments-api/staging/deploy"),
			job_status: "SUCCESS",
			has_receipt: true,
		});
		expect(rows.get(id("approval:staging-deploy-stopped"))?.outcome).toMatchObject({ job_id: id("job:payments-api/staging/deploy-stopped") });
		expect(rows.get(id("approval:dev-expired"))?.status).toBe("expired");
		const [denied] = await getServiceDb()
			.select({ status: applyApprovals.status, reason: applyApprovals.decision_reason })
			.from(applyApprovals)
			.where(eq(applyApprovals.id, id("approval:data-prod-denied")));
		expect(denied?.status).toBe("rejected");
		expect(denied?.reason).toMatch(/drift/);
	});

	it("clears a personal scope's contents on teardown and keeps the scope: its organization row and the owner's own membership", async () => {
		const db = getServiceDb();
		await teardownOrg(db, ownerId, id, SLUG);
		const kept = await db.select({ id: organization.id }).from(organization).where(eq(organization.id, ownerId));
		const ownMembership = await db.select({ id: member.id }).from(member).where(and(eq(member.organizationId, ownerId), eq(member.userId, ownerId)));
		const otherMembers = await db.select({ id: member.id }).from(member).where(and(eq(member.organizationId, ownerId), ne(member.userId, ownerId)));
		expect(kept).toHaveLength(1);
		expect(ownMembership).toHaveLength(1);
		expect(otherMembers).toHaveLength(0);
	});
});
