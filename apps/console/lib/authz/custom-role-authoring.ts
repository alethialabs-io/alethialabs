// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one write path for an organization's custom roles. The console action
// (app/server/actions/roles.ts) and the CLI routes (app/api/cli/roles/**) both call it, so a role
// written from either surface goes through the same steps:
//
//   1. the classification of the write (lib/authz/access-write.ts): authoring a role, or a rewrite
//      that adds a permission or renames it, WIDENS access; a rewrite that only removes permissions,
//      and deleting a role, NARROW it — or RESTORE access when deny grants use the role, because each
//      of those denies then stops excluding what the write removes;
//   2. for a widening write, the `customRoles` entitlement (defence in depth: the port decides it
//      again inside ee/) and the ee/ custom roles port that performs it, reached through
//      `getCustomRolesPort`; any other write needs neither and is performed by core
//      (lib/authz/custom-role-store.ts), so it works on any plan and with no ee/ loaded;
//   3. the permission registry the keys are filtered to, and the privilege ceilings, enforced here
//      before any write: on the keys the role keeps (handed to the port as well), on the keys a role
//      used by deny grants gives back, and the target rules for keys added to such a role
//      (lib/authz/access-guards.ts);
//   4. the tuple removal of every key a rewrite or a delete takes away, awaited and answered as
//      `propagating` when it failed (it is also queued durably, lib/authz/tuple-repair.ts); the resync
//      of keys a rewrite adds; and the alert and Activity records.
//
// The `manage_members` PDP check is NOT here: each surface makes it with its own guard
// (`authorizeQuiet` for the action, `authorizeCli` for the routes) and passes the resolved actor in.
// Refusals are thrown as `ActionRefusal` (entitlement, not-found, and the target rules as a
// `conflict` carrying their code) and `ForbiddenError` (the ceiling on the keys a role holds);
// the action answers them as its `ActionResult`, the CLI routes as HTTP statuses.
//
// This is deliberately not a "use server" module: every export of one is a callable endpoint, and
// these functions take an already-authorized actor.

import type {
	CustomRolesPort,
	CustomRolesPortContext,
	PortResult,
	StoredCustomRole,
} from "@alethia/enterprise-api";
import { ActionRefusal } from "@/lib/actions/result";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { recordActivity } from "@/lib/authz/activity";
import { accessGuardRefusal, denyGrantsUsingRole, restoreRefusal, roleWidenRefusal } from "@/lib/authz/access-guards";
import {
	type AccessWrite,
	accessWriteDirection,
	accessWriteRestoredKeys,
	assertAccessWriteEntitled,
} from "@/lib/authz/access-write";
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import {
	deleteCustomRole,
	readCustomRole,
	removeCustomRolePermissions,
	removeRoleKeysAccess,
} from "@/lib/authz/custom-role-store";
import type { RevokeState } from "@/lib/authz/grant-revoke";
import { PERMISSIONS } from "@/lib/authz/registry";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import type { Actor } from "@/lib/authz/types";
import { ForbiddenError } from "@/lib/authz/types";
import { getCustomRolesPort } from "@/lib/enterprise";
import { log } from "@/lib/observability/log";

/** Every registered permission key: the set a custom role's keys are filtered to. */
const VALID_KEYS: ReadonlySet<string> = new Set(PERMISSIONS.map((p) => p.key));

/** The refusal an org without the `customRoles` entitlement is given, and the one with no port. */
const CUSTOM_ROLES_UPSELL = "Custom roles require an Enterprise license.";

/** The ceiling's reason when a new role names a key its author does not hold. */
export const AUTHOR_CEILING_REASON = "role_exceeds_author_privilege";

/** The ceiling's reason when a rewrite names a key its editor does not hold. */
export const EDITOR_CEILING_REASON = "role_exceeds_editor_privilege";

/** A custom role's editable fields, as either surface received them. */
export interface CustomRoleFields {
	name: string;
	description?: string;
	permissionKeys: readonly string[];
}

/** The refusal for a rewrite of a role the organization has no custom copy of. */
const ROLE_NOT_FOUND = "Role not found.";

/**
 * The port for `actor`'s widening `write`, once the org holds the `customRoles` entitlement. With no
 * ee/ loaded there is no port, and the answer is the same `entitlement` refusal as an unentitled org.
 */
function portFor(actor: Actor, write: AccessWrite): CustomRolesPort {
	assertAccessWriteEntitled(actor, write, CUSTOM_ROLES_UPSELL);
	const port = getCustomRolesPort();
	if (!port) throw new ActionRefusal("entitlement", CUSTOM_ROLES_UPSELL, "customRoles");
	return port;
}

/**
 * What the port needs from core for one write by `actor`: the registry's keys, and the privilege
 * ceiling — a role may never contain a permission its author doesn't hold. `reason` is the
 * denial's reason, which differs between authoring and editing.
 */
function portContext(actor: Actor, reason: string): CustomRolesPortContext {
	return {
		knownPermissionKeys: VALID_KEYS,
		assertWithinCeiling: async (keys) => {
			if (!(await actorHoldsAllKeys(actor, keys))) {
				throw new ForbiddenError("manage_members", { type: "member" }, reason);
			}
		},
	};
}

/** Keep only known, de-duplicated permission keys: the registry's filter, applied in core. */
function sanitize(keys: readonly string[]): string[] {
	return [...new Set(keys.filter((k) => VALID_KEYS.has(k)))];
}

/**
 * The privilege ceiling, enforced in core before the port is called: a safety invariant does not
 * depend on the engine remembering to apply it. The port applies it again through
 * {@link portContext} as defence in depth.
 */
async function enforceCeiling(actor: Actor, permissionKeys: readonly string[], reason: string): Promise<void> {
	if (!(await actorHoldsAllKeys(actor, sanitize(permissionKeys)))) {
		throw new ForbiddenError("manage_members", { type: "member" }, reason);
	}
}

/** The value of a port result, or the port's refusal thrown as an `ActionRefusal`. */
function unwrap<T>(result: PortResult<T>): T {
	if (result.ok) return result.value;
	const { refusal } = result;
	if (refusal.reason === "not-found") throw new ActionRefusal("not-found", refusal.message);
	throw new ActionRefusal("entitlement", refusal.message, refusal.capability);
}

/** Creates a custom role in `actor`'s org, through the entitlement, the ceiling and the port. */
export async function authorCustomRole(actor: Actor, fields: CustomRoleFields): Promise<StoredCustomRole> {
	const port = portFor(actor, { kind: "role.create" });
	await enforceCeiling(actor, fields.permissionKeys, AUTHOR_CEILING_REASON);
	const created = unwrap(
		await port.create(
			{
				organizationId: actor.orgId,
				name: fields.name,
				description: fields.description,
				permissionKeys: fields.permissionKeys,
			},
			portContext(actor, AUTHOR_CEILING_REASON),
		),
	);
	emitAlertEventSafe(actor.orgId, "authz.role.create", {
		title: `Role created: ${created.name}`,
		severity: "info",
		actor_id: actor.userId,
		action: "create",
		resource_type: "role",
		resource_id: created.id,
	});
	recordActivity(actor, "create", { type: "role", id: created.id });
	return created;
}

/**
 * Rewrites one of `actor`'s org's custom roles (name, description, whole key set). A rewrite that
 * only removes permissions does not need the `customRoles` feature: core performs it on any plan.
 * Anything else — a key the role does not hold, a new name or description — is authoring and goes
 * through the port, which needs the feature; a key it adds to a role that deny grants use is also held
 * to the target rules. Whatever the direction, the editor's ceiling applies to the keys the role keeps,
 * and, when deny grants use the role, to the keys it gives back by removing them from those denies.
 * The tuples of the keys a rewrite removes are removed before it answers; `state` is `propagating`
 * when that has not finished.
 */
export async function rewriteCustomRole(
	actor: Actor,
	roleId: string,
	fields: CustomRoleFields,
): Promise<{ role: StoredCustomRole; state: RevokeState }> {
	const stored = await readCustomRole(actor.orgId, roleId);
	if (!stored) throw new ActionRefusal("not-found", ROLE_NOT_FOUND);
	const keys = sanitize(fields.permissionKeys);
	const denies = await denyGrantsUsingRole(actor.orgId, roleId);
	const write: AccessWrite = {
		kind: "role.update",
		stored,
		next: { name: fields.name, description: fields.description, permissionKeys: keys },
		deniedBy: denies.length,
	};
	const direction = accessWriteDirection(write);
	// What the role's deny grants stop excluding. A widening rewrite can give keys back too (a key
	// swapped for another), so this is read from the key sets, not only for the `restore` direction.
	const removed = stored.permissionKeys.filter((key) => !keys.includes(key));
	if (write.deniedBy > 0) {
		const refused = await restoreRefusal(
			actor,
			removed,
			denies,
		);
		if (refused !== null) throw accessGuardRefusal(refused);
	}
	let updated: StoredCustomRole;
	if (direction !== "widen") {
		// The ceiling still holds: a role keeps no key its editor could not have given it.
		await enforceCeiling(actor, keys, EDITOR_CEILING_REASON);
		await removeCustomRolePermissions(actor.orgId, roleId, keys);
		updated = { id: roleId, name: stored.name, description: stored.description, permissionKeys: keys };
	} else {
		const port = portFor(actor, write);
		// A role is a MUTABLE bundle, so the ceiling applies to a rewrite exactly as to authoring.
		// Checked in core before the port is called; the port checks it again, then answers not-found
		// for anything but one of this org's roles that is not built in.
		await enforceCeiling(actor, fields.permissionKeys, EDITOR_CEILING_REASON);
		const added = keys.filter((key) => !stored.permissionKeys.includes(key));
		const targetRefused = await roleWidenRefusal(actor, roleId, added);
		if (targetRefused !== null) throw accessGuardRefusal(targetRefused);
		updated = unwrap(
			await port.update(
				{
					organizationId: actor.orgId,
					roleId,
					name: fields.name,
					// Left out (the CLI sends none), the description stays as it is rather than cleared.
					description: fields.description ?? stored.description ?? undefined,
					permissionKeys: fields.permissionKeys,
				},
				portContext(actor, EDITOR_CEILING_REASON),
			),
		);
	}
	// The keys the role lost: their tuples are removed before answering, because a tuple left behind is
	// access left behind (and a deny's tuple left behind is the deny's exclusion, still on). Each grant's
	// reconcile also writes what its rows now need, so the keys added beside them are written too.
	const state = await removeRoleKeysAccess(actor.orgId, roleId, removed);
	// Keys only added: a missing allow fails closed, so their resync stays in the background.
	if (removed.length === 0) {
		void getTupleSync()
			.resyncRole(roleId)
			.catch((err: unknown) => log.error("[authz] role resync failed", { err, role_id: roleId }));
	}

	emitAlertEventSafe(actor.orgId, "authz.role.edit", {
		title: `Role permissions changed: ${updated.name}`,
		severity: "warning",
		actor_id: actor.userId,
		action: "edit",
		resource_type: "role",
		resource_id: roleId,
	});
	recordActivity(actor, "edit", { type: "role", id: roleId });
	return { role: updated, state };
}

/**
 * Deletes one of `actor`'s org's custom roles, on any plan, in core (lib/authz/custom-role-store.ts):
 * only this org's roles that are not built in are deleted, the grants assigning the role cascade (FK)
 * and their tuples are removed, and a null name answers that there was no such role. When deny grants
 * use the role, deleting it gives back what they excluded, so the caller must hold every key the role
 * holds, measured without those deny grants, and never when one of them reaches the caller (a
 * `conflict`, `restore_exceeds_privilege`); an owner acting for themselves always may. `state` is `propagating` while a tuple removal is
 * still being retried.
 */
export async function removeCustomRole(
	actor: Actor,
	roleId: string,
): Promise<{ name: string | null; state: RevokeState }> {
	const stored = await readCustomRole(actor.orgId, roleId);
	if (stored) {
		const denies = await denyGrantsUsingRole(actor.orgId, roleId);
		const write: AccessWrite = { kind: "role.delete", stored, deniedBy: denies.length };
		assertAccessWriteEntitled(actor, write, CUSTOM_ROLES_UPSELL);
		const refused = await restoreRefusal(
			actor,
			accessWriteRestoredKeys(write),
			denies,
		);
		if (refused !== null) throw accessGuardRefusal(refused);
	}
	const gone = await deleteCustomRole(actor.orgId, roleId);
	emitAlertEventSafe(actor.orgId, "authz.role.delete", {
		title: "Role deleted",
		severity: "warning",
		actor_id: actor.userId,
		action: "delete",
		resource_type: "role",
		resource_id: roleId,
	});
	// The row is gone, so its name is passed rather than looked up (#6735).
	recordActivity(actor, "destroy", { type: "role", id: roleId }, { resourceName: gone.name });
	return gone;
}
