// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: the durable tuple-repair queue against real Postgres. The triggers in programmables.sql
// are what write each repair, in the same transaction as the write that needs it, so what is tested
// here is the database: which writes record a repair, with which keys, and that a rolled-back write
// records none. The tuple writer is a recording fake (the OpenFGA side is ee/src's writer tests), so
// the drain is tested for what it does with each row: delete it on success, keep it with a later
// attempt on failure, and report a row that is too old once.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { ScopedGrant } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import { authzTupleRepair, grants, member, organization, role, rolePermission, user } from "@/lib/db/schema";
import { describeIfDb } from "./db";

const h = vi.hoisted(() => ({
	calls: [] as { kind: "sync" | "remove"; grant: ScopedGrant }[],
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
	}),
}));
vi.mock("@/lib/alerts/emit", () => ({
	emitAlertEventSafe: (orgId: string, key: string) => {
		h.alerts.push({ orgId, key });
	},
}));

import { drainTupleRepairs } from "@/lib/authz/tuple-repair";

const ORG = randomUUID();
const ADA = randomUUID();
const ROLE = randomUUID();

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
	});

	beforeEach(async () => {
		h.calls = [];
		h.fail = false;
		h.alerts = [];
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(eq(role.id, ROLE));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(grants).where(eq(grants.org_id, ORG));
		await db.delete(role).where(eq(role.id, ROLE));
		await db.delete(authzTupleRepair).where(eq(authzTupleRepair.org_id, ORG));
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
		expect(rows[0]).toMatchObject({ kind: "sync", effect: "deny", permission_key: "project:destroy", principal_id: ADA });
	});

	it("a deleted grant records a remove carrying the key its tuples expanded to", async () => {
		const id = await addGrant({ permission_key: "project:deploy" });
		await getServiceDb().delete(grants).where(eq(grants.id, id));
		const rows = await repairs();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "remove", effect: "allow", permission_keys: ["project:deploy"] });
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
});
