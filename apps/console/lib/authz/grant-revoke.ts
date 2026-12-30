// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Revoking one of an organization's grants, shared by the console's `revokeGrant` action and the
// CLI's `DELETE /api/cli/grants/:id`, so both apply the same rules and report the same outcome.
//
// A revoke is not reported as done while its access may remain. Postgres is the source of truth, but
// where OpenFGA is the decision point (ee builds), the grant's tuples ARE the access, so removing them
// is part of the revoke: it is awaited, and when it fails the answer is `propagating`, not `revoked`.
// The row is already gone by then and cannot be put back, so the removal is retried in this process
// (`retrySync`), and an alert is raised. That retry is not a durable queue: should the process stop
// first, the tuples stay until someone repairs them — `backfill()` at boot writes every row's tuples
// but does NOT delete a tuple merely because no row produces it. A repair queue that survives a
// restart (a migration) is the follow-up.

import { and, eq } from "drizzle-orm";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { type AccessGuardCode, grantRevokeRefusal } from "@/lib/authz/access-guards";
import { accessWriteLacksFeature } from "@/lib/authz/access-write";
import { recordActivity } from "@/lib/authz/activity";
import { grantScopeFromRow } from "@/lib/authz/fga-tuples";
import { getTupleSync, type ScopedGrant } from "@/lib/authz/tuple-sync";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { grants } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** Whether a revoke's access is gone everywhere (`revoked`) or its removal is still being retried. */
export type RevokeState = "revoked" | "propagating";

/** What a revoke came to. */
export type RevokeOutcome =
	| { kind: "done"; state: RevokeState }
	/** No grant of the actor's org has that id (another org's, or already gone): nothing happened. */
	| { kind: "absent" }
	| { kind: "lacks-feature" }
	| { kind: "refused"; code: AccessGuardCode };

/** The delays, in milliseconds, between the in-process retries of a failed tuple removal. */
export const REMOVAL_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

/** Whether a new deny grant is enforced everywhere (`applied`) or its tuple write is still being retried. */
export type GrantApplyState = "applied" | "propagating";

/** Retries `attemptSync` after each delay in turn until one attempt succeeds; logs each failure. */
function retrySync(
	attemptSync: () => Promise<void>,
	context: Record<string, unknown>,
	gaveUp: string,
	attempt = 0,
): void {
	const delay = REMOVAL_RETRY_DELAYS_MS[attempt];
	if (delay === undefined) {
		log.error(gaveUp, context);
		return;
	}
	const timer = setTimeout(() => {
		attemptSync().catch((err: unknown) => {
			log.error("[authz] grant tuple sync retry failed", { ...context, err, attempt: attempt + 1 });
			retrySync(attemptSync, context, gaveUp, attempt + 1);
		});
	}, delay);
	timer.unref?.();
}

/**
 * Writes a new DENY grant's PDP tuples and answers whether that finished. A deny stored but not in the
 * tuple store is shown as added while it excludes nothing — the failure in the open direction — so it
 * is awaited like a revoke: on a failure it answers `propagating`, schedules the retries and records a
 * security event. Boot `backfill` also writes it, should the process stop first.
 */
export async function applyDenyAccess(orgId: string, grant: ScopedGrant): Promise<GrantApplyState> {
	const apply = () => getTupleSync().syncScopedGrant(grant);
	try {
		await apply();
		return "applied";
	} catch (err: unknown) {
		const context = { org_id: orgId, principal_id: grant.principalId, role_id: grant.roleId };
		log.error("[authz] deny tuple write failed; retrying", { ...context, err });
		emitAlertEventSafe(orgId, "authz.grant.assign", {
			title: "Deny added; enforcing it is being retried",
			severity: "warning",
			action: "assign",
			resource_type: "grant",
		});
		retrySync(apply, context, "[authz] deny tuple write gave up; the next boot backfill writes it");
		return "propagating";
	}
}

/**
 * Removes `grant`'s PDP tuples and answers whether that finished. On a failure it answers
 * `propagating`, schedules the retries and records a security event naming the org, so an operator
 * sees a revoke whose access is not yet gone.
 */
export async function removeGrantAccess(orgId: string, grant: ScopedGrant): Promise<RevokeState> {
	const removal = () => getTupleSync().removeScopedGrant(grant);
	try {
		await removal();
		return "revoked";
	} catch (err: unknown) {
		const context = { org_id: orgId, principal_id: grant.principalId, role_id: grant.roleId };
		log.error("[authz] grant tuple removal failed; retrying", { ...context, err });
		emitAlertEventSafe(orgId, "authz.grant.revoke", {
			title: "Grant revoked; removing its access is being retried",
			severity: "warning",
			action: "revoke",
			resource_type: "grant",
		});
		retrySync(removal, context, "[authz] grant tuple removal gave up; its tuples stay until repaired");
		return "propagating";
	}
}

/** A stored grant row narrowed to the `ScopedGrant` its tuples were written from, or null (none). */
export function scopedGrantOfRow(g: typeof grants.$inferSelect): ScopedGrant | null {
	const scope = grantScopeFromRow({
		orgId: g.org_id,
		principalType: g.principal_type === "team" ? "team" : "user",
		principalId: g.principal_id,
		effect: g.effect === "deny" ? "deny" : "allow",
		resourceType: g.resource_type,
		resourceId: g.resource_id,
	});
	return scope === null ? null : { ...scope, roleId: g.role_id, permissionKey: g.permission_key };
}

/**
 * Revokes grant `id` of `actor`'s org: reads it (bounded to the org), refuses what the target rules
 * refuse (lib/authz/access-guards.ts — the member's role grant, a deny above the actor's ceiling
 * measured without it, an owner's grant by a non-owner), deletes the row, removes its tuples, and records the security event
 * and the Activity entry. The caller has made its `member:manage_members` check.
 */
export async function revokeOrgGrant(actor: Actor, id: string): Promise<RevokeOutcome> {
	const db = getServiceDb();
	const [g] = await db
		.select()
		.from(grants)
		.where(and(eq(grants.id, id), eq(grants.org_id, actor.orgId)))
		.limit(1);
	if (!g) return { kind: "absent" };
	const effect = g.effect === "deny" ? "deny" : "allow";
	if (accessWriteLacksFeature(actor, { kind: "grant.revoke", effect })) return { kind: "lacks-feature" };
	const refused = await grantRevokeRefusal(actor, {
		id: g.id,
		principalType: g.principal_type,
		principalId: g.principal_id,
		effect: g.effect,
		roleId: g.role_id,
		permissionKey: g.permission_key,
		resourceType: g.resource_type,
		resourceId: g.resource_id,
	});
	if (refused !== null) return { kind: "refused", code: refused };

	await db.delete(grants).where(and(eq(grants.id, id), eq(grants.org_id, actor.orgId)));

	// A null scope is an ALLOW row that confers nothing (the #4584 ruling, via `targetForEffect`): it
	// has no tuples, so there is nothing to remove.
	const scoped = scopedGrantOfRow(g);
	const state = scoped === null ? "revoked" : await removeGrantAccess(actor.orgId, scoped);

	emitAlertEventSafe(actor.orgId, "authz.grant.revoke", {
		title: `Grant revoked: ${g.effect} ${g.permission_key ?? "role"} on ${g.resource_type}`,
		severity: "warning",
		actor_id: actor.userId,
		action: "revoke",
		resource_type: g.resource_type,
		resource_id: g.resource_id ?? undefined,
	});
	recordActivity(actor, "revoke", { type: "grant", id });
	return { kind: "done", state };
}
