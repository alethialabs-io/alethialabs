"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WRITES ONLY (ADR 0005 D1/D4, #6129). The role reads (the catalog, the custom-role list) moved to
// `lib/rpc/procedures/members.ts` and are served over GET; every export here is a `defineAction`
// returning `ActionResult<T>`. The row types stay here: the procedures and the page shape with them.
//
// Authoring a custom role is the paid capability. The write path — the `customRoles` entitlement,
// the registry filter, the privilege ceiling, the ee/ custom roles port, the tuple resync and the
// alert and Activity records — is `lib/authz/custom-role-authoring.ts`, which the CLI role routes
// call too, so both surfaces author a role the same way. What stays here is the console's: the
// `manage_members` PDP check and the `ActionResult` shape of each answer. Evaluating a role that
// exists is the PDP's and is not touched by any of this.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { authorizeQuiet } from "@/lib/authz/guard";
import {
	authorCustomRole,
	removeCustomRole,
	rewriteCustomRole,
} from "@/lib/authz/custom-role-authoring";
import type { RevokeState } from "@/lib/authz/grant-revoke";
import type { PermissionDef } from "@/lib/authz/registry";
import type { Actor } from "@/lib/authz/types";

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

/**
 * Gate for authoring custom roles: `member:manage_members` via the PDP. These are `"use server"`
 * actions imported by a client component, so without a PDP check any org member could POST
 * createRole/updateRole/deleteRole directly. The entitlement and the privilege ceiling follow in
 * the shared authoring path. Uses `authorizeQuiet` (can(), not enforce()) because each mutation
 * already records its own governance Activity + alert event; enforce() would double-write. Mirrors
 * grants.ts / the CLI grants route.
 */
async function requireManageMembers(): Promise<Actor> {
	return authorizeQuiet("manage_members", { type: "member" });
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

/** Creates a custom role in the addressed org. Gated by {@link requireManageMembers}, then the shared authoring path. */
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
	const actor = await requireManageMembers();
	const created = await authorCustomRole(actor, { name, description, permissionKeys });
	return {
		id: created.id,
		name: created.name,
		description: created.description,
		permissionKeys: created.permissionKeys,
	};
}

/**
 * Rewrites one of the addressed org's custom roles. Gated like {@link createRole}. `state` is
 * `propagating` while removing the access of the permissions it took away has not finished.
 */
export async function updateRole(
	raw: z.input<typeof updateRoleInput>,
): Promise<ActionResult<{ id: string; state: RevokeState }>> {
	return defineAction({
		input: updateRoleInput,
		run: async ({ input }) => ({
			id: input.id,
			state: await rewriteRole(input.id, input.name, input.permissionKeys, input.description),
		}),
	})(raw);
}

/** The body of {@link updateRole}, on validated input: answers the removal state. */
async function rewriteRole(
	id: string,
	name: string,
	permissionKeys: string[],
	description?: string,
): Promise<RevokeState> {
	const actor = await requireManageMembers();
	return (await rewriteCustomRole(actor, id, { name, description, permissionKeys })).state;
}

/**
 * Deletes one of the addressed org's custom roles. Gated like {@link createRole}. `state` is
 * `propagating` while removing the access of the grants that assigned it is still being retried.
 */
export async function deleteRole(
	raw: z.input<typeof deleteRoleInput>,
): Promise<ActionResult<{ id: string; state: RevokeState }>> {
	return defineAction({
		input: deleteRoleInput,
		run: async ({ input }) => ({ id: input.id, state: await removeRole(input.id) }),
	})(raw);
}

/** The body of {@link deleteRole}, on validated input: answers the revoke state. */
async function removeRole(id: string): Promise<RevokeState> {
	const actor = await requireManageMembers();
	return (await removeCustomRole(actor, id)).state;
}
