// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the durable tuple-repair queue against real Postgres. The triggers in programmables.sql
// are what write each repair, in the same transaction as the write that needs it, so what is tested
// here is the database: which writes record a repair, with which keys, and that a rolled-back write
// records none. The tuple writer is a recording fake (the OpenFGA side is ee/src's writer tests), so
// the drain is tested for what it does with each row: delete it on success, keep it with a later
// attempt on failure, park it after too many, and report a row that is too old once. A person put on
// or taken off a team, and a hierarchy edge added or removed, record their own kinds, which the drain
// reconciles to whether the row exists when it runs.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ScopedGrant } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import type { HierarchyEdge } from "@/lib/authz/tuple-sync";
import {
	authzTupleRepair,
	grants,
	member,
	organization,
	resourceHierarchy,
	role,
	rolePermission,
	team,
	teamMember,
	user,
} from "@/lib/db/schema";
import { describeIfDb } from "./db";

const h = vi.hoisted(() => ({
	calls: [] as { kind: "sync" | "remove"; grant: ScopedGrant }[],
	members: [] as { kind: "sync" | "remove"; teamId: string; userId: string }[],
	edges: [] as { kind: "sync" | "remove"; edge: HierarchyEdge }[],
	fail: false,
	alerts: [] as { orgId: string; key: string }[],
}));

vi.mock("@/lib/authz/tuple-sync", () => ({
	getTupleSync: () => ({
		async syncScopedGrant(grant: ScopedGrant) {
			h.calls.push({ kind: "sync", grant });
			if (h.fail) throw new Error("store down");
		},
		async removeScopedGrant(grant: ScopedGrant) {
			h.calls.push({ kind: "remove", grant });
			if (h.fail) throw new Error("store down");
		},
		async syncTeamMember(teamId: string, userId: string) {
			h.members.push({ kind: "sync", teamId, userId });
			if (h.fail) throw new Error("store down");
		},
		async removeTeamMember(teamId: string, userId: string) {
			h.members.push({ kind: "remove", teamId, userId });
			if (h.fail) throw new Error("store down");
		},
		async syncHierarchyEdge(edge: HierarchyEdge) {
			h.edges.push({ kind: "sync", edge });
			if (h.fail) throw new Error("store down");
		},
		async removeHierarchyEdge(edge: HierarchyEdge) {
			h.edges.push({ kind: "remove", edge });
			if (h.fail) throw new Error("store down");
		},
	}),
}));
vi.mock("@/lib/alerts/emit", () => ({
	emitAlertEventSafe: (orgId: string, key: string) => {
		h.alerts.push({ orgId, key });
	},
}));

import { drainTupleRepairs, REPAIR_BATCH, REPAIR_PARK_ATTEMPTS, REPAIR_REALERT_HOURS } from "@/lib/authz/tuple-repair";

const ORG = randomUUID();
const ADA = randomUUID();
const ROLE = randomUUID();
const TEAM = randomUUID();
const CHILD = randomUUID(); // an edge's child and parent: resource_hierarchy has no foreign keys
const PARENT = randomUUID();

/** The repair rows of this file's hierarchy edge. */
async function edgeRepairs() {
	return getServiceDb().select().from(authzTupleRepair).where(eq(authzTupleRepair.resource_id, CHILD));
}

/** This file's repair rows, oldest first. */
async function repairs() {
	return getServiceDb()
		.select()
		.from(authzTupleRepair)
		.where(eq(authzTupleRepair.org_id, ORG))
		.orderBy(authzTupleRepair.created_at);
}

/**
 * Makes this file's rows due, and the FIRST due, so a drain takes them without waiting the first
 * minute. Every integration file's grant writes queue rows that no test drains, and they fall due
 * while the suite runs; a drain claims the oldest due rows a batch at a time, so rows made due only
 * just now would queue behind them.
 */
async function makeDue(): Promise<void> {
	await getServiceDb()
		.update(authzTupleRepair)
		.set({ next_attempt_at: sql`timestamptz '2000-01-01 00:00:00+00'` })
		.where(eq(authzTupleRepair.org_id, ORG));
}

/** A grant of ADA in ORG; `over` changes what it grants. */
async function addGrant(over: Partial<typeof grants.$inferInsert>): Promise<string> {
	const [g] = await getServiceDb()
		.insert(grants)
		.values({
			org_id: ORG,
			principal_type: "user",
			principal_id: ADA,
			effect: "allow",
			resource_type: "org",
			...over,
		})
		.returning({ id: grants.id });
	if (!g) throw new Error("grant not inserted");
	return g.id;
}

describeIfDb("authz_tuple_repair — the durable queue behind every tuple write", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(user).values({ id: ADA, email: `it-repair-${ADA}@example.test` });
		await db.insert(organization).values({ id: ORG, name: "repair", slug: `it-repair-${ORG.slice(0, 8)}` });
		await db.insert(member).values({ organizationId: ORG, userId: ADA, role: "operator", status: "active" });
		await db.insert(team).values({ id: TEAM, name: "repair-team", organizationId: ORG });
	});

	beforeEach(async () => {
		h.calls = [];
		h.members = [];
		h.edges = [];
		h.fail = false;
		h.alerts = [];
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(eq(role.id, ROLE));
		await db.delete(teamMember).where(eq(teamMember.teamId, TEAM));
		await db.delete(resourceHierarchy).where(eq(resourceHierarchy.child_id, CHILD));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.resource_id, CHILD));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(eq(role.id, ROLE));
		await db.delete(teamMember).where(eq(teamMember.teamId, TEAM));
		await db.delete(team).where(eq(team.id, TEAM));
		await db.delete(resourceHierarchy).where(eq(resourceHierarchy.child_id, CHILD));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.resource_id, CHILD));
		await db.delete(member).where(eq(member.organizationId, ORG));
		await db.delete(organization).where(eq(organization.id, ORG));
		await db.delete(user).where(eq(user.id, ADA));
	});

	it("a new deny records a sync; a new allow records nothing", async () => {
		await addGrant({ permission_key: "project:view" });
		expect(await repairs()).toEqual([]);
		await addGrant({ effect: "deny", permission_key: "project:destroy" });
		const rows = await repairs();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			kind: "sync",
			effect: "deny",
			permission_key: "project:destroy",
			principal_id: ADA,
			narrows: true,
		});
	});

	it("a deleted grant records a remove carrying the key its tuples expanded to", async () => {
		const id = await addGrant({ permission_key: "project:deploy" });
		await getServiceDb().delete(grants).where(eq(grants.id, id));
		const rows = await repairs();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "remove", effect: "allow", permission_keys: ["project:deploy"], narrows: true });
	});

	it("a write that rolls back records no repair: the row and its repair share one transaction", async () => {
		await getServiceDb()
			.transaction(async (tx) => {
				await tx.insert(grants).values({
					org_id: ORG,
					principal_type: "user",
					principal_id: ADA,
					effect: "deny",
					permission_key: "project:destroy",
					resource_type: "org",
				});
				throw new Error("rolled back");
			})
			.catch(() => undefined);
		expect(await repairs()).toEqual([]);
	});

	it("taking keys out of a role records a remove of exactly those keys for every grant using it", async () => {
		const db = getServiceDb();
		await db.insert(role).values({ id: ROLE, organization_id: ORG, name: "Deployers", is_builtin: false });
		await db.insert(rolePermission).values(
			["project:view", "project:deploy", "project:destroy"].map((k) => ({ role_id: ROLE, permission_key: k })),
		);
		await addGrant({ role_id: ROLE });
		await addGrant({ role_id: ROLE, effect: "deny" });
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));

		await db
			.delete(rolePermission)
			.where(and(eq(rolePermission.role_id, ROLE), inArray(rolePermission.permission_key, ["project:deploy", "project:destroy"])));

		const rows = await repairs();
		expect(rows).toHaveLength(2);
		for (const r of rows) {
			expect(r).toMatchObject({ kind: "remove", role_id: ROLE });
			expect([...r.permission_keys].sort()).toEqual(["project:deploy", "project:destroy"]);
		}
	});

	it("deleting a role records, for each grant using it, a remove carrying the role's keys read before the delete", async () => {
		const db = getServiceDb();
		await db.insert(role).values({ id: ROLE, organization_id: ORG, name: "Deployers", is_builtin: false });
		await db.insert(rolePermission).values(
			["project:view", "project:deploy"].map((k) => ({ role_id: ROLE, permission_key: k })),
		);
		await addGrant({ role_id: ROLE });
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));

		await db.delete(role).where(eq(role.id, ROLE));

		const withKeys = (await repairs()).filter((r) => r.permission_keys.length > 0);
		expect(withKeys.length).toBeGreaterThan(0);
		for (const r of withKeys) {
			expect([...r.permission_keys].sort()).toEqual(["project:deploy", "project:view"]);
		}
	});

	it("a drain re-runs each due row and deletes it once its reconcile succeeds", async () => {
		const id = await addGrant({ permission_key: "project:deploy" });
		await getServiceDb().delete(grants).where(eq(grants.id, id));
		// Not due yet: the request's own attempt goes first.
		await drainTupleRepairs(getServiceDb());
		expect(h.calls.filter((c) => c.grant.orgId === ORG)).toEqual([]);

		await makeDue();
		await drainTupleRepairs(getServiceDb());
		const mine = h.calls.filter((c) => c.grant.orgId === ORG);
		expect(mine).toHaveLength(1);
		expect(mine[0]?.kind).toBe("remove");
		expect(mine[0]?.grant).toMatchObject({ principalId: ADA, permissionKey: "project:deploy", permissionKeys: ["project:deploy"] });
		expect(await repairs()).toEqual([]);
	});

	it("a failed repair stays, counts the attempt, records the error and waits before the next", async () => {
		await addGrant({ effect: "deny", permission_key: "project:destroy" });
		await makeDue();
		h.fail = true;
		await drainTupleRepairs(getServiceDb());
		const [row] = await repairs();
		expect(row).toMatchObject({ attempts: 1, last_error: "store down" });
		expect(row?.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
	});

	it("a row older than the alert age is reported once for its org", async () => {
		await addGrant({ effect: "deny", permission_key: "project:destroy" });
		await getServiceDb()
			.update(authzTupleRepair)
			.set({ created_at: sql`now() - interval '1 hour'` })
			.where(eq(authzTupleRepair.org_id, ORG));
		h.fail = true;
		await drainTupleRepairs(getServiceDb());
		await drainTupleRepairs(getServiceDb());
		expect(h.alerts.filter((a) => a.orgId === ORG)).toEqual([{ orgId: ORG, key: "authz.grant.revoke" }]);
		const [row] = await repairs();
		expect(row?.alerted_at).not.toBeNull();
	});

	it("a permission added to a role a deny uses records a sync for that deny, and none for an allow", async () => {
		const db = getServiceDb();
		await db.insert(role).values({ id: ROLE, organization_id: ORG, name: "Repairable", is_builtin: false });
		await db.insert(rolePermission).values({ role_id: ROLE, permission_key: "project:view" });
		await addGrant({ role_id: ROLE });
		await addGrant({ role_id: ROLE, effect: "deny" });
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));

		await db.insert(rolePermission).values({ role_id: ROLE, permission_key: "project:deploy" });

		const rows = await repairs();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "sync", effect: "deny", role_id: ROLE, principal_id: ADA });
	});

	it("a person put on and taken off a team records team_member rows, reconciled to the roster when drained", async () => {
		const db = getServiceDb();
		await db.insert(teamMember).values({ teamId: TEAM, userId: ADA });
		const added = await repairs();
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			kind: "team_member",
			org_id: ORG,
			principal_id: ADA,
			resource_type: "team",
			resource_id: TEAM,
			narrows: false,
		});

		await makeDue();
		await drainTupleRepairs(db);
		expect(h.members.filter((m) => m.teamId === TEAM)).toEqual([{ kind: "sync", teamId: TEAM, userId: ADA }]);
		expect(await repairs()).toEqual([]);

		await db.delete(teamMember).where(eq(teamMember.teamId, TEAM));
		expect((await repairs())[0]).toMatchObject({ kind: "team_member", narrows: true });
		await makeDue();
		await drainTupleRepairs(db);
		expect(h.members.filter((m) => m.teamId === TEAM).at(-1)).toEqual({ kind: "remove", teamId: TEAM, userId: ADA });
	});

	it("a hierarchy edge added and removed records edge rows, reconciled to the edge when drained", async () => {
		const db = getServiceDb();
		const edge = { child_type: "project", child_id: CHILD, parent_type: "org", parent_id: PARENT };
		await db.insert(resourceHierarchy).values(edge);
		expect(await edgeRepairs()).toHaveLength(1);
		expect((await edgeRepairs())[0]).toMatchObject({ kind: "edge", org_id: null, parent_id: PARENT, narrows: false });

		await db.delete(resourceHierarchy).where(eq(resourceHierarchy.child_id, CHILD));
		expect((await edgeRepairs()).map((r) => r.narrows).sort()).toEqual([false, true]);
		await db
			.update(authzTupleRepair)
			.set({ next_attempt_at: sql`timestamptz '2000-01-01 00:00:00+00'` })
			.where(eq(authzTupleRepair.resource_id, CHILD));
		await drainTupleRepairs(db);
		// Both rows run after the edge is gone, so both delete the tuple.
		const mine = h.edges.filter((e) => e.edge.childId === CHILD);
		expect(mine.map((e) => e.kind)).toEqual(["remove", "remove"]);
		expect(mine[0]?.edge).toEqual({ childType: "project", childId: CHILD, parentType: "org", parentId: PARENT });
		expect(await edgeRepairs()).toEqual([]);
	});

	it("a row that fails its last allowed attempt is parked, never claimed again, and reported to the operator", async () => {
		const previous = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
		const operator = randomUUID();
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = operator;
		try {
			await addGrant({ effect: "deny", permission_key: "project:destroy" });
			await getServiceDb()
				.update(authzTupleRepair)
				.set({ attempts: REPAIR_PARK_ATTEMPTS - 1 })
				.where(eq(authzTupleRepair.org_id, ORG));
			await makeDue();
			h.fail = true;
			await drainTupleRepairs(getServiceDb());

			const [row] = await repairs();
			expect(row?.parked_at).not.toBeNull();
			expect(row?.attempts).toBe(REPAIR_PARK_ATTEMPTS);
			expect(h.alerts).toContainEqual({ orgId: operator, key: "system.platform.authz_repair_overdue" });

			h.calls = [];
			await getServiceDb()
				.update(authzTupleRepair)
				.set({ next_attempt_at: sql`timestamptz '2000-01-01 00:00:00+00'` })
				.where(eq(authzTupleRepair.org_id, ORG));
			await drainTupleRepairs(getServiceDb());
			expect(h.calls.filter((c) => c.grant.orgId === ORG)).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
			else process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = previous;
		}
	});

	it("an overdue row is reported to the operator too, whatever the organization's plan", async () => {
		const previous = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
		const operator = randomUUID();
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = operator;
		try {
			await addGrant({ effect: "deny", permission_key: "project:destroy" });
			await getServiceDb()
				.update(authzTupleRepair)
				.set({ created_at: sql`now() - interval '1 hour'` })
				.where(eq(authzTupleRepair.org_id, ORG));
			h.fail = true;
			await drainTupleRepairs(getServiceDb());
			expect(h.alerts).toContainEqual({ orgId: operator, key: "system.platform.authz_repair_overdue" });
		} finally {
			if (previous === undefined) delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
			else process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = previous;
		}
	});

	it("joining a team that carries a deny, or an edge under a parent that carries one, narrows access", async () => {
		const db = getServiceDb();
		await addGrant({ principal_type: "team", principal_id: TEAM, effect: "deny", permission_key: "project:destroy" });
		await addGrant({ effect: "deny", permission_key: "project:destroy", resource_type: "org", resource_id: PARENT });
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));

		await db.insert(teamMember).values({ teamId: TEAM, userId: ADA });
		expect(await repairs()).toEqual([expect.objectContaining({ kind: "team_member", narrows: true })]);

		await db.insert(resourceHierarchy).values({ child_type: "project", child_id: CHILD, parent_type: "org", parent_id: PARENT });
		expect(await edgeRepairs()).toEqual([expect.objectContaining({ kind: "edge", narrows: true })]);
	});

	it("a revocation queued after a backlog of additions is claimed in the first batch, and the backlog drains in one pass", async () => {
		const db = getServiceDb();
		// A bulk import's worth of additions, all due before the revocation.
		const backlog = REPAIR_BATCH * 2 + 10;
		await db.insert(authzTupleRepair).values(
			Array.from({ length: backlog }, () => ({
				kind: "sync",
				org_id: ORG,
				principal_type: "user",
				principal_id: ADA,
				effect: "allow",
				permission_key: "project:view",
				resource_type: "org",
				next_attempt_at: sql`timestamptz '2000-01-01 00:00:00+00'`,
			})),
		);
		const id = await addGrant({ permission_key: "project:deploy" });
		await db.delete(grants).where(eq(grants.id, id));
		await db
			.update(authzTupleRepair)
			.set({ next_attempt_at: sql`timestamptz '2000-01-02 00:00:00+00'` })
			.where(and(eq(authzTupleRepair.org_id, ORG), eq(authzTupleRepair.kind, "remove")));

		await drainTupleRepairs(db);

		const mine = h.calls.filter((c) => c.grant.orgId === ORG);
		// The claim's order picks WHICH rows a batch takes; the rows of one batch run in the order the
		// update returns them, which is not that order. So the guarantee is the first batch, not the
		// first call: fewer than REPAIR_BATCH of this file's calls come before the revocation.
		const revoked = mine.findIndex((c) => c.kind === "remove" && c.grant.permissionKey === "project:deploy");
		expect(revoked).toBeGreaterThanOrEqual(0);
		expect(revoked).toBeLessThan(REPAIR_BATCH);
		expect(mine).toHaveLength(backlog + 1);
		expect(await repairs()).toEqual([]);
	});

	it("a row still overdue is reported again once a day, not on every pass", async () => {
		await addGrant({ effect: "deny", permission_key: "project:destroy" });
		await getServiceDb()
			.update(authzTupleRepair)
			.set({ created_at: sql`now() - interval '3 days'`, alerted_at: sql`now() - interval '1 hour'` })
			.where(eq(authzTupleRepair.org_id, ORG));
		h.fail = true;
		await drainTupleRepairs(getServiceDb());
		expect(h.alerts.filter((a) => a.orgId === ORG)).toEqual([]);

		await getServiceDb()
			.update(authzTupleRepair)
			.set({ alerted_at: sql`now() - make_interval(hours => ${REPAIR_REALERT_HOURS + 1})` })
			.where(eq(authzTupleRepair.org_id, ORG));
		await drainTupleRepairs(getServiceDb());
		expect(h.alerts.filter((a) => a.orgId === ORG)).toEqual([{ orgId: ORG, key: "authz.grant.revoke" }]);
	});

	it("a parked row keeps the operator alerted once a day", async () => {
		const previous = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
		const operator = randomUUID();
		process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = operator;
		try {
			await addGrant({ effect: "deny", permission_key: "project:destroy" });
			await getServiceDb()
				.update(authzTupleRepair)
				.set({
					created_at: sql`now() - interval '5 days'`,
					parked_at: sql`now() - interval '2 days'`,
					next_attempt_at: sql`'infinity'::timestamptz`,
					alerted_at: sql`now() - make_interval(hours => ${REPAIR_REALERT_HOURS + 1})`,
				})
				.where(eq(authzTupleRepair.org_id, ORG));
			await drainTupleRepairs(getServiceDb());
			expect(h.alerts).toContainEqual({ orgId: operator, key: "system.platform.authz_repair_overdue" });
			expect(h.calls.filter((c) => c.grant.orgId === ORG)).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
			else process.env.ALETHIA_PLATFORM_ALERT_ORG_ID = previous;
		}
	});
});
