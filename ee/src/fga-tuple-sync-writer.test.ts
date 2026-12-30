// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The OpenFGA writer itself (`FgaTupleSync`), against an in-memory tuple store and a scripted
// database: what a revoke leaves in the store, in what order the store is changed, and what the boot
// backfill leaves alone. The planners it calls are tested on their own in fga-tuple-sync.test.ts;
// here the question is the writer's sequence with the REAL core expanders, and no core runtime (the
// database is a queue of row sets, one per `execute` in call order).

import { describe, expect, it } from "vitest";
import { expandGrant, type FgaTuple, type GrantScope, grantScopeFromRow, hierarchyTuple } from "@/lib/authz/fga-tuples";
import type { ScopedGrant } from "@/lib/authz/tuple-sync";
import { FgaTupleSync, type ReconciledGrantRow } from "./fga-tuple-sync";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

/** The identity of a tuple in the store. */
const keyOf = (t: FgaTuple): string => `${t.user}|${t.relation}|${t.object}`;

/** An in-memory OpenFGA: Read filters by user and object; Write applies deletes then writes. */
function fakeStore(initial: FgaTuple[], opts: { failDeletes?: boolean; failWrites?: boolean } = {}) {
	const tuples = new Map(initial.map((t) => [keyOf(t), t]));
	/** Every change the store accepted, in order: `+key` written, `-key` deleted. */
	const log: string[] = [];
	return {
		tuples,
		log,
		client: {
			async read(filter: { user?: string; object?: string }) {
				const matching = [...tuples.values()].filter(
					(t) => (!filter.user || t.user === filter.user) && (!filter.object || t.object === filter.object),
				);
				return { tuples: matching.map((key) => ({ key })), continuation_token: "" };
			},
			async write(body: { writes?: FgaTuple[]; deletes?: FgaTuple[] }) {
				if (body.deletes?.length && opts.failDeletes) throw new Error("delete refused");
				if (body.writes?.length && opts.failWrites) throw new Error("write refused");
				// OpenFGA refuses a whole batch when one of its tuples already exists.
				if (body.writes?.some((t) => tuples.has(keyOf(t)))) throw new Error("tuple already exists");
				for (const t of body.deletes ?? []) {
					tuples.delete(keyOf(t));
					log.push(`-${keyOf(t)}`);
				}
				for (const t of body.writes ?? []) {
					tuples.set(keyOf(t), t);
					log.push(`+${keyOf(t)}`);
				}
				return {};
			},
			async writeAuthorizationModel() {
				return {};
			},
		},
	};
}

/**
 * A writer over `store`, whose `execute` answers `results` in order; a role's keys come from `roleKeys`
 * (none when absent).
 */
function writer(
	store: ReturnType<typeof fakeStore>,
	results: unknown[][],
	roleKeys: Readonly<Record<string, readonly string[]>> = {},
): FgaTupleSync {
	const queue = [...results];
	const core = {
		db: { execute: async () => queue.shift() ?? [] },
		fga: {
			grantScopeFromRow,
			expandGrant,
			hierarchyTuple,
			rolePermissionKeys: async (roleId: string) => roleKeys[roleId] ?? [],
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

	it("never deletes a tuple the remaining rows still need: only the revoked grant's own go", async () => {
		const kept = row({ permission_key: "project:view" });
		const store = fakeStore([...tuplesOf(revoked), ...tuplesOf(kept), ...tuplesOf(keptDeny)]);
		await writer(store, [[kept, keptDeny]]).removeScopedGrant(grantOf(revoked));
		expect(store.log).toEqual(tuplesOf(revoked).map((t) => `-${keyOf(t)}`));
		for (const t of [...tuplesOf(kept), ...tuplesOf(keptDeny)]) expect(store.tuples.has(keyOf(t))).toBe(true);
	});

	it("writes a missing deny before any missing allow, and throws when the store refuses it", async () => {
		const allow = row({ permission_key: "project:view" });
		const deny = row({ effect: "deny", permission_key: "project:view" });
		const store = fakeStore([]);
		await writer(store, [[allow, deny]]).removeScopedGrant(grantOf(revoked));
		const firstAllow = store.log.findIndex((e) => tuplesOf(allow).some((t) => e === `+${keyOf(t)}`));
		const lastDeny = Math.max(...tuplesOf(deny).map((t) => store.log.indexOf(`+${keyOf(t)}`)));
		expect(lastDeny).toBeGreaterThanOrEqual(0);
		expect(firstAllow).toBeGreaterThan(lastDeny);

		const refused = fakeStore([], { failWrites: true });
		await expect(writer(refused, [[allow, deny]]).removeScopedGrant(grantOf(revoked))).rejects.toThrow(/refused/);
		// Nothing was written, so no allow arrived without its deny.
		expect(refused.tuples.size).toBe(0);
	});
});

describe("what a reconcile leaves alone, and a concurrent write", () => {
	const revoked = row({ permission_key: "project:deploy" });

	it("never deletes a tuple it does not recognise — one no row needs and the revoked grant did not write", async () => {
		const legacy: FgaTuple = { user: `user:${USER}`, relation: "project_plan", object: `org:${ORG}` };
		const store = fakeStore([...tuplesOf(revoked), legacy]);
		await writer(store, [[]]).removeScopedGrant(grantOf(revoked));
		for (const t of tuplesOf(revoked)) expect(store.tuples.has(keyOf(t))).toBe(false);
		expect(store.tuples.has(keyOf(legacy))).toBe(true);
	});

	it("a sync deletes nothing", async () => {
		const legacy: FgaTuple = { user: `user:${USER}`, relation: "project_plan", object: `org:${ORG}` };
		const added = row({ effect: "deny", permission_key: "project:destroy" });
		const store = fakeStore([legacy]);
		// The subject's rows: the sync's one read.
		await writer(store, [[added]]).syncScopedGrant(grantOf(added));
		expect(store.tuples.has(keyOf(legacy))).toBe(true);
		for (const t of tuplesOf(added)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});

	it("counts a tuple another reconcile wrote first as written, and still writes the rest of the batch", async () => {
		const denyA = row({ effect: "deny", permission_key: "project:destroy" });
		const denyB = row({ effect: "deny", permission_key: "project:edit" });
		const store = fakeStore([]);
		const sync = writer(store, [[denyA, denyB]]);
		// denyA's tuple lands from another reconcile after this one read the store and planned it missing.
		const racing = tuplesOf(denyA);
		const realWrite = store.client.write.bind(store.client);
		let first = true;
		store.client.write = async (body: { writes?: FgaTuple[]; deletes?: FgaTuple[] }) => {
			if (first && body.writes?.length) {
				first = false;
				for (const t of racing) store.tuples.set(keyOf(t), t); // the other reconcile lands first
			}
			return realWrite(body);
		};
		await sync.removeScopedGrant(grantOf(revoked));
		for (const t of [...tuplesOf(denyA), ...tuplesOf(denyB)]) expect(store.tuples.has(keyOf(t))).toBe(true);
	});
});

describe("syncMemberGrant reconciles a member's role grant", () => {
	const ROLE_OLD = "44444444-4444-4444-8444-444444444444";
	const ROLE_NEW = "55555555-5555-4555-8555-555555555555";
	const roleKeys: Readonly<Record<string, readonly string[]>> = {
		[ROLE_OLD]: ["project:view"],
		[ROLE_NEW]: ["project:deploy", "project:edit"],
	};
	const oldAllow = row({ role_id: ROLE_OLD, permission_key: null });
	const newAllow = row({ role_id: ROLE_NEW, permission_key: null });
	const orgDeny = row({ effect: "deny", permission_key: "project:deploy" });
	const projectDeny = row({ effect: "deny", permission_key: "project:edit", resource_type: "project", resource_id: PROJECT });
	const tuplesOfRole = (r: ReconciledGrantRow): FgaTuple[] => expandGrant(scopeOf(r), roleKeys[r.role_id ?? ""] ?? []);

	it("keeps the member's denies, writes them before the new role's allows, and deletes only the old role's", async () => {
		// A role change after a suspension: the old role's org-wide allows and the org-wide deny are in
		// the store; the scoped deny's tuples went with the suspension.
		const store = fakeStore([...tuplesOfRole(oldAllow), ...tuplesOf(orgDeny)]);
		const rows = [newAllow, orgDeny, projectDeny];
		await writer(
			store,
			[[{ id: ROLE_NEW }], [orgDeny, projectDeny], rows, rows, []],
			roleKeys,
		).syncMemberGrant(ORG, USER, "operator");

		expect(tuplesOf(projectDeny).length).toBeGreaterThan(0);
		for (const t of tuplesOfRole(oldAllow)) expect(store.tuples.has(keyOf(t))).toBe(false);
		for (const t of [...tuplesOf(orgDeny), ...tuplesOf(projectDeny), ...tuplesOfRole(newAllow)]) {
			expect(store.tuples.has(keyOf(t))).toBe(true);
		}
		// No deny tuple was deleted, and every deny was in the store before the first new allow.
		expect(store.log.some((e) => e.startsWith("-") && e.includes("_deny_"))).toBe(false);
		const firstAllow = store.log.findIndex((e) => tuplesOfRole(newAllow).some((t) => e === `+${keyOf(t)}`));
		const lastDeny = Math.max(...tuplesOf(projectDeny).map((t) => store.log.indexOf(`+${keyOf(t)}`)));
		expect(firstAllow).toBeGreaterThan(lastDeny);
	});

	it("never deletes a deny tuple on the org, even one no row produces", async () => {
		const strayDeny = tuplesOf(orgDeny);
		const store = fakeStore([...strayDeny]);
		await writer(store, [[{ id: ROLE_NEW }], [], [newAllow], []], roleKeys).syncMemberGrant(ORG, USER, "operator");
		for (const t of strayDeny) expect(store.tuples.has(keyOf(t))).toBe(true);
		for (const t of tuplesOfRole(newAllow)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});

	it("writes nothing for a role that is not built in", async () => {
		const store = fakeStore(tuplesOfRole(oldAllow));
		await writer(store, [[]], roleKeys).syncMemberGrant(ORG, USER, "nobody");
		expect(store.log).toEqual([]);
	});
});

describe("syncScopedGrant builds from the rows alone", () => {
	it("writes nothing for a grant whose row is not there", async () => {
		const ghost = row({ effect: "deny", permission_key: "project:destroy" });
		const store = fakeStore([]);
		await writer(store, [[]]).syncScopedGrant(grantOf(ghost));
		expect(store.tuples.size).toBe(0);
	});

	it("writes nothing for a row the org-binding check refuses", async () => {
		const unbound = row({ permission_key: "project:view", binding_reason: "foreign_role" });
		const store = fakeStore([]);
		await writer(store, [[unbound]]).syncScopedGrant(grantOf(unbound));
		expect(store.tuples.size).toBe(0);
	});
});

describe("sweepOrphanTuples", () => {
	const live = row({ permission_key: "project:view" });
	const gone = row({ permission_key: "project:deploy" });
	const goneDeny = row({ effect: "deny", permission_key: "project:destroy" });
	const structural: FgaTuple[] = [
		{ user: `user:${USER}`, relation: "member", object: "team:33333333-3333-4333-8333-333333333333" },
		{ user: `org:${ORG}`, relation: "parent", object: "project:22222222-2222-4222-8222-222222222222" },
	];

	it("a dry run counts the tuples no row produces, deletes nothing, and ignores membership and hierarchy", async () => {
		const store = fakeStore([...tuplesOf(live), ...tuplesOf(gone), ...tuplesOf(goneDeny), ...structural]);
		const result = await writer(store, [[live]]).sweepOrphanTuples({ dryRun: true, cap: 0 });
		expect(result).toEqual({ candidates: tuplesOf(gone).length + tuplesOf(goneDeny).length, deleted: 0, capped: false });
		expect(store.log).toEqual([]);
	});

	it("deletes the orphans, allows before denies, and keeps what a row produces", async () => {
		const store = fakeStore([...tuplesOf(live), ...tuplesOf(gone), ...tuplesOf(goneDeny), ...structural]);
		const result = await writer(store, [[live]]).sweepOrphanTuples({ dryRun: false, cap: 100 });
		expect(result.deleted).toBe(tuplesOf(gone).length + tuplesOf(goneDeny).length);
		for (const t of [...tuplesOf(live), ...structural]) expect(store.tuples.has(keyOf(t))).toBe(true);
		expect(store.log.at(-1)).toBe(`-${keyOf(tuplesOf(goneDeny)[0])}`);
	});

	it("re-reads the rows before deleting: a grant written since the count keeps its tuples", async () => {
		const store = fakeStore([...tuplesOf(gone)]);
		// The row now exists (written after any earlier count): nothing is an orphan.
		const result = await writer(store, [[gone]]).sweepOrphanTuples({ dryRun: false, cap: 100 });
		expect(result).toEqual({ candidates: 0, deleted: 0, capped: false });
		for (const t of tuplesOf(gone)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});

	it("stops deleting at the cap, says so, and deletes an allow before its deny", async () => {
		const store = fakeStore([...tuplesOf(gone), ...tuplesOf(goneDeny)]);
		const result = await writer(store, [[]]).sweepOrphanTuples({ dryRun: false, cap: 1 });
		expect(result).toEqual({ candidates: 2, deleted: 1, capped: true });
		for (const t of tuplesOf(goneDeny)) expect(store.tuples.has(keyOf(t))).toBe(true);
	});
});

describe("backfill", () => {
	const live = row();
	const gone = row({ permission_key: "project:deploy" });
	const edge = { childType: "project", childId: PROJECT, parentType: "org", parentId: ORG };
	const team: FgaTuple = { user: `user:${USER}`, relation: "member", object: "team:t-1" };

	it("writes the rows' tuples and deletes no tuple merely because no row produces it", async () => {
		const store = fakeStore([...tuplesOf(gone), hierarchyTuple(edge), team]);
		await writer(store, [[live], []]).backfill();
		for (const t of tuplesOf(live)) expect(store.tuples.has(keyOf(t))).toBe(true);
		for (const t of tuplesOf(gone)) expect(store.tuples.has(keyOf(t))).toBe(true);
		expect(store.tuples.has(keyOf(hierarchyTuple(edge)))).toBe(true);
		expect(store.tuples.has(keyOf(team))).toBe(true);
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
