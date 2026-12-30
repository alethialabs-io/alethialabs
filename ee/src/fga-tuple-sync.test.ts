// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The OpenFGA dual-write writer's two testable-in-isolation decisions: WHERE a grant's tuples
// live (`grantObject`, below), and HOW MANY of them a read actually returns (`readAllTuples`,
// at the foot of this file). Both are exported for this suite; the class itself is not
// instantiated here — see the note above `readAllTuples`' block for why.
//
// Before #4584 this file had no test at all, and the console-side revoke tests
// (tests/actions/grants.test.ts) `vi.mock` the whole tuple-sync seam — so `grantObject` never
// executed anywhere, in any suite, and a revoke that deleted from an object the write had never
// touched was invisible at every level.
//
// The property asserted here is the one that was violated, stated directly:
//
//     for every stored row that narrows to a scope (grantScopeFromRow), every tuple
//     expandGrant(scope) produces sits on the object grantObject(scope) names.
//
// Since #4582 both functions take the typed `GrantScope`, and a row that resolves to nothing never
// becomes one — so "nothing to delete" is now `grantScopeFromRow` returning null, asserted below
// for exactly the rows the #4584 ruling says confer nothing.
//
// ⚠ ONE DIRECTION ONLY. An empty expansion does NOT imply a null scope: `expandGrant` also
// produces nothing when the scope is fine and every key is org-level (`isOrgLevel` is true for
// every `create`). The `project:create` row below is that case, and it is here so the gap is
// pinned rather than absent.
//
// Both halves come from the REAL core helpers (the `@` alias in vitest.config.ts), not from
// stand-ins. A hand-written expander here would prove this file's model of tuple expansion, which
// is precisely the thing that was wrong: `grantObject` was a second, independent model of it.

import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
	type FgaTuple,
	type GrantScope,
	type GrantScopeRow,
	expandGrant,
	grantScopeFromRow,
} from "@/lib/authz/fga-tuples";
import { EMPTY_SCOPE_DENIES } from "@/lib/authz/grant-scope";
import type { ScopedGrant } from "@/lib/authz/tuple-sync";
import { BUILT_IN_ROLES, PERMISSIONS } from "@/lib/authz/registry";
import {
	type TupleReader,
	grantBindingReason,
	grantObject,
	grantTuplesAllowed,
	isActiveTeamOrgMember,
	isDenyTuple,
	isGrantTuple,
	planBackfillGrants,
	planRoleResync,
	planScopedGrantSync,
	planSubjectObjectReconcile,
	type ReconciledGrantRow,
	rowsOnObject,
	staleTuples,
	memberTuplesInOrg,
	readAllTuples,
} from "./fga-tuple-sync";

const ORG = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

const ALL_KEYS: string[] = PERMISSIONS.map((p) => p.key);
const viewer = BUILT_IN_ROLES.viewer;
const VIEWER_KEYS: string[] = viewer === "*" ? ALL_KEYS : viewer;

const principal = {
	orgId: ORG,
	principalType: "user" as const,
	principalId: USER,
	effect: "allow" as const,
};
const denying = { ...principal, effect: "deny" as const };

/** The rows a `grants` table can hold, including the two shapes that confer nothing. */
const scopes: readonly { name: string; scope: GrantScopeRow }[] = [
	{
		name: "org-wide (resource_id NULL, 'org' kind — what ensureMemberGrant writes)",
		scope: { ...principal, resourceType: "org", resourceId: null },
	},
	{
		name: "org-wide (resource_id NULL, 'project' kind — what the parity fixture writes)",
		scope: { ...principal, resourceType: "project", resourceId: null },
	},
	{
		name: "scoped to a project",
		scope: { ...principal, resourceType: "project", resourceId: PROJECT },
	},
	{
		name: "scoped to a connector (in PARENTS, absent from GRANT_SCOPES)",
		scope: { ...principal, resourceType: "connector", resourceId: PROJECT },
	},
	{
		name: "THE BAD PAIR — 'org' kind carrying a resource id",
		scope: { ...principal, resourceType: "org", resourceId: PROJECT },
	},
	{
		name: "an unrecognised resource kind carrying an id",
		scope: { ...principal, resourceType: "banana", resourceId: PROJECT },
	},
	// The deny side of each shape. An allow row is asked what it CONFERS and a deny row what it
	// EXCLUDES, so `grantObject` and `expandGrant` both take the effect — and the invariant has to
	// hold on this side too, under the ruled answer for a deny row (#4584: excludes org-wide).
	{
		name: "DENY, org-wide",
		scope: { ...denying, resourceType: "org", resourceId: null },
	},
	{
		name: "DENY, scoped to a project",
		scope: { ...denying, resourceType: "project", resourceId: PROJECT },
	},
	{
		name: "DENY, THE BAD PAIR — excludes org-wide (#4584, ruled)",
		scope: { ...denying, resourceType: "org", resourceId: PROJECT },
	},
	{
		name: "DENY, an unrecognised resource kind carrying an id",
		scope: { ...denying, resourceType: "banana", resourceId: PROJECT },
	},
];

/** A row narrowed the way every production caller narrows it; the test fails if it is null. */
function narrowed(row: GrantScopeRow): GrantScope {
	const scope = grantScopeFromRow(row);
	if (scope === null) throw new Error(`expected ${JSON.stringify(row)} to narrow to a scope`);
	return scope;
}

/**
 * The case that breaks the CONVERSE: a perfectly good project scope whose only permission is
 * `create`, which `isOrgLevel` sends org-wide and a scoped grant therefore never confers. The
 * expansion is empty and the scope is NOT null.
 */
const CREATE_ONLY = {
	scope: { ...principal, resourceType: "project", resourceId: PROJECT },
	keys: ["project:create"],
} as const satisfies { scope: GrantScope; keys: readonly string[] };

describe("grantObject names the object expandGrant actually writes to", () => {
	for (const { name, scope: row } of scopes) {
		it(name, () => {
			const scope = grantScopeFromRow(row);
			if (scope === null) {
				// Nothing is written, so there is nothing to read or delete. Only an ALLOW row of
				// an uninterpretable shape may land here (#4584); a deny row of that shape
				// excludes org-wide and must narrow to the org arm, or its revoke would delete
				// nothing — the leak this file exists to pin, on the other effect.
				expect(row.effect).toBe("allow");
				expect(row.resourceId).not.toBeNull();
				return;
			}
			const tuples = expandGrant(scope, VIEWER_KEYS);
			expect(tuples.length).toBeGreaterThan(0);
			expect(new Set(tuples.map((t) => t.object))).toEqual(new Set([grantObject(scope)]));
		});
	}
});

describe("the invariant runs one way, and this is the row that proves it", () => {
	it("an empty expansion does NOT imply a null scope — the scope is fine, the KEY is org-level", () => {
		const tuples = expandGrant(CREATE_ONLY.scope, CREATE_ONLY.keys);
		expect(tuples).toEqual([]);
		expect(grantObject(CREATE_ONLY.scope)).toBe(`project:${PROJECT}`);
		// The forward direction still holds vacuously (no tuples to sit anywhere), which is
		// exactly why the property table above could not see this.
	});

	it("…and the same scope with a non-create key does expand onto that object", () => {
		// The control. Without it, the case above would also pass if `project:P` scopes stopped
		// expanding altogether.
		const tuples = expandGrant(CREATE_ONLY.scope, ["project:view"]);
		expect(tuples.length).toBeGreaterThan(0);
		expect(new Set(tuples.map((t) => t.object))).toEqual(
			new Set([grantObject(CREATE_ONLY.scope)]),
		);
	});
});

describe("the specific rows the revoke leak was made of", () => {
	// The precise defect: `${resourceType}:${resourceId}` whenever the id was truthy gave
	// `org:<project-uuid>` — an object type/id pair that does not exist — while the tuples had
	// gone to `org:<orgId>`. Since #4582 the ALLOW row of that shape never becomes a scope at all.
	it("the bad pair (allow) narrows to null — it has no scope to expand or revoke", () => {
		expect(grantScopeFromRow({ ...principal, resourceType: "org", resourceId: PROJECT })).toBeNull();
	});

	// The direction that would be far worse than the bug: if a genuine org-wide grant stopped
	// resolving to `org:<orgId>`, every member revoke would silently leave every capability
	// behind. `resource_id NULL` is org-wide whatever the kind column says.
	it("a genuine org-wide grant still points at the org object", () => {
		expect(grantObject(narrowed({ ...principal, resourceType: "org", resourceId: null }))).toBe(
			`org:${ORG}`,
		);
		expect(
			grantObject(narrowed({ ...principal, resourceType: "project", resourceId: null })),
		).toBe(`org:${ORG}`);
	});

	// RULED (#4584): a scope-to-nothing DENY excludes the whole org. Asserted as a literal, not
	// read from the constant — a derived expectation would let the decision be reverted silently.
	it("RULED: a DENY row that scopes to nothing points at the ORG object", () => {
		expect(EMPTY_SCOPE_DENIES).toBe("the_whole_org");
		expect(grantObject(narrowed({ ...denying, resourceType: "org", resourceId: PROJECT }))).toBe(
			`org:${ORG}`,
		);
		// And the ALLOW row of the same shape still confers nothing, so it still has no scope.
		expect(grantScopeFromRow({ ...principal, resourceType: "org", resourceId: PROJECT })).toBeNull();
	});

	it("a normal scoped grant still points at the resource instance", () => {
		expect(
			grantObject(narrowed({ ...principal, resourceType: "project", resourceId: PROJECT })),
		).toBe(`project:${PROJECT}`);
	});
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The OpenFGA Read is PAGINATED, and every caller here reads in order to DELETE.
//
// `existingFor` used to be a single `client.read()` — ONE page, at most the server's `page_size`
// tuples — under a docblock asserting it read EVERY tuple the subject had on that object.
// @openfga/sdk 0.8.1 does not auto-paginate: `read()` takes
// `continuationToken` in its OPTIONS argument and hands back the wire's `continuation_token`,
// and until this fix that field was never read anywhere in the repo.
//
// The failure was silent in both halves. A revoke deleted the first page and left the rest, and
// `deleteTuples`' `Promise.allSettled` reports nothing; a surviving `*_deny_*` tuple then keeps a
// subject denied a permission no grant row denies any more. The density is ordinary, not
// pathological: an org-wide allow is already ~one tuple per `PERMISSIONS` key on `org:<orgId>`,
// and the #4584 ruling puts a scope-to-nothing DENY's tuples on that very object.
//
// `readAllTuples` is exported and tested directly for the same reason `grantObject` is: it is
// this file's other pure-ish decision, and the suite may not instantiate `FgaTupleSync` at all —
// `CoreContext.db` is `getServiceDb`, and vitest.config.ts's rule for this suite is that nothing
// here pulls in core's runtime.

/** A scripted OpenFGA Read: one entry per page, in order. */
function fakeReader(
	pages: { tuples?: { key?: FgaTuple }[]; continuation_token?: string }[],
): TupleReader & { calls: ({ continuationToken?: string } | undefined)[] } {
	const calls: ({ continuationToken?: string } | undefined)[] = [];
	let i = 0;
	return {
		calls,
		read(_body, options) {
			calls.push(options);
			const page = pages[Math.min(i, pages.length - 1)];
			i += 1;
			return Promise.resolve(page);
		},
	};
}

const tuple = (n: number): FgaTuple => ({
	user: `user:${USER}`,
	relation: n % 2 === 0 ? "viewer" : "deny_viewer",
	object: `org:${ORG}`,
});

describe("readAllTuples walks Read's pagination to exhaustion", () => {
	it("returns BOTH pages' tuples, not just the first", async () => {
		// The regression, stated at the smallest size that shows it. A single `client.read()`
		// returns page one and stops; the tuples on page two then survive every delete built on
		// this read.
		const first = [tuple(0), tuple(1)];
		const second = [tuple(2)];
		const client = fakeReader([
			{ tuples: first.map((key) => ({ key })), continuation_token: "tok-1" },
			{ tuples: second.map((key) => ({ key })), continuation_token: "" },
		]);

		const all = await readAllTuples(client, { user: `user:${USER}`, object: `org:${ORG}` });

		expect(all).toEqual([...first, ...second]);
		// And the second request carried the token the first page named — reading the response's
		// field under the wrong (camelCase) spelling would send `undefined` here and re-read
		// page one forever, which the non-advancing guard below would then catch.
		expect(client.calls).toEqual([{}, { continuationToken: "tok-1" }]);
	});

	it("ends on an EMPTY token and on an ABSENT one alike", async () => {
		// OpenFGA documents the empty string as "no more tuples". A server that omits the field
		// has no next page to name either, and treating that as a missing page would hang.
		const empty = fakeReader([{ tuples: [{ key: tuple(0) }], continuation_token: "" }]);
		await expect(readAllTuples(empty, { object: `org:${ORG}` })).resolves.toHaveLength(1);
		expect(empty.calls).toHaveLength(1);

		const absent = fakeReader([{ tuples: [{ key: tuple(0) }] }]);
		await expect(readAllTuples(absent, { object: `org:${ORG}` })).resolves.toHaveLength(1);
		expect(absent.calls).toHaveLength(1);
	});

	it("crosses three pages, so the loop is not an unrolled second read", async () => {
		// The control on the case above. A fix that simply read twice would pass "both pages"
		// and lose page three — the same defect one page further out.
		const client = fakeReader([
			{ tuples: [{ key: tuple(0) }], continuation_token: "a" },
			{ tuples: [{ key: tuple(1) }], continuation_token: "b" },
			{ tuples: [{ key: tuple(2) }], continuation_token: "" },
		]);
		await expect(readAllTuples(client, { user: `user:${USER}` })).resolves.toHaveLength(3);
		expect(client.calls).toEqual([{}, { continuationToken: "a" }, { continuationToken: "b" }]);
	});

	it("skips a page entry with no key rather than writing an undefined tuple", async () => {
		const client = fakeReader([
			{ tuples: [{ key: tuple(0) }, {}], continuation_token: "" },
		]);
		await expect(readAllTuples(client, { object: `org:${ORG}` })).resolves.toEqual([tuple(0)]);
	});

	it("THROWS on a non-advancing token instead of looping forever", async () => {
		// A server that always names the same next page cannot terminate the walk. Refusing is
		// the same choice as the bound below: a short read is what the caller cannot detect.
		const client = fakeReader([{ tuples: [{ key: tuple(0) }], continuation_token: "same" }]);
		await expect(readAllTuples(client, { user: `user:${USER}` })).rejects.toThrow(
			/non-advancing continuation token/,
		);
	});

	it("THROWS at the page bound rather than returning a short list", async () => {
		// An ever-CHANGING token defeats the repeat check, so the hard page cap is a second,
		// independent stop. Asserting the rejection is asserting the direction of the failure:
		// returning what it had would be the original defect, re-entered through the guard.
		let n = 0;
		const client: TupleReader = {
			read() {
				n += 1;
				return Promise.resolve({
					tuples: [{ key: tuple(n) }],
					continuation_token: `tok-${n}`,
				});
			},
		};
		await expect(readAllTuples(client, { user: `user:${USER}` })).rejects.toThrow(
			/exceeded 1000 pages/,
		);
		expect(n).toBe(1000);
	});
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// #5472: revoking a member in ONE org must not touch their tuples in another. The revoke used to
// read by subject alone across the whole store, so suspending or removing U in org A asked for U's
// tuples in every org — org B's included. `memberTuplesInOrg` is what the revoke deletes now.

/**
 * An in-memory store answering Read the way OpenFGA does for the filters used here: `user` and
 * `relation` match exactly when given, and an `object` ending in `:` is a TYPE filter.
 */
function storeReader(store: FgaTuple[]): TupleReader {
	return {
		read(body) {
			const tuples = store.filter(
				(t) =>
					(body?.user === undefined || t.user === body.user) &&
					(body?.relation === undefined || t.relation === body.relation) &&
					(body?.object === undefined ||
						(body.object.endsWith(":")
							? t.object.startsWith(body.object)
							: t.object === body.object)),
			);
			return Promise.resolve({ tuples: tuples.map((key) => ({ key })), continuation_token: "" });
		},
	};
}

describe("memberTuplesInOrg — a member's tuples in ONE org", () => {
	const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const u = `user:${USER}`;
	const inA = [
		{ user: u, relation: "project_view", object: `org:${A}` },
		{ user: u, relation: "perm_view", object: "project:pa" },
		// A project of A whose `parent` tuple is missing from the store; Postgres lists it.
		{ user: u, relation: "perm_view", object: "project:pa-unparented" },
		{ user: u, relation: "member", object: "team:ta" },
	];
	const inB = [
		{ user: u, relation: "project_view", object: `org:${B}` },
		{ user: u, relation: "perm_view", object: "project:pb" },
		{ user: u, relation: "perm_view", object: "runner:rb" },
		{ user: u, relation: "member", object: "team:tb" },
	];
	const hierarchy = [
		{ user: `org:${A}`, relation: "parent", object: "project:pa" },
		{ user: `org:${B}`, relation: "parent", object: "project:pb" },
		{ user: `org:${B}`, relation: "parent", object: "runner:rb" },
	];
	const client = storeReader([...inA, ...inB, ...hierarchy]);

	it("returns the org object's, the org's instances' and the org's teams' tuples, and nothing of org B", async () => {
		const got = await memberTuplesInOrg(client, A, USER, {
			instanceTypes: ["project", "runner"],
			orgResourceIds: async (type) => (type === "project" ? ["pa", "pa-unparented"] : []),
			teamIds: ["ta"],
		});
		expect(got).toEqual(expect.arrayContaining(inA));
		expect(got).toHaveLength(inA.length);
	});

	it("finds an instance through its `parent` tuple alone when Postgres lists nothing", async () => {
		const got = await memberTuplesInOrg(client, B, USER, {
			instanceTypes: ["project", "runner"],
			orgResourceIds: async () => [],
			teamIds: [],
		});
		expect(got).toEqual(expect.arrayContaining(inB.filter((t) => !t.object.startsWith("team:"))));
		expect(got.some((t) => t.object.startsWith("team:"))).toBe(false);
		expect(got.some((t) => inA.includes(t))).toBe(false);
	});
});

// #5484. better-auth adds a SUSPENDED member to a team without reading their status, and
// `afterAddTeamMember` → `syncTeamMember` wrote the team tuple for them; OpenFGA's instance checks
// are not bound to an org, so the tuple alone carried the team's grants. `syncTeamMember` now
// writes only when this answers true. The suite may not instantiate `FgaTupleSync` (see above),
// so the predicate is tested here; its SQL was run against real Postgres for the PR (suspended →
// false, reactivated → true).
describe("isActiveTeamOrgMember", () => {
	/** Every string literal inside a built `SQL`, joined (the same walk as scope.test.ts). */
	function queryText(query: SQL): string {
		const seen = new Set<object>();
		const parts: string[] = [];
		const walk = (node: unknown): void => {
			if (typeof node === "string") parts.push(node);
			else if (Array.isArray(node)) for (const item of node) walk(item);
			else if (typeof node === "object" && node !== null && !seen.has(node)) {
				seen.add(node);
				const values: unknown[] = Object.values(node);
				for (const value of values) walk(value);
			}
		};
		walk(query);
		return parts.join(" ").replace(/\s+/g, " ");
	}

	const TEAM = "44444444-4444-4444-8444-444444444444";

	it("asks for an ACTIVE member row in the team's org, and answers from whether one came back", async () => {
		const queries: string[] = [];
		const answering = (rows: unknown[]) => ({
			execute: async (query: SQL): Promise<unknown[]> => {
				queries.push(queryText(query));
				return rows;
			},
		});

		expect(await isActiveTeamOrgMember(answering([]), TEAM, USER)).toBe(false);
		expect(await isActiveTeamOrgMember(answering([{ active: 1 }]), TEAM, USER)).toBe(true);
		expect(queries[0]).toContain("join member m on m.organization_id = t.organization_id");
		expect(queries[0]).toContain("m.status = 'active'");
	});
});

// A grant's role, team principal and scoped resource must be its own org's. Core's SQL function
// `grant_org_binding_violation` answers that (and the `grants_org_binding` trigger refuses new rows
// on it, tested against real Postgres in apps/console/tests/integration/grant-org-binding.test.ts);
// this writer asks it before `syncScopedGrant`, `resyncRole` and `backfill` write tuples, and
// decides from the answer with `grantTuplesAllowed`.
describe("grantTuplesAllowed — which grants may have tuples", () => {
	it("a bound grant writes, whatever its effect", () => {
		expect(grantTuplesAllowed("allow", null)).toBe(true);
		expect(grantTuplesAllowed("deny", null)).toBe(true);
	});

	it("an unbound ALLOW writes nothing, for every reason", () => {
		for (const reason of ["foreign_role", "foreign_team", "foreign_resource"]) {
			expect(grantTuplesAllowed("allow", reason)).toBe(false);
		}
	});

	it("an unbound DENY still writes — unless its object is another org's", () => {
		expect(grantTuplesAllowed("deny", "foreign_role")).toBe(true);
		expect(grantTuplesAllowed("deny", "foreign_team")).toBe(true);
		expect(grantTuplesAllowed("deny", "foreign_resource")).toBe(false);
	});
});

describe("grantBindingReason", () => {
	const ROLE = "55555555-5555-4555-8555-555555555555";

	it("asks core's binding function, and returns its reason or null", async () => {
		const queries: SQL[] = [];
		const answering = (rows: unknown[]) => ({
			execute: async (query: SQL): Promise<unknown[]> => {
				queries.push(query);
				return rows;
			},
		});
		const grant: Parameters<typeof grantBindingReason>[1] = {
			orgId: ORG,
			principalType: "user",
			principalId: USER,
			roleId: ROLE,
			resourceType: "project",
			resourceId: PROJECT,
		};
		expect(await grantBindingReason(answering([{ reason: null }]), grant)).toBeNull();
		expect(await grantBindingReason(answering([{ reason: "foreign_role" }]), grant)).toBe(
			"foreign_role",
		);
		expect(JSON.stringify(queries[0])).toContain("grant_org_binding_violation");
	});

	it("fails CLOSED on a result it cannot read — no row, no reason key, a non-text reason", async () => {
		const grant: Parameters<typeof grantBindingReason>[1] = {
			orgId: ORG,
			principalType: "user",
			principalId: USER,
			roleId: null,
			resourceType: "org",
			resourceId: null,
		};
		const answering = (rows: unknown[]) => ({ execute: async (): Promise<unknown[]> => rows });
		await expect(grantBindingReason(answering([]), grant)).rejects.toThrow(/no row/);
		await expect(grantBindingReason(answering([{ other: 1 }]), grant)).rejects.toThrow(/no row/);
		await expect(grantBindingReason(answering([{ reason: 7 }]), grant)).rejects.toThrow(/non-text/);
	});
});

// The three writers that put grant tuples in the store — `syncScopedGrant`, `resyncRole` and
// `backfill` — each decide through one of these planners, with the REAL core expanders. The class
// itself is not instantiated here (see the note above `readAllTuples`' block).
describe("the writers' plans skip a grant that is not bound to its org", () => {
	const OTHER_ORG_ROLE = "66666666-6666-4666-8666-666666666666";
	const fga = { grantScopeFromRow, expandGrant };

	/** A stored row: an org-wide single-permission allow for USER in ORG, bound unless overridden. */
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
	const keysOf = async (g: ReconciledGrantRow): Promise<string[]> =>
		g.permission_key ? [g.permission_key] : VIEWER_KEYS;

	it("isGrantTuple: a hierarchy edge and a team membership are not grant tuples", () => {
		expect(isGrantTuple({ user: `user:${USER}`, relation: "project_view", object: `org:${ORG}` })).toBe(true);
		expect(isGrantTuple({ user: `user:${USER}`, relation: "perm_deny_edit", object: `project:${PROJECT}` })).toBe(true);
		expect(isGrantTuple({ user: `org:${ORG}`, relation: "parent", object: `project:${PROJECT}` })).toBe(false);
		expect(isGrantTuple({ user: `user:${USER}`, relation: "member", object: "team:t-1" })).toBe(false);
	});

	it("isDenyTuple: an explicit-deny relation, and nothing else", () => {
		expect(isDenyTuple({ user: `user:${USER}`, relation: "project_deny_view", object: `org:${ORG}` })).toBe(true);
		expect(isDenyTuple({ user: `user:${USER}`, relation: "project_view", object: `org:${ORG}` })).toBe(false);
	});

	it("planSubjectObjectReconcile: only the difference, denies written first and deleted last; only removable tuples go", () => {
		const keepAllow: FgaTuple = { user: `user:${USER}`, relation: "project_view", object: `org:${ORG}` };
		const goneAllow: FgaTuple = { user: `user:${USER}`, relation: "project_deploy", object: `org:${ORG}` };
		const newAllow: FgaTuple = { user: `user:${USER}`, relation: "project_edit", object: `org:${ORG}` };
		const goneDeny: FgaTuple = { user: `user:${USER}`, relation: "project_deny_destroy", object: `org:${ORG}` };
		const newDeny: FgaTuple = { user: `user:${USER}`, relation: "project_deny_edit", object: `org:${ORG}` };
		const membership: FgaTuple = { user: `user:${USER}`, relation: "member", object: "team:t-1" };
		const unrecognised: FgaTuple = { user: `user:${USER}`, relation: "project_plan", object: `org:${ORG}` };
		expect(
			planSubjectObjectReconcile(
				[keepAllow, goneAllow, goneDeny, membership, unrecognised],
				[keepAllow, newAllow, newDeny, newDeny],
				[goneAllow, goneDeny, keepAllow, membership],
			),
		).toEqual({
			writeDenies: [newDeny],
			deleteAllows: [goneAllow],
			writeAllows: [newAllow],
			deleteDenies: [goneDeny],
		});
		expect(planSubjectObjectReconcile([keepAllow, unrecognised], [keepAllow], [])).toEqual({
			writeDenies: [],
			deleteAllows: [],
			writeAllows: [],
			deleteDenies: [],
		});
	});

	it("rowsOnObject: the rows a subject×object reconcile keeps the store equal to", () => {
		const orgWide = row();
		const onProject = row({ permission_key: "project:edit", resource_type: "project", resource_id: PROJECT });
		const otherProject = row({
			permission_key: "project:edit",
			resource_type: "project",
			resource_id: "77777777-7777-4777-8777-777777777777",
		});
		expect(rowsOnObject([orgWide, onProject, otherProject], `org:${ORG}`, fga)).toEqual([orgWide]);
		expect(rowsOnObject([orgWide, onProject, otherProject], `project:${PROJECT}`, fga)).toEqual([onProject]);
	});

	it("staleTuples subtracts what a bound row also produces, and deduplicates", () => {
		const a: FgaTuple = { user: `user:${USER}`, relation: "project_view", object: `org:${ORG}` };
		const b: FgaTuple = { user: `user:${USER}`, relation: "perm_edit", object: `project:${PROJECT}` };
		expect(staleTuples([a, b, b], [a])).toEqual([b]);
	});

	it("backfill: a bound row is written; an unbound allow row is not, and its tuples are deleted", async () => {
		const bound = row();
		const foreignRole = row({ role_id: OTHER_ORG_ROLE, permission_key: null, binding_reason: "foreign_role" });
		const foreignProject = row({
			permission_key: "project:edit",
			resource_type: "project",
			resource_id: PROJECT,
			binding_reason: "foreign_resource",
		});
		const plan = await planBackfillGrants([bound, foreignRole, foreignProject], keysOf, fga);

		const boundTuples = expandGrant(narrowed({ ...principal, resourceType: "org", resourceId: null }), ["project:view"]);
		expect(plan.write).toEqual(boundTuples); // CONTROL: the bound row is written
		const projectEdit: FgaTuple = { user: `user:${USER}`, relation: "perm_edit", object: `project:${PROJECT}` };
		expect(plan.stale).toContainEqual(projectEdit);
		// The foreign role expands to viewer keys on org:ORG — including project:view, which the
		// BOUND row also produces, so that one tuple is kept and the rest are deleted.
		expect(plan.stale).not.toContainEqual(boundTuples[0]);
		expect(plan.stale.length).toBeGreaterThan(1);
		for (const t of plan.stale) expect(plan.write).not.toContainEqual(t);
	});

	it("backfill: a foreign-resource DENY is deleted, a foreign-role DENY is still written", async () => {
		const plan = await planBackfillGrants(
			[
				row({ effect: "deny", resource_type: "project", resource_id: PROJECT, binding_reason: "foreign_resource" }),
				row({ effect: "deny", binding_reason: "foreign_role" }),
			],
			keysOf,
			fga,
		);
		expect(plan.write).toEqual([{ user: `user:${USER}`, relation: "project_deny_view", object: `org:${ORG}` }]);
		expect(plan.stale).toEqual([{ user: `user:${USER}`, relation: "perm_deny_view", object: `project:${PROJECT}` }]);
	});

	it("resyncRole: re-expands only the rows bound to their org", () => {
		const scopes = planRoleResync(
			[
				row({ role_id: OTHER_ORG_ROLE, permission_key: null }), // CONTROL: bound
				row({ org_id: PROJECT, role_id: OTHER_ORG_ROLE, permission_key: null, binding_reason: "foreign_role" }),
			],
			fga,
		);
		expect(scopes).toEqual([{ ...principal, resourceType: "org" }]);
	});

	it("syncScopedGrant: writes a bound grant; writes nothing, and reads no keys, for an unbound one", async () => {
		const grant: ScopedGrant = { ...principal, resourceType: "org", roleId: null, permissionKey: "project:view" };
		const db = (reason: string | null) => ({ execute: async (): Promise<unknown[]> => [{ reason }] });
		let keyReads = 0;
		const keys = async (): Promise<string[]> => {
			keyReads += 1;
			return ["project:view"];
		};

		expect(await planScopedGrantSync(db(null), grant, keys, expandGrant)).toEqual(
			expandGrant(grant, ["project:view"]),
		);
		expect(keyReads).toBe(1);
		expect(await planScopedGrantSync(db("foreign_role"), grant, keys, expandGrant)).toBeNull();
		expect(keyReads).toBe(1);
	});
});
