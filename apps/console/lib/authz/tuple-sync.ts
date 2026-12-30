// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The dual-write seam: Postgres stays the source of truth; every grant/edge/team
// mutation also mirrors to OpenFGA tuples. Core default is a no-op (community runs
// PostgresRbacPDP, no OpenFGA); the ee/ FgaTupleSync writes to the FGA store. Callers
// (grants.ts, the hierarchy-edge inserts, team hooks, instrumentation) go through
// getTupleSync() and never import ee/. Postgres is authoritative. Most writes are
// best-effort at the call sites; a grant revoke, a new deny and a role losing permissions await their
// tuple write and answer `propagating` when it fails (lib/authz/grant-revoke.ts), because a tuple
// left behind is access left behind. Each of those writes is also recorded, in its own transaction,
// in the durable repair queue (`authz_tuple_repair`, lib/authz/tuple-repair.ts), which the reconcile
// loop drains until the store matches. backfill() runs at boot and writes every row's tuples (and
// deletes those of rows the org-binding check refuses). Tuples no row produces are only removed by
// the measured orphan sweep (lib/authz/orphan-tuple-sweep.ts), which an operator switches on.

import type { GrantScope } from "@/lib/authz/fga-tuples";
import { getEnterprise } from "@/lib/enterprise";
import { log } from "@/lib/observability/log";

export interface HierarchyEdge {
	childType: string;
	childId: string;
	parentType: string;
	parentId: string;
}

/**
 * A grant row to mirror: its typed scope (`GrantScope`, a discriminated union — an org-wide grant
 * has no `resourceId`, a scoped one has a `ScopableType` and a non-null id) plus what it grants.
 *
 * It used to restate the scope as `resourceType: string; resourceId: string | null` with its own
 * "null ⇒ org-wide" contract, which omitted fga-tuples.ts's `"org" ⇒ org-wide` clause — two
 * contracts for one pair of columns (#4582). It now reuses `GrantScope`, so there is one. A
 * request reaches it through `parseGrantResource`; a stored row through `grantScopeFromRow`.
 */
export type ScopedGrant = GrantScope & {
	/** A role bundle XOR a single permission key. */
	roleId: string | null;
	permissionKey: string | null;
	/**
	 * For a REMOVAL, the keys the grant's role held, when the caller read them before they could be
	 * gone (a role delete cascades its `role_permission` rows). The writer deletes only tuples the
	 * removed grant expanded to; left out, it reads the role's keys itself.
	 */
	permissionKeys?: readonly string[];
};

/** What one orphan sweep pass found and did. */
export type OrphanSweepResult = {
	/** Grant tuples no current grant row produces. */
	candidates: number;
	/** How many of them were deleted (0 on a dry run). */
	deleted: number;
	/** Whether the cap stopped the pass before every candidate was looked at. */
	capped: boolean;
};

export interface TupleSync {
	/** Set a member's org-wide capabilities to `role`'s permissions (replace prior). */
	syncMemberGrant(orgId: string, userId: string, role: string): Promise<void>;
	/** Remove all of a member's tuples in the org. */
	revokeMemberGrant(orgId: string, userId: string): Promise<void>;
	/** Write a per-resource grant's permission tuples (replace prior for this grant). */
	syncScopedGrant(grant: ScopedGrant): Promise<void>;
	removeScopedGrant(grant: ScopedGrant): Promise<void>;
	syncHierarchyEdge(edge: HierarchyEdge): Promise<void>;
	removeHierarchyEdge(edge: HierarchyEdge): Promise<void>;
	syncTeamMember(teamId: string, userId: string): Promise<void>;
	removeTeamMember(teamId: string, userId: string): Promise<void>;
	/**
	 * Re-expand every grant referencing a role (after its permissions changed). `removedKeys` are the
	 * keys taken out of the role: only their tuples are deleted.
	 */
	resyncRole(roleId: string, removedKeys?: readonly string[]): Promise<void>;
	/** Write the model + backfill all tuples from Postgres (idempotent). */
	backfill(): Promise<void>;
	/**
	 * Counts (`dryRun`) or deletes, at most `cap` of them, the grant tuples no grant row produces,
	 * re-reading the subject's rows immediately before each delete (lib/authz/orphan-tuple-sweep.ts).
	 */
	sweepOrphanTuples(opts: { dryRun: boolean; cap: number }): Promise<OrphanSweepResult>;
}

const NOOP: TupleSync = {
	async syncMemberGrant() {},
	async revokeMemberGrant() {},
	async syncScopedGrant() {},
	async removeScopedGrant() {},
	async syncHierarchyEdge() {},
	async removeHierarchyEdge() {},
	async syncTeamMember() {},
	async removeTeamMember() {},
	async resyncRole() {},
	async backfill() {},
	async sweepOrphanTuples() {
		return { candidates: 0, deleted: 0, capped: false };
	},
};

/** The active tuple-sync writer — ee's FgaTupleSync when present, else a no-op. */
export function getTupleSync(): TupleSync {
	return getEnterprise()?.tupleSync ?? NOOP;
}

/** Fire-and-forget mirror of a hierarchy edge (Postgres stays authoritative). */
export function mirrorHierarchyEdge(
	childType: string,
	childId: string,
	parentType: string,
	parentId: string,
): void {
	void getTupleSync()
		.syncHierarchyEdge({ childType, childId, parentType, parentId })
		.catch((err) => log.error("[authz] edge tuple sync failed", { err }));
}
