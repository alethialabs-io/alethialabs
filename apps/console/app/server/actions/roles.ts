"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WRITES ONLY (ADR 0005 D1/D4, #6129). The role reads (the catalog, the custom-role list) moved to
// `lib/rpc/procedures/members.ts` and are served over GET; every export here is a `defineAction`
// returning `ActionResult<T>`. The row types stay here: the procedures and the page shape with them.
//
// Authoring a custom role is the paid capability, so the writes are performed by the ee/ custom
// roles port (`CustomRolesPort`, reached through `getCustomRolesPort` in lib/enterprise.ts), whose
// every operation decides the `customRoles` entitlement inside the ee/ engine. What stays here is
// core's: the `manage_members` PDP check, the permission registry the keys are filtered to, the
// privilege ceiling (enforced here before the port is called, and handed to the port as well), the
// tuple resync, and the alert and Activity records. Evaluating a role that
// exists is the PDP's and is not touched by any of this.

import type { CustomRolesPort, CustomRolesPortContext, PortResult } from "@alethia/enterprise-api";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { recordActivity } from "@/lib/authz/activity";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { actorHoldsAllKeys } from "@/lib/authz/ceiling";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { type PermissionDef, PERMISSIONS } from "@/lib/authz/registry";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import type { Actor } from "@/lib/authz/types";
import { ForbiddenError } from "@/lib/authz/types";
import { getCustomRolesPort } from "@/lib/enterprise";
import { log } from "@/lib/observability/log";

export interface CustomRole {
	id: string;
	name: string;
	description: string | null;
	permissionKeys: string[];
}

/** A role (built-in or custom) shaped for the Roles surface. */
export interface RoleRow {
	id: string;
	name: string;
	description: string | null;
	builtin: boolean;
	permissionKeys: string[];
	/** Distinct user principals granted this role in the active org (drives the delete dialog). */
	grantCount: number;
}

/** Everything the Roles page needs that isn't the searchable custom-role list. */
export interface RolesBootstrap {
	builtin: RoleRow[];
	permissions: PermissionDef[];
	/** Enterprise entitlement — authoring custom roles. */
	customRoles: boolean;
	/** Non-throwing PDP check — drives whether create/edit/delete affordances are enabled. */
	canManage: boolean;
}

/** Every registered permission key: the set a custom role's keys are filtered to. */
const VALID_KEYS: ReadonlySet<string> = new Set(PERMISSIONS.map((p) => p.key));

/** The refusal an org without the `customRoles` entitlement is given, and the one with no port. */
const CUSTOM_ROLES_UPSELL = "Custom roles require an Enterprise license.";

/**
 * Gate for authoring custom roles. Enforces `member:manage_members` via the PDP FIRST — these are
 * `"use server"` actions imported by a client component, so without a PDP check any org member could
 * POST createRole/updateRole/deleteRole directly and rewrite (or destroy) the org's roles, including
 * self-granting every permission by rewriting a role's key set. THEN the Enterprise (customRoles)
 * entitlement, and the port that performs the write: with no ee/ loaded there is none, and the
 * answer is the same `entitlement` refusal. The entitlement check here is defence in depth and
 * answers the upsell early; the port decides it again inside ee/. Uses `authorizeQuiet` (can(), not
 * enforce()) because each mutation already records its own governance Activity + alert event;
 * enforce() would double-write. Mirrors grants.ts / the CLI grants route. Returns the resolved actor
 * and the port.
 */
async function requireCustomRoles(): Promise<{ actor: Actor; port: CustomRolesPort }> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!getEntitlements(actor).customRoles) {
		throw new ActionRefusal("entitlement", CUSTOM_ROLES_UPSELL, "customRoles");
	}
	const port = getCustomRolesPort();
	if (!port) throw new ActionRefusal("entitlement", CUSTOM_ROLES_UPSELL, "customRoles");
	return { actor, port };
}

/**
 * What the port needs from core for one write by `actor`: the registry's keys, and the privilege
 * ceiling — a role may never contain a permission its author doesn't hold, else an admin could
 * author (or, via updateRole, rewrite) a role to include billing/owner and escalate. `reason` is the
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

/** The value of a port result, or the port's refusal thrown as the action's. */
function unwrap<T>(result: PortResult<T>): T {
	if (result.ok) return result.value;
	const { refusal } = result;
	if (refusal.reason === "not-found") throw new ActionRefusal("not-found", refusal.message);
	throw new ActionRefusal("entitlement", refusal.message, refusal.capability);
}

/**
 * A role's editable fields as they arrive over the wire. The shape is checked here; the permission
 * keys are then filtered against the registry by the port, so an unknown key never reaches the
 * database.
 */
const roleFields = {
	name: z.string().trim().min(1, "Name your role").max(120),
	permissionKeys: z.array(z.string().max(200)).max(500),
	description: z.string().max(500).optional(),
};

const createRoleInput = z.object(roleFields);
const updateRoleInput = z.object({ id: z.string().uuid(), ...roleFields });
const deleteRoleInput = z.object({ id: z.string().uuid() });

/** Creates a custom role in the addressed org. Gated by {@link requireCustomRoles} and the ceiling. */
export async function createRole(
	raw: z.input<typeof createRoleInput>,
): Promise<ActionResult<CustomRole>> {
	return defineAction({
		input: createRoleInput,
		run: ({ input }) => insertRole(input.name, input.permissionKeys, input.description),
	})(raw);
}

/** The body of {@link createRole}, on validated input. */
async function insertRole(
	name: string,
	permissionKeys: string[],
	description?: string,
): Promise<CustomRole> {
	const { actor, port } = await requireCustomRoles();
	await enforceCeiling(actor, permissionKeys, "role_exceeds_author_privilege");
	const created = unwrap(
		await port.create(
			{ organizationId: actor.orgId, name, description, permissionKeys },
			portContext(actor, "role_exceeds_author_privilege"),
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
	return {
		id: created.id,
		name: created.name,
		description: created.description,
		permissionKeys: created.permissionKeys,
	};
}

/** Rewrites one of the addressed org's custom roles. Gated like {@link createRole}. */
export async function updateRole(
	raw: z.input<typeof updateRoleInput>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: updateRoleInput,
		run: async ({ input }) => {
			await rewriteRole(input.id, input.name, input.permissionKeys, input.description);
			return { id: input.id };
		},
	})(raw);
}

/** The body of {@link updateRole}, on validated input. */
async function rewriteRole(
	id: string,
	name: string,
	permissionKeys: string[],
	description?: string,
): Promise<void> {
	const { actor, port } = await requireCustomRoles();
	// The load-bearing half of the ceiling: a role is a MUTABLE bundle, so without it an admin could
	// self-grant an empty role (ceiling passes vacuously) then rewrite it here to add billing/owner.
	// Checked in core before the role is looked up, as before; the port checks it again, then
	// answers not-found for anything but one of this org's roles that is not built in.
	await enforceCeiling(actor, permissionKeys, "role_exceeds_editor_privilege");
	unwrap(
		await port.update(
			{ organizationId: actor.orgId, roleId: id, name, description, permissionKeys },
			portContext(actor, "role_exceeds_editor_privilege"),
		),
	);
	// Re-expand every grant on this role so its tuples reflect the new permissions.
	void getTupleSync()
		.resyncRole(id)
		.catch((err: unknown) => log.error("[authz] role resync failed", { err, role_id: id }));

	emitAlertEventSafe(actor.orgId, "authz.role.edit", {
		title: `Role permissions changed: ${name}`,
		severity: "warning",
		actor_id: actor.userId,
		action: "edit",
		resource_type: "role",
		resource_id: id,
	});
	recordActivity(actor, "edit", { type: "role", id });
}

/** Deletes one of the addressed org's custom roles. Gated like {@link createRole}. */
export async function deleteRole(
	raw: z.input<typeof deleteRoleInput>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: deleteRoleInput,
		run: async ({ input }) => {
			await removeRole(input.id);
			return { id: input.id };
		},
	})(raw);
}

/** The body of {@link deleteRole}, on validated input. */
async function removeRole(id: string): Promise<void> {
	const { actor, port } = await requireCustomRoles();
	// Grants referencing the role cascade-delete (FK); their tuples reconcile on the next backfill.
	// The port deletes only this org's roles that are not built in.
	const gone = unwrap(await port.delete({ organizationId: actor.orgId, roleId: id }));
	emitAlertEventSafe(actor.orgId, "authz.role.delete", {
		title: "Role deleted",
		severity: "warning",
		actor_id: actor.userId,
		action: "delete",
		resource_type: "role",
		resource_id: id,
	});
	// The row is gone, so its name is passed rather than looked up (#6735).
	recordActivity(actor, "destroy", { type: "role", id }, { resourceName: gone.name });
}
