// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The OpenFGA writer itself (`FgaTupleSync`), against an in-memory tuple store and a scripted
// database: what a revoke leaves in the store, and what the boot backfill deletes. The planners it
// calls are tested on their own in fga-tuple-sync.test.ts; here the question is the writer's
// sequence — clear, write back, sweep — with the REAL core expanders, and no core runtime (the
// database is a queue of row sets, one per `execute` in call order).

import { describe, expect, it, vi } from "vitest";
import { expandGrant, type FgaTuple, type GrantScope, grantScopeFromRow, hierarchyTuple } from "@/lib/authz/fga-tuples";
import type { ScopedGrant } from "@/lib/authz/tuple-sync";
import { FgaTupleSync, type ReconciledGrantRow } from "./fga-tuple-sync";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

/** The identity of a tuple in the store. */
const keyOf = (t: FgaTuple): string => `${t.user}|${t.relation}|${t.object}`;

/** An in-memory OpenFGA: Read filters by user and object; Write applies deletes then writes. */
function fakeStore(initial: FgaTuple[], opts: { failDeletes?: boolean; failRead?: boolean } = {}) {
	const tuples = new Map(initial.map((t) => [keyOf(t), t]));
	return {
		tuples,
		client: {
			async read(filter: { user?: string; object?: string }) {
				if (opts.failRead) throw new Error("read refused");
				const matching = [...tuples.values()].filter(
					(t) => (!filter.user || t.user === filter.user) && (!filter.object || t.object === filter.object),
				);
				return { tuples: matching.map((key) => ({ key })), continuation_token: "" };
			},
			async write(body: { writes?: FgaTuple[]; deletes?: FgaTuple[] }) {
				if (body.deletes?.length && opts.failDeletes) throw new Error("delete refused");
				for (const t of body.deletes ?? []) tuples.delete(keyOf(t));
				for (const t of body.writes ?? []) tuples.set(keyOf(t), t);
				return {};
			},
			async writeAuthorizationModel() {
				return {};
			},
		},
	};
}

/** A writer over `store`, whose `execute` answers `results` in order. */
function writer(store: ReturnType<typeof fakeStore>, results: unknown[][]): FgaTupleSync {
	const queue = [...results];
	const core = {
		db: { execute: async () => queue.shift() ?? [] },
		fga: {
			grantScopeFromRow,
			expandGrant,
			hierarchyTuple,
			rolePermissionKeys: async () => [],
			buildModel: () => ({}),
		},
	};
	return new FgaTupleSync(core as never, store.client as never);
}

/** A stored org-wide row for USER, bound to its org. */
function row(over: Partial<ReconciledGrantRow> = {}): ReconciledGrantRow {
	return {
		org_id: ORG,
		principal_type: "user",
		principal_id: USER,
		effect: "allow",
		role_id: null,
		permission_key: "project:view",
		resource_type: "org",
		resource_id: null,
		binding_reason: null,
		...over,
	};
}

/** The scope a stored row narrows to; the test fails if it is null. */
function scopeOf(r: ReconciledGrantRow): GrantScope {
	const scope = grantScopeFromRow({
		orgId: r.org_id,
		principalType: r.principal_type,
		principalId: r.principal_id,
		effect: r.effect,
		resourceType: r.resource_type,
		resourceId: r.resource_id,
	});
	if (scope === null) throw new Error("expected the row to narrow to a scope");
	return scope;
}

/** The tuples a stored single-permission row writes. */
function tuplesOf(r: ReconciledGrantRow): FgaTuple[] {
	return expandGrant(scopeOf(r), r.permission_key ? [r.permission_key] : []);
}

/** The ScopedGrant core hands the writer for a stored row. */
function grantOf(r: ReconciledGrantRow): ScopedGrant {
	return { ...scopeOf(r), roleId: r.role_id, permissionKey: r.permission_key };
}

describe("removeScopedGrant", () => {
	const revoked = row({ permission_key: "project:deploy" });
	const keptDeny = row({ effect: "deny", permission_key: "project:destroy" });

	it("removes the revoked grant's tuples and writes back the subject's other grants on that object", async () => {
		const store = fakeStore([...tuplesOf(revoked), ...tuplesOf(keptDeny)]);
		expect(tuplesOf(revoked).length).toBeGreaterThan(0);
		expect(tuplesOf(keptDeny).length).toBeGreaterThan(0);
		// The subject's rows after the revoke: only the deny is left.
		await writer(store, [[keptDeny]]).removeScopedGrant(grantOf(revoked));
		for (const t of tuplesOf(revoked)) expect(store.tuples.has(keyOf(t))).toBe(false);
		for (const t of tuplesOf(keptDeny)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});

	it("does not write back a row on another object", async () => {
		const onProject = row({ permission_key: "project:edit", resource_type: "project", resource_id: PROJECT });
		const store = fakeStore(tuplesOf(revoked));
		await writer(store, [[onProject]]).removeScopedGrant(grantOf(revoked));
		expect(store.tuples.size).toBe(0);
	});

	it("throws when the store refuses a delete, so the revoke is not reported done", async () => {
		const store = fakeStore(tuplesOf(revoked), { failDeletes: true });
		await expect(writer(store, [[]]).removeScopedGrant(grantOf(revoked))).rejects.toThrow(/refused/);
	});
});

describe("backfill", () => {
	const live = row();
	const gone = row({ permission_key: "project:deploy" });
	const edge = { childType: "project", childId: PROJECT, parentType: "org", parentId: ORG };
	const team: FgaTuple = { user: `user:${USER}`, relation: "member", object: "team:t-1" };

	it("deletes the grant tuples no row produces, and keeps the rows' tuples, the edges and team membership", async () => {
		const store = fakeStore([...tuplesOf(live), ...tuplesOf(gone), hierarchyTuple(edge), team]);
		await writer(store, [[live], []]).backfill();
		for (const t of tuplesOf(gone)) expect(store.tuples.has(keyOf(t))).toBe(false);
		for (const t of tuplesOf(live)) expect(store.tuples.has(keyOf(t))).toBe(true);
		expect(store.tuples.has(keyOf(hierarchyTuple(edge)))).toBe(true);
		expect(store.tuples.has(keyOf(team))).toBe(true);
	});

	it("still writes the rows' tuples when the store cannot be read, and sweeps nothing", async () => {
		const store = fakeStore([...tuplesOf(gone)], { failRead: true });
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let errors = 0;
		try {
			await writer(store, [[live], []]).backfill();
			errors = logged.mock.calls.length;
		} finally {
			logged.mockRestore();
		}
		for (const t of tuplesOf(live)) expect(store.tuples.has(keyOf(t))).toBe(true);
		for (const t of tuplesOf(gone)) expect(store.tuples.has(keyOf(t))).toBe(true);
		expect(errors).toBe(1);
	});
});

describe("resyncRole", () => {
	it("re-expands each grant on the role and writes back the subject's other grants on that object", async () => {
		const roleRow = row({ role_id: "44444444-4444-4444-8444-444444444444", permission_key: null });
		const other = row({ effect: "deny", permission_key: "project:destroy" });
		const store = fakeStore(tuplesOf(other));
		// resyncRole reads the role's grants, then the subject's rows for the write-back.
		await writer(store, [[roleRow], [roleRow, other]]).resyncRole("44444444-4444-4444-8444-444444444444");
		for (const t of tuplesOf(other)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});
});
