// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The privilege ceiling for delegation: a principal may only confer capabilities it itself
// holds. Shared by grants.ts (granting a role/permission) AND roles.ts (authoring a role's key
// set) so the ceiling can't be circumvented by mutating a role after granting it — otherwise an
// admin could create an empty role, self-grant it (vacuously within the ceiling), then rewrite it
// to include billing/owner permissions the admin lacks. Lives in lib/ (not a "use server" file) so
// both action modules can import it without Next.js treating it as a server action.

import { getPdp } from "@/lib/authz";
import {
	isPermissionKey,
	type PermissionDef,
	type PermissionKey,
	PERMISSIONS,
} from "@/lib/authz/registry";
import { PostgresRbacPDP } from "@/lib/authz/postgres-rbac-pdp";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import { ceilingDecision } from "@/lib/authz/scope-ceiling";
import type { Actor } from "@/lib/authz/types";

const PERMISSION_BY_KEY: ReadonlyMap<PermissionKey, PermissionDef> = new Map(
	PERMISSIONS.map((p): [PermissionKey, PermissionDef] => [p.key, p]),
);

/**
 * True iff `actor` effectively holds EVERY given permission key AS AN ORG-WIDE capability — the
 * ceiling test for delegation. Keys absent from the registry grant no capability and are skipped;
 * an empty set is trivially within the ceiling. Checked at org scope (no resource id) deliberately:
 * to confer a capability you must hold it org-wide. The only callers (owner/admin, who hold
 * `member:manage_members`) hold their roles org-wide, so this never over-denies a legitimate grantor.
 */
export async function actorHoldsAllKeys(
	actor: Actor,
	keys: readonly string[],
): Promise<boolean> {
	const pdp = getPdp();
	for (const key of keys) {
		if (!isPermissionKey(key)) continue; // not a real permission → grants no capability
		const def = PERMISSION_BY_KEY.get(key);
		if (!def) continue;
		const decision = await pdp.can(actor, def.action, { type: def.resource });
		if (!decision.allowed) return false;
	}
	return true;
}

/**
 * True iff `actor` may grant the given role or single permission — its full expanded key set is
 * within the actor's own ceiling ({@link actorHoldsAllKeys}). Stops an admin (holds
 * `member:manage_members` but not billing) from granting the OWNER role, or any permission it lacks.
 */
export async function actorCanGrant(
	actor: Actor,
	roleId: string | null,
	permissionKey: string | null,
): Promise<boolean> {
	const keys = roleId
		? await rolePermissionKeys(roleId)
		: permissionKey
			? [permissionKey]
			: [];
	return actorHoldsAllKeys(actor, keys);
}

/**
 * {@link actorHoldsAllKeys} measured WITHOUT the grant rows `excludedGrantIds` — the ceiling for a
 * write that removes them and so gives back what they excluded (revoking a deny grant, deleting or
 * shrinking a role deny grants use). Asking the live PDP would count the very deny being removed
 * against its remover: deny always wins, so a member denied a key could never take that deny back
 * even when everything else they hold grants it.
 *
 * A key the live PDP allows is held. Any other key is held only if the stored grants (Postgres, the
 * authoritative copy, through {@link PostgresRbacPDP.canWithout}) allow it once the excluded rows are
 * left out. Nothing else is left out, so another deny of the same key still counts, and the actor's
 * credential scope ceiling (lib/authz/scope-ceiling.ts) holds the stored answer as it holds the live
 * one.
 */
export async function actorHoldsAllKeysWithout(
	actor: Actor,
	keys: readonly string[],
	excludedGrantIds: readonly string[],
): Promise<boolean> {
	if (excludedGrantIds.length === 0) return actorHoldsAllKeys(actor, keys);
	const pdp = getPdp();
	const stored = new PostgresRbacPDP();
	for (const key of keys) {
		if (!isPermissionKey(key)) continue;
		const def = PERMISSION_BY_KEY.get(key);
		if (!def) continue;
		if ((await pdp.can(actor, def.action, { type: def.resource })).allowed) continue;
		if (!(await ceilingDecision(actor, def.action, { type: def.resource })).allowed) return false;
		const without = await stored.canWithout(actor, def.action, { type: def.resource }, excludedGrantIds);
		if (!without.allowed) return false;
	}
	return true;
}

/**
 * Whether every key in `keys` is inside `actor`'s credential scope ceiling (lib/authz/scope-ceiling.ts)
 * — the limit an owner's exemption from the deny and restore ceilings still answers to, so a narrowed
 * owner credential cannot deny or give back a key outside its scopes.
 */
export async function keysWithinScopeCeiling(actor: Actor, keys: readonly string[]): Promise<boolean> {
	for (const key of keys) {
		if (!isPermissionKey(key)) continue;
		const def = PERMISSION_BY_KEY.get(key);
		if (!def) continue;
		if (!(await ceilingDecision(actor, def.action, { type: def.resource })).allowed) return false;
	}
	return true;
}
