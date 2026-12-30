// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The OpenFGA dual-write writer. Postgres is the source of truth; this mirrors grant
// / hierarchy / team changes into the FGA store, and backfill() reconciles the whole
// store from Postgres at boot. Uses ONLY core's pure helpers (core.fga.*) + core.db
// (raw SQL) — no core runtime import. Standup-verified (needs a running OpenFGA).

import { OpenFgaClient } from "@openfga/sdk";
import { type SQL, sql } from "drizzle-orm";
import type { FgaTuple, GrantScope } from "@/lib/authz/fga-tuples";
import type { HierarchyEdge, OrphanSweepResult, ScopedGrant, TupleSync } from "@/lib/authz/tuple-sync";
import type { CoreContext } from "@/lib/enterprise";

/** OpenFGA write batches are bounded; chunk to stay under the limit. */
const BATCH = 80;

function chunk<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** The OpenFGA subject string for a grant principal. */
function grantSubject(g: { principalType: "user" | "team"; principalId: string }): string {
	return g.principalType === "team"
		? `team:${g.principalId}#member`
		: `user:${g.principalId}`;
}

/**
 * The hard stop on `readAllTuples`' loop, counted in PAGES because the page SIZE is the server's
 * and not ours — nothing here sends `page_size`. A correct server ends the walk by returning an
 * empty `continuation_token`; this bounds a server that never does.
 *
 * A thousand pages is far beyond anything a grant expansion reaches at any page size OpenFGA
 * serves: `PERMISSIONS` is under a hundred keys, so a subject's tuples on one object are in the
 * tens, and even the by-subject-and-type reads in `memberTuplesInOrg` are bounded by that times
 * the objects of one type a member is granted on, across the store. Reaching this means the server is misbehaving, not that
 * the subject is unusually privileged.
 */
const MAX_READ_PAGES = 1000;

/**
 * The only capability `readAllTuples` needs of the client: OpenFGA's Read, with its pagination
 * surface. Declared structurally rather than as `OpenFgaClient` so a test can hand it a page
 * SEQUENCE without standing up the SDK's `$response` envelope — `OpenFgaClient` satisfies it.
 *
 * The asymmetric casing is the SDK's, not a typo, and getting it wrong is silent: the REQUEST
 * takes `continuationToken` in the second (options) argument — @openfga/sdk 0.8.1 maps it onto
 * the wire's `continuation_token` itself — while the RESPONSE carries the wire spelling
 * `continuation_token`. Reading `res.continuationToken` would be `undefined` on every page and
 * the loop would stop after the first one, which is precisely the bug this replaces.
 */
export interface TupleReader {
	read(
		body?: { user?: string; object?: string; relation?: string },
		options?: { continuationToken?: string },
	): Promise<{
		tuples?: { key?: FgaTuple }[];
		continuation_token?: string;
	}>;
}

/**
 * EVERY tuple matching the filter, walked to exhaustion across OpenFGA's Read pagination.
 *
 * ⚠ THE REASON THIS EXISTS. `client.read()` returns ONE PAGE — at most the server's `page_size`
 * tuples, plus a `continuation_token` naming the next. @openfga/sdk 0.8.1 does NOT auto-paginate
 * (`client.js` forwards `page_size`/`continuation_token` and returns the single response), and
 * before this the token was read nowhere in the repo — so the one call this replaces returned a
 * PAGE while its caller was written as though it returned the set.
 *
 * Every caller here reads in order to DELETE, so a partial read is a partial revoke: the surplus
 * tuples survive, unattributable to any grant row, and `deleteTuples`' `Promise.allSettled`
 * reports nothing. The density that reaches a page boundary is ordinary, not pathological: an
 * org-wide `admin` allow is already about one tuple per `PERMISSIONS` key on `org:<orgId>`, and
 * the #4584 ruling puts a scope-to-nothing DENY's tuples on that very object, on top of it. If
 * the survivor is a `*_deny_*` tuple the subject stays denied a permission no row denies.
 *
 * The bound is now `MAX_READ_PAGES` pages, and exceeding it THROWS rather than returning what it
 * has. A short read is what the caller cannot detect; a thrown error fails the revoke loudly and
 * leaves Postgres — the source of truth — to be re-asserted by `backfill` at the next boot.
 * A token that repeats is the same refusal for the same reason: it cannot terminate.
 */
export async function readAllTuples(
	client: TupleReader,
	filter: { user?: string; object?: string; relation?: string },
): Promise<FgaTuple[]> {
	const out: FgaTuple[] = [];
	const seen = new Set<string>();
	let token: string | undefined;

	for (let page = 0; page < MAX_READ_PAGES; page++) {
		const res = await client.read(filter, token === undefined ? {} : { continuationToken: token });
		for (const t of res.tuples ?? []) {
			if (t.key) out.push(t.key);
		}
		// An EMPTY token is the documented end of the walk, not a missing field — and an absent
		// one is treated the same way, because a server that omits it has no next page to name.
		const next = res.continuation_token;
		if (!next) return out;
		if (seen.has(next)) {
			throw new Error(
				`OpenFGA Read returned a non-advancing continuation token after ${page + 1} page(s) for ${JSON.stringify(filter)}; refusing to loop`,
			);
		}
		seen.add(next);
		token = next;
	}

	throw new Error(
		`OpenFGA Read exceeded ${MAX_READ_PAGES} pages for ${JSON.stringify(filter)}; refusing to read further`,
	);
}

/** What `memberTuplesInOrg` needs to know about the org besides the store. */
export interface OrgDimension<T extends string> {
	/** The resource kinds with their own per-instance object (`<type>:<id>`). */
	instanceTypes: readonly T[];
	/** Postgres's ids of `type` in the org — a second source beside the store's `parent` tuples. */
	orgResourceIds: (type: T) => Promise<string[]>;
	/** The ids of the org's teams. */
	teamIds: readonly string[];
}

/**
 * Every tuple whose subject is `user:<userId>` and whose object belongs to org `orgId` (#5472): the
 * org object itself, each instance object the org owns, and the org's teams' `member` tuples.
 *
 * The store has no org column, so "belongs to the org" is read from what does say it: an instance
 * object's `parent` tuple naming `org:<orgId>` (the hierarchy the PDP walks), unioned with the ids
 * Postgres lists for that kind in the org, so an object whose `parent` tuple is missing is still
 * found when Postgres knows it; a team's org comes from `teamIds`. Reads are by subject plus a
 * TYPE-only object, the form OpenFGA's Read accepts for a user filter.
 *
 * It replaced a read filtered by subject ALONE, which named no object type and covered the whole
 * store: whatever it returned, it was not "this user's tuples in this org", so a revoke in one org
 * was free to delete the user's tuples in every other org they belong to.
 */
export async function memberTuplesInOrg<T extends string>(
	client: TupleReader,
	orgId: string,
	userId: string,
	org: OrgDimension<T>,
): Promise<FgaTuple[]> {
	const user = `user:${userId}`;
	const out = await readAllTuples(client, { user, object: `org:${orgId}` });
	for (const type of org.instanceTypes) {
		const [mine, parents, listed] = await Promise.all([
			readAllTuples(client, { user, object: `${type}:` }),
			readAllTuples(client, { user: `org:${orgId}`, relation: "parent", object: `${type}:` }),
			org.orgResourceIds(type),
		]);
		const inOrg = new Set([
			...parents.map((t) => t.object),
			...listed.map((id) => `${type}:${id}`),
		]);
		out.push(...mine.filter((t) => inOrg.has(t.object)));
	}
	if (org.teamIds.length > 0) {
		const teams = new Set(org.teamIds.map((id) => `team:${id}`));
		const mine = await readAllTuples(client, { user, object: "team:" });
		out.push(...mine.filter((t) => teams.has(t.object)));
	}
	return out;
}

/** The one capability `isActiveTeamOrgMember` needs: a tagged-SQL runner returning rows. */
export interface MembershipQueryRunner {
	execute(query: SQL): Promise<unknown[]>;
}

/**
 * Whether `userId` holds an ACTIVE member row in the org that owns team `teamId` (#5484). False for
 * a suspended member, for a user with no member row there, and for a team that does not exist.
 */
export async function isActiveTeamOrgMember(
	db: MembershipQueryRunner,
	teamId: string,
	userId: string,
): Promise<boolean> {
	const rows = await db.execute(sql`
		select 1 as active from team t
		join member m on m.organization_id = t.organization_id
		where t.id = ${teamId}::uuid and m.user_id = ${userId}::uuid and m.status = 'active'
		limit 1
	`);
	return rows.length > 0;
}

/**
 * The OpenFGA object a grant's tuples LIVE on.
 *
 * THE INVARIANT: every tuple `expandGrant` produces for the same scope sits on the object this
 * returns. Both read the same typed `GrantScope` (#4582) — org arm → `org:<orgId>`, resource arm
 * → `<resourceType>:<resourceId>` — and that type is the only way a scope reaches either of them.
 * The effect is not an input here, and does not need to be: the #4584 ruling that an allow row
 * and a deny row of the same contradictory shape resolve differently is applied BEFORE a
 * `GrantScope` exists, by `grantScopeFromRow` (via `targetForEffect`), and a row that resolves to
 * nothing never becomes a `GrantScope` at all — its callers skip it, so there is nothing here to
 * return null for.
 *
 * ⚠ THE CONVERSE DOES NOT HOLD. `expandGrant` also produces nothing when every permission key is
 * org-level — `isOrgLevel` is true for EVERY `create` action — so
 * `expandGrant({resourceType:"project", resourceId:P}, ["project:create"])` is `[]` while this
 * returns `project:P`. That combination is writable today.
 *
 * The consequence, now that a sync reconciles rather than clears: the subject's tuples on
 * `project:P` are made equal to what its rows there expand to, and this row adds nothing to that, so
 * the tuples its OTHER rows on `project:P` need are kept and nothing else is. See the note on
 * `FgaTupleSync.reconcileSubjectObject`.
 *
 * It used to be `resourceId ? \`${resourceType}:${resourceId}\` : \`org:${orgId}\`` — the two
 * columns read independently of the expander. For an `('org', <resource-uuid>)` row that produced
 * `org:<resource-uuid>`, an object type/id pair that does not exist, while `expandGrant` had
 * written the tuples on `org:<orgId>`. The pre-write delete and `removeScopedGrant` both looked
 * there and found nothing, so REVOKING SUCH A GRANT REMOVED THE ROW AND LEFT THE ACCESS (#4584).
 * That pair is no longer a `GrantScope`, so it cannot reach this function.
 *
 * Exported because the invariant is a PURE property and is unit-tested as one: for each row
 * shape, narrow it, expand it for real, and assert every tuple's object equals what this returns.
 */
export function grantObject(g: GrantScope): string {
	return g.resourceType === "org"
		? `org:${g.orgId}`
		: `${g.resourceType}:${g.resourceId}`;
}

/**
 * The binding reason of a grant row, as SQL over `grants g`: core's `grant_org_binding_violation`
 * (programmables.sql) — NULL when its role, team principal and scoped resource are all the grant's
 * own org's, else 'foreign_role' / 'foreign_team' / 'foreign_resource'. The `grants_org_binding`
 * trigger refuses new rows on the same function, and core's Postgres PDP reads it too.
 */
const BINDING_REASON = sql`public.grant_org_binding_violation(
	g.org_id, g.principal_type, g.principal_id, g.role_id, g.resource_type, g.resource_id
)`;

/**
 * Whether a grant may have tuples in the store, given its binding reason (null = bound).
 *
 * A row stored before the trigger, or whose resource has since moved org, is still in the table,
 * and `backfill` and `resyncRole` re-expand from the table — so every writer here asks this:
 *
 *   allow — only when bound. An unbound allow row confers nothing, on either engine.
 *   deny  — unless its RESOURCE is not the org's. A scoped tuple carries no org
 *     (`<type>:<id>#perm_deny_*`), so a deny on another org's object would apply in that org; a
 *     deny on this org's own object, or org-wide, only ever takes access away here, so it stays.
 */
export function grantTuplesAllowed(effect: "allow" | "deny", reason: string | null): boolean {
	if (reason === null) return true;
	return effect === "deny" && reason !== "foreign_resource";
}

/** One tuple's identity, for set arithmetic over tuple lists. */
function tupleKey(t: FgaTuple): string {
	return `${t.user}|${t.relation}|${t.object}`;
}

/**
 * The tuples to DELETE on a reconcile: those an unbound row expands to, minus any that a bound row
 * also produces — an identical tuple is indistinguishable in the store, and the bound row's claim
 * on it wins. Deduplicated.
 */
export function staleTuples(stale: readonly FgaTuple[], keep: readonly FgaTuple[]): FgaTuple[] {
	const kept = new Set(keep.map(tupleKey));
	const out = new Map<string, FgaTuple>();
	for (const t of stale) {
		const k = tupleKey(t);
		if (!kept.has(k)) out.set(k, t);
	}
	return [...out.values()];
}

/**
 * Whether `t` is a GRANT tuple — one a grant row expands to — rather than a hierarchy edge
 * (`parent`, `hierarchyTuple`) or a team membership (`member`, `teamMemberTuple`), which have their
 * own sources and are never touched by a grant reconcile.
 */
export function isGrantTuple(t: FgaTuple): boolean {
	return t.relation !== "parent" && t.relation !== "member";
}

/** Whether `t` is an explicit-deny tuple (`expandGrant`'s `deny_` relation infix). */
export function isDenyTuple(t: FgaTuple): boolean {
	return t.relation.includes("_deny_");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The grant principal a tuple's subject names — `user:<id>`, or `team:<id>#member` — or null for any
 * other subject, or an id that is not a uuid (no grant row can name it).
 */
export function grantPrincipalOf(user: string): { principalType: "user" | "team"; principalId: string } | null {
	const m = /^(user|team):([^#]+)(#member)?$/.exec(user);
	if (!m) return null;
	const principalType = m[1] === "team" ? "team" : "user";
	if ((principalType === "team") !== (m[3] === "#member")) return null;
	if (!UUID.test(m[2])) return null;
	return { principalType, principalId: m[2] };
}

/** One subject's grant tuples on one object, as the orphan sweep groups the store. */
export interface SubjectObjectTuples {
	principalType: "user" | "team";
	principalId: string;
	object: string;
	tuples: FgaTuple[];
}

/** The store's grant tuples of user and team subjects, grouped by subject and object. */
export function groupGrantTuples(all: readonly FgaTuple[]): SubjectObjectTuples[] {
	const groups = new Map<string, SubjectObjectTuples>();
	for (const t of all) {
		if (!isGrantTuple(t)) continue;
		const principal = grantPrincipalOf(t.user);
		if (principal === null) continue;
		const key = `${t.user}|${t.object}`;
		const group = groups.get(key) ?? { ...principal, object: t.object, tuples: [] };
		group.tuples.push(t);
		groups.set(key, group);
	}
	return [...groups.values()];
}

/**
 * The tuples of `held` that `needed` does not contain, allows first: deleting a deny before the
 * allow it excludes would, for a moment, give what neither row nor deny says.
 */
export function orphanTuples(held: readonly FgaTuple[], needed: readonly FgaTuple[]): FgaTuple[] {
	const keep = new Set(needed.map(tupleKey));
	const orphans = held.filter((t) => !keep.has(tupleKey(t)));
	return [...orphans.filter((t) => !isDenyTuple(t)), ...orphans.filter(isDenyTuple)];
}

/** The steps of one subject×object reconcile, in the order {@link planSubjectObjectReconcile} says. */
export interface SubjectObjectReconcile {
	writeDenies: FgaTuple[];
	deleteAllows: FgaTuple[];
	writeAllows: FgaTuple[];
	deleteDenies: FgaTuple[];
}

/**
 * What to change so a subject's tuples on one object include exactly `needed` (what its remaining
 * rows expand to), given `existing` (what the store holds there): only the difference, never a clear.
 *
 * Only a tuple in `removable` — what the grant being removed, or the keys being taken out of a role,
 * expanded to — is ever deleted. A tuple in the store that no current row needs and that the write in
 * hand did not produce is NOT RECOGNISED and is left alone: a pre-#4584 scope-to-nothing row's tuples
 * on `org:<id>` (the #4583 audit, docs/ops/grants-scope-contradictions.sql), or one written by some
 * other path, is never removed as a side effect of an unrelated grant's sync. (A tuple identical to
 * one the removed grant produced cannot be told apart from it in the store, and goes with it.)
 *
 * The four steps run in this order, each one failing the whole reconcile if the store refuses it,
 * so no prefix of them leaves the subject with MORE access than both the old and the new state:
 * missing denies are written first and stale denies deleted last, and stale allows go before missing
 * allows arrive. An allow the remaining rows still need is never deleted, so there is no window in
 * which a member's other grants — their role grant among them — are absent. Hierarchy and team
 * membership tuples are not grant tuples and are left alone.
 */
export function planSubjectObjectReconcile(
	existing: readonly FgaTuple[],
	needed: readonly FgaTuple[],
	removable: readonly FgaTuple[],
): SubjectObjectReconcile {
	const recognised = new Set(removable.map(tupleKey));
	const toDelete = staleTuples(
		existing.filter((t) => isGrantTuple(t) && recognised.has(tupleKey(t))),
		needed,
	);
	const toWrite = staleTuples(needed, existing);
	return {
		writeDenies: toWrite.filter(isDenyTuple),
		deleteAllows: toDelete.filter((t) => !isDenyTuple(t)),
		writeAllows: toWrite.filter((t) => !isDenyTuple(t)),
		deleteDenies: toDelete.filter(isDenyTuple),
	};
}

/**
 * The rows of one subject whose tuples live on `object` — the rows a subject×object reconcile
 * (`FgaTupleSync.reconcileSubjectObject`) keeps the store's tuples equal to.
 */
export function rowsOnObject(
	rows: readonly ReconciledGrantRow[],
	object: string,
	fga: GrantExpander,
): ReconciledGrantRow[] {
	return rows.filter((g) => {
		const scope = scopeOfRow(fga, g);
		return scope !== null && grantObject(scope) === object;
	});
}

/** The two core helpers that turn a grant into tuples; `CoreContext["fga"]` provides both. */
export type GrantExpander = Pick<CoreContext["fga"], "grantScopeFromRow" | "expandGrant">;

/**
 * A stored grant row as the reconcilers read it, with its binding reason (`BINDING_REASON`). A type
 * alias, not an interface: `db.execute<T>` constrains T to `Record<string, unknown>`.
 */
export type ReconciledGrantRow = {
	org_id: string;
	principal_type: "user" | "team";
	principal_id: string;
	effect: "allow" | "deny";
	role_id: string | null;
	permission_key: string | null;
	resource_type: string;
	resource_id: string | null;
	binding_reason: string | null;
};

/** Narrows a stored row to its scope — see `resyncRole` for why it is narrowed, not spread. */
function scopeOfRow(fga: GrantExpander, g: ReconciledGrantRow): GrantScope | null {
	return fga.grantScopeFromRow({
		orgId: g.org_id,
		principalType: g.principal_type,
		principalId: g.principal_id,
		effect: g.effect,
		resourceType: g.resource_type,
		resourceId: g.resource_id,
	});
}

/**
 * `backfill`'s grant half: the tuples to WRITE (bound rows) and the tuples to DELETE (what unbound
 * rows expand to, minus anything a bound row also produces — `staleTuples`). A row stored before the
 * org-binding check may already have tuples in the store; `backfill` is the only reconciler, so
 * skipping such a row without deleting would leave them there for good.
 */
export async function planBackfillGrants(
	rows: readonly ReconciledGrantRow[],
	keysFor: (row: ReconciledGrantRow) => Promise<readonly string[]>,
	fga: GrantExpander,
): Promise<{ write: FgaTuple[]; stale: FgaTuple[] }> {
	const write: FgaTuple[] = [];
	const unbound: FgaTuple[] = [];
	for (const g of rows) {
		const scope = scopeOfRow(fga, g);
		if (scope === null) continue;
		const expanded = fga.expandGrant(scope, await keysFor(g));
		if (grantTuplesAllowed(g.effect, g.binding_reason)) write.push(...expanded);
		else unbound.push(...expanded);
	}
	return { write, stale: staleTuples(unbound, write) };
}

/**
 * `resyncRole`'s plan: the scopes to re-expand with the role's new keys, one per row that may have
 * tuples. A row of ANOTHER org that binds the role is left out: the role's permissions are its own
 * org's to define and must not reach a grant written elsewhere. Its existing tuples are not cleared
 * here — the clear is per subject×object and would take that subject's legitimate tuples on the
 * same object with it — so they stay as they were until `backfill` (`planBackfillGrants`) or a
 * revoke removes them.
 */
export function planRoleResync(
	rows: readonly ReconciledGrantRow[],
	fga: GrantExpander,
): GrantScope[] {
	const scopes: GrantScope[] = [];
	for (const g of rows) {
		if (!grantTuplesAllowed(g.effect, g.binding_reason)) continue;
		const scope = scopeOfRow(fga, g);
		if (scope !== null) scopes.push(scope);
	}
	return scopes;
}

export class FgaTupleSync implements TupleSync {
	constructor(
		private readonly core: CoreContext,
		private readonly client: OpenFgaClient,
	) {}

	/**
	 * Brings the tuples the subject of `grant` holds on the object `grant` writes to in line with what
	 * the subject's grant rows on that object expand to now — the ROWS ALONE, read after the caller's
	 * row write, each with its org-binding answer, so no caller can hand in a tuple no row produces. Only
	 * the difference is written, and only a tuple in `removable` (what the caller is taking away) is
	 * deleted, in the
	 * order {@link planSubjectObjectReconcile} gives; every step THROWS when the store refuses it, so a
	 * revoke is never reported done while its access remains, nor a deny while it is not enforced
	 * (core's lib/authz/grant-revoke.ts answers `propagating` and retries).
	 *
	 * This replaced a coarse clear of every tuple the subject had on the object followed by a write
	 * back of the remaining rows: between the two, and for good if the write back failed, the
	 * subject held none of their other grants on that object — and an allow could come back before
	 * its deny. "Every tuple the subject has there" is read through `readAllTuples`, whose bound is
	 * `MAX_READ_PAGES` and whose behaviour AT the bound is to throw, not to return a short list.
	 *
	 * A row that scopes to nothing (#4584) has no object and no rows here: `grantScopeFromRow`
	 * returns null for it, so its tuples — under the pre-#4584 reading indistinguishable from a
	 * legitimate org-wide grant's — are not computed as needed, but they are not reached either
	 * unless another row of the same subject writes to that object. See the #4583 audit
	 * (docs/ops/grants-scope-contradictions.sql).
	 */
	private async reconcileSubjectObject(
		grant: GrantScope,
		removable: readonly FgaTuple[] | ((existing: readonly FgaTuple[]) => readonly FgaTuple[]),
	): Promise<void> {
		const existing = await this.existingFor(grantSubject(grant), grantObject(grant));
		const needed = await this.neededFor(grant.orgId, grant.principalType, grant.principalId, grantObject(grant));
		const plan = planSubjectObjectReconcile(
			existing,
			needed,
			typeof removable === "function" ? removable(existing) : removable,
		);
		await this.writeTuplesOrThrow(plan.writeDenies);
		await this.deleteTuplesOrThrow(plan.deleteAllows);
		await this.writeTuplesOrThrow(plan.writeAllows);
		await this.deleteTuplesOrThrow(plan.deleteDenies);
	}

	/**
	 * What one subject's grant rows in `orgId` (or, with `orgId` null, in every org) expand to on
	 * `object` now: the tuples that subject must hold there. Rows the org-binding check refuses add
	 * nothing (`planBackfillGrants`).
	 */
	private async neededFor(
		orgId: string | null,
		principalType: "user" | "team",
		principalId: string,
		object: string,
	): Promise<FgaTuple[]> {
		const rows = await this.core.db.execute<ReconciledGrantRow>(sql`
			select g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
			       g.resource_type, g.resource_id, ${BINDING_REASON} as binding_reason
			from grants g
			where (${orgId}::uuid is null or g.org_id = ${orgId}::uuid)
			  and g.principal_type = ${principalType} and g.principal_id = ${principalId}::uuid
		`);
		const { write } = await planBackfillGrants(
			rowsOnObject(rows, object, this.core.fga),
			(g) => this.keysFor(g),
			this.core.fga,
		);
		return write;
	}

	/** The permission keys a stored row grants or denies: its one key, or its role's bundle. */
	private async keysFor(g: ReconciledGrantRow): Promise<readonly string[]> {
		if (g.permission_key) return [g.permission_key];
		return g.role_id ? this.core.fga.rolePermissionKeys(g.role_id) : [];
	}

	private async writeTuples(tuples: FgaTuple[]): Promise<void> {
		for (const batch of chunk(tuples, BATCH)) {
			await this.client.write({ writes: batch }).catch(() => {
				// Tolerate already-exists on re-runs by retrying tuple-by-tuple.
				return Promise.allSettled(
					batch.map((t) => this.client.write({ writes: [t] })),
				).then(() => undefined);
			});
		}
	}

	private async deleteTuples(tuples: FgaTuple[]): Promise<void> {
		for (const batch of chunk(tuples, BATCH)) {
			await Promise.allSettled(
				batch.map((t) => this.client.write({ deletes: [t] })),
			);
		}
	}

	/**
	 * {@link writeTuples} for a reconcile's difference, where a failed write is a deny that does not
	 * exclude or an allow that does not confer, so it throws. OpenFGA refuses a whole batch when one
	 * tuple in it already exists (a concurrent reconcile wrote it first), so a refused batch is retried
	 * tuple by tuple, and a tuple whose write is refused counts as written when a Read finds it in the
	 * store. Anything else throws.
	 */
	private async writeTuplesOrThrow(tuples: FgaTuple[]): Promise<void> {
		for (const batch of chunk(tuples, BATCH)) {
			try {
				await this.client.write({ writes: batch });
				continue;
			} catch {
				// Retried one by one below.
			}
			for (const t of batch) {
				try {
					await this.client.write({ writes: [t] });
				} catch (err: unknown) {
					if (!(await this.tupleExists(t))) throw err;
				}
			}
		}
	}

	/** Whether the store holds exactly `t`. */
	private async tupleExists(t: FgaTuple): Promise<boolean> {
		const found = await readAllTuples(this.client, { user: t.user, relation: t.relation, object: t.object });
		const key = tupleKey(t);
		return found.some((f) => tupleKey(f) === key);
	}

	/**
	 * {@link deleteTuples} for tuples just READ from the store, where a failed delete is a tuple that
	 * still grants or denies: it throws, so a revoke is not reported done while its access remains
	 * (core's lib/authz/grant-revoke.ts answers `propagating` and retries).
	 */
	private async deleteTuplesOrThrow(tuples: FgaTuple[]): Promise<void> {
		for (const batch of chunk(tuples, BATCH)) {
			const results = await Promise.allSettled(batch.map((t) => this.client.write({ deletes: [t] })));
			const failed = results.filter((r) => r.status === "rejected").length;
			if (failed > 0) throw new Error(`OpenFGA refused ${failed} of ${batch.length} tuple delete(s)`);
		}
	}

	/**
	 * Every current tuple for a subject on an object (to replace a grant idempotently), walked
	 * across Read pagination — see `readAllTuples` for what "every" is bounded by and what it
	 * does instead of returning a short answer.
	 */
	private async existingFor(user: string, object: string): Promise<FgaTuple[]> {
		return readAllTuples(this.client, { user, object });
	}

	private async builtinRoleId(role: string): Promise<string | null> {
		const rows = await this.core.db.execute<{ id: string }>(
			sql`select id from role where name = ${role} and is_builtin = true limit 1`,
		);
		return rows[0]?.id ?? null;
	}

	/**
	 * Brings a member's tuples in line with their grant rows after core set their role grant
	 * (`ensureMemberGrant`: an invitation, a role change, a reactivation). Built from the rows, in the
	 * reconcile's order, so no step leaves the member holding an allow their deny excludes:
	 *
	 *   1. every object other than the org on which the member holds a DENY row gets its tuples
	 *      written (a suspension deleted them with the rest; nothing is deleted here);
	 *   2. the org object is reconciled with the member's org-wide ALLOW tuples as removable — the old
	 *      role's keys go, the new role's are written after any org-wide deny, and a deny tuple is
	 *      never deleted here (lifting a deny is a restore, decided where its row is deleted);
	 *   3. their membership of the org's teams is written back from `team_member`.
	 *
	 * Each step throws when the store refuses it (core logs it; the member's rows stay the truth).
	 */
	async syncMemberGrant(orgId: string, userId: string, role: string): Promise<void> {
		if (!(await this.builtinRoleId(role))) return;
		const denies = await this.core.db.execute<ReconciledGrantRow>(sql`
			select g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
			       g.resource_type, g.resource_id, ${BINDING_REASON} as binding_reason
			from grants g
			where g.org_id = ${orgId}::uuid and g.principal_type = 'user'
			  and g.principal_id = ${userId}::uuid and g.effect = 'deny'
		`);
		const orgObject = `org:${orgId}`;
		const done = new Set<string>([orgObject]);
		for (const row of denies) {
			const scope = scopeOfRow(this.core.fga, row);
			if (scope === null || done.has(grantObject(scope))) continue;
			done.add(grantObject(scope));
			await this.reconcileSubjectObject(scope, []);
		}
		await this.reconcileSubjectObject(
			{ orgId, principalType: "user", principalId: userId, effect: "allow", resourceType: "org" },
			(existing) => existing.filter((t) => !isDenyTuple(t)),
		);
		// And their membership of the org's teams, from `team_member`: `revokeMemberGrant` deletes
		// those tuples, so a member granted again (reactivation) gets them back here.
		const teams = await this.core.db.execute<{ team_id: string }>(sql`
			select tm.team_id from team_member tm
			join team t on t.id = tm.team_id
			where tm.user_id = ${userId} and t.organization_id = ${orgId}
		`);
		await this.writeTuples(
			teams.map((t) => this.core.fga.teamMemberTuple(t.team_id, userId)),
		);
	}

	/**
	 * Removes the user's tuples IN THIS ORG — org-wide, scoped and team membership — and none in any
	 * other org (#5472); see `memberTuplesInOrg` for how the org's objects are found. Postgres's
	 * `revokeMemberGrant` deletes the matching grant rows; the team tuples go too because a team
	 * tuple is what lets FGA resolve a team grant, and `syncMemberGrant` writes them back.
	 */
	async revokeMemberGrant(orgId: string, userId: string): Promise<void> {
		const teams = await this.core.db.execute<{ id: string }>(
			sql`select id from team where organization_id = ${orgId}`,
		);
		await this.deleteTuples(
			await memberTuplesInOrg(this.client, orgId, userId, {
				instanceTypes: this.core.fga.instanceTypes,
				orgResourceIds: (type) => this.core.fga.listOrgResourceIds(type, orgId),
				teamIds: teams.map((t) => t.id),
			}),
		);
	}

	async syncScopedGrant(grant: ScopedGrant): Promise<void> {
		// Written from the rows alone: a grant whose row is not there (or is not bound to its org)
		// writes nothing. A sync only adds: it deletes nothing.
		await this.reconcileSubjectObject(grant, []);
	}

	async removeScopedGrant(grant: ScopedGrant): Promise<void> {
		// What the removed grant expanded to: its key, or its role's keys — read by the caller before
		// a role delete takes them with it (`permissionKeys`), else read here.
		const keys = grant.permissionKey
			? [grant.permissionKey]
			: (grant.permissionKeys ?? (grant.roleId ? await this.core.fga.rolePermissionKeys(grant.roleId) : []));
		await this.reconcileSubjectObject(grant, this.core.fga.expandGrant(grant, keys));
	}

	async syncHierarchyEdge(edge: HierarchyEdge): Promise<void> {
		await this.writeTuples([this.core.fga.hierarchyTuple(edge)]);
	}

	async removeHierarchyEdge(edge: HierarchyEdge): Promise<void> {
		await this.deleteTuples([this.core.fga.hierarchyTuple(edge)]);
	}

	/**
	 * Writes the `team:<teamId>#member@user:<userId>` tuple, but only for a user who is an ACTIVE
	 * member of the team's org (#5484). better-auth adds a SUSPENDED member to a team without reading
	 * their status, and OpenFGA's instance checks are not bound to an org, so the tuple alone would
	 * carry the team's grants to them. `syncMemberGrant` writes the org's team tuples back when the
	 * member is reactivated.
	 */
	async syncTeamMember(teamId: string, userId: string): Promise<void> {
		if (!(await isActiveTeamOrgMember(this.core.db, teamId, userId))) return;
		await this.writeTuples([this.core.fga.teamMemberTuple(teamId, userId)]);
	}

	async removeTeamMember(teamId: string, userId: string): Promise<void> {
		await this.deleteTuples([this.core.fga.teamMemberTuple(teamId, userId)]);
	}

	async resyncRole(roleId: string, removedKeys: readonly string[] = []): Promise<void> {
		const grants = await this.core.db.execute<ReconciledGrantRow>(sql`
			select g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
			       g.resource_type, g.resource_id, ${BINDING_REASON} as binding_reason
			from grants g where g.role_id = ${roleId}
		`);
		// The scope, EXACTLY as syncScopedGrant sees it: narrowed from the row (an allow row that
		// confers nothing is null and has no tuples to clear or write — #4582, applying the #4584
		// ruling through `targetForEffect`), never re-derived from the columns here.
		for (const scope of planRoleResync(grants, this.core.fga)) {
			await this.reconcileSubjectObject(scope, this.core.fga.expandGrant(scope, removedKeys));
		}
	}

	/**
	 * The measured orphan sweep (core's lib/authz/orphan-tuple-sweep.ts switches it on). Reads the whole
	 * store through `readAllTuples`, which throws past its bound rather than answer with part of it, and
	 * groups the grant tuples of user and team subjects by subject and object. A tuple that no grant row
	 * of that subject produces on that object, in any org, is an orphan.
	 *
	 * A dry run only counts. Otherwise each group's rows are read again immediately before its delete,
	 * so a grant written since the count keeps its tuples; allows go before denies; and once `cap`
	 * tuples are deleted the rest are only counted (`capped`). A deny written in the moment between that
	 * read and the delete is written again by its own repair row (lib/authz/tuple-repair.ts).
	 */
	async sweepOrphanTuples(opts: { dryRun: boolean; cap: number }): Promise<OrphanSweepResult> {
		let candidates = 0;
		let deleted = 0;
		let capped = false;
		for (const g of groupGrantTuples(await readAllTuples(this.client, {}))) {
			const needed = await this.neededFor(null, g.principalType, g.principalId, g.object);
			const orphans = orphanTuples(g.tuples, needed);
			candidates += orphans.length;
			if (opts.dryRun || orphans.length === 0) continue;
			const room = opts.cap - deleted;
			if (room < orphans.length) capped = true;
			if (room <= 0) continue;
			const batch = orphans.slice(0, room);
			await this.deleteTuplesOrThrow(batch);
			deleted += batch.length;
		}
		return { candidates, deleted, capped };
	}

	async backfill(): Promise<void> {
		// 1. Write (or refresh) the authorization model.
		await this.client.writeAuthorizationModel(this.core.fga.buildModel());

		// 2. Grants → permission tuples (expand each grant's role), and the stale tuples of rows
		// that may not have any (`planBackfillGrants`).
		const grants = await this.core.db.execute<ReconciledGrantRow>(sql`
			select g.org_id, g.principal_type, g.principal_id, g.effect, g.role_id, g.permission_key,
			       g.resource_type, g.resource_id, ${BINDING_REASON} as binding_reason
			from grants g
		`);
		const { write: tuples, stale } = await planBackfillGrants(grants, (g) => this.keysFor(g), this.core.fga);

		// 3. Hierarchy edges → parent tuples.
		const edges = await this.core.db.execute<{
			child_type: string;
			child_id: string;
			parent_type: string;
			parent_id: string;
		}>(sql`select child_type, child_id, parent_type, parent_id from resource_hierarchy`);
		for (const e of edges) {
			tuples.push(
				this.core.fga.hierarchyTuple({
					childType: e.child_type,
					childId: e.child_id,
					parentType: e.parent_type,
					parentId: e.parent_id,
				}),
			);
		}

		await this.deleteTuples(stale);
		await this.writeTuples(tuples);
	}
}
