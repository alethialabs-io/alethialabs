// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one authoring path for an organization's custom roles. The console action
// (app/server/actions/roles.ts) and the CLI routes (app/api/cli/roles/**) both call it, so a role
// written from either surface goes through the same steps:
//
//   1. the `customRoles` entitlement (defence in depth: the port decides it again inside ee/), and
//      the ee/ custom roles port that performs the write, reached through `getCustomRolesPort`;
//   2. the permission registry the keys are filtered to, and the privilege ceiling, enforced here
//      before the port is called and handed to the port as well;
//   3. the port call;
//   4. the tuple resync (on a rewrite), and the alert and Activity records.
//
// The `manage_members` PDP check is NOT here: each surface makes it with its own guard
// (`authorizeQuiet` for the action, `authorizeCli` for the routes) and passes the resolved actor in.
// Refusals are thrown as `ActionRefusal` (entitlement, not-found) and `ForbiddenError` (ceiling);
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
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import { getEntitlements } from "@/lib/authz/entitlements";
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

/**
 * The port for `actor`'s writes, once the org holds the `customRoles` entitlement. With no ee/
 * loaded there is no port, and the answer is the same `entitlement` refusal as an unentitled org.
 */
function portFor(actor: Actor): CustomRolesPort {
	if (!getEntitlements(actor).customRoles) {
		throw new ActionRefusal("entitlement", CUSTOM_ROLES_UPSELL, "customRoles");
	}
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
	const port = portFor(actor);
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

/** Rewrites one of `actor`'s org's custom roles (name, description, whole key set). */
export async function rewriteCustomRole(
	actor: Actor,
	roleId: string,
	fields: CustomRoleFields,
): Promise<StoredCustomRole> {
	const port = portFor(actor);
	// A role is a MUTABLE bundle, so the ceiling applies to a rewrite exactly as to authoring.
	// Checked in core before the role is looked up; the port checks it again, then answers
	// not-found for anything but one of this org's roles that is not built in.
	await enforceCeiling(actor, fields.permissionKeys, EDITOR_CEILING_REASON);
	const updated = unwrap(
		await port.update(
			{
				organizationId: actor.orgId,
				roleId,
				name: fields.name,
				description: fields.description,
				permissionKeys: fields.permissionKeys,
			},
			portContext(actor, EDITOR_CEILING_REASON),
		),
	);
	// Re-expand every grant on this role so its tuples reflect the new permissions.
	void getTupleSync()
		.resyncRole(roleId)
		.catch((err: unknown) => log.error("[authz] role resync failed", { err, role_id: roleId }));

	emitAlertEventSafe(actor.orgId, "authz.role.edit", {
		title: `Role permissions changed: ${fields.name}`,
		severity: "warning",
		actor_id: actor.userId,
		action: "edit",
		resource_type: "role",
		resource_id: roleId,
	});
	recordActivity(actor, "edit", { type: "role", id: roleId });
	return updated;
}

/**
 * Deletes one of `actor`'s org's custom roles. Grants referencing the role cascade-delete (FK);
 * their tuples reconcile on the next backfill. The port deletes only this org's roles that are not
 * built in, and answers a null name when there was no such role.
 */
export async function removeCustomRole(actor: Actor, roleId: string): Promise<{ name: string | null }> {
	const port = portFor(actor);
	const gone = unwrap(await port.delete({ organizationId: actor.orgId, roleId }));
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
