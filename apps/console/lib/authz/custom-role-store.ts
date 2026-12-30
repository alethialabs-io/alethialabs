// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Core's reads and NARROWING writes of an organization's custom roles. The `role` and
// `role_permission` tables are core's (the PDP evaluates a custom role whatever the plan); what ee/
// holds is the paid capability — authoring a role and widening one — behind the custom roles port.
// Taking permissions away from a role and deleting one only narrow access, so they live here and
// work whether or not the organization has the `customRoles` feature, and whether or not ee/ is
// loaded (lib/authz/access-write.ts).
//
// Every statement is bounded to the organization's roles that are not built in. Callers have
// already made the surface's `member:manage_members` check.

import { and, eq, notInArray } from "drizzle-orm";
import { grantScopeFromRow } from "@/lib/authz/fga-tuples";
import { getTupleSync } from "@/lib/authz/tuple-sync";
import { getServiceDb } from "@/lib/db";
import { grants, role, rolePermission } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";

/** One of an organization's custom roles as stored. */
export interface StoredRoleContent {
	name: string;
	description: string | null;
	permissionKeys: string[];
}

/**
 * The organization's custom role `roleId` — its name, description and permission keys — or null
 * when the organization has no custom role by that id (a built-in role, another organization's, or
 * none at all).
 */
export async function readCustomRole(orgId: string, roleId: string): Promise<StoredRoleContent | null> {
	const db = getServiceDb();
	const [row] = await db
		.select({ name: role.name, description: role.description })
		.from(role)
		.where(and(eq(role.id, roleId), eq(role.organization_id, orgId), eq(role.is_builtin, false)))
		.limit(1);
	if (!row) return null;
	const keys = await db
		.select({ key: rolePermission.permission_key })
		.from(rolePermission)
		.where(eq(rolePermission.role_id, roleId));
	return { name: row.name, description: row.description, permissionKeys: keys.map((k) => k.key) };
}

/**
 * Removes every permission of the organization's custom role `roleId` that is not in `keep`. Only
 * ever deletes `role_permission` rows, so it cannot give the role anything; the caller has checked
 * that `keep` is a subset of what the role holds. Nothing happens for a role that is not the
 * organization's own custom role.
 */
export async function removeCustomRolePermissions(
	orgId: string,
	roleId: string,
	keep: readonly string[],
): Promise<void> {
	const db = getServiceDb();
	const [owned] = await db
		.select({ id: role.id })
		.from(role)
		.where(and(eq(role.id, roleId), eq(role.organization_id, orgId), eq(role.is_builtin, false)))
		.limit(1);
	if (!owned) return;
	await db
		.delete(rolePermission)
		.where(
			keep.length === 0
				? eq(rolePermission.role_id, roleId)
				: and(eq(rolePermission.role_id, roleId), notInArray(rolePermission.permission_key, [...keep])),
		);
}

/**
 * Deletes the organization's custom role `roleId` and answers its name, or null when it had no such
 * role (nothing is deleted then). The grants that assign the role cascade with it (FK); their PDP
 * tuples are removed here too, so a deleted role stops conferring access in the tuple store as well
 * as in Postgres rather than at the next backfill.
 */
export async function deleteCustomRole(orgId: string, roleId: string): Promise<{ name: string | null }> {
	const db = getServiceDb();
	// Read before the delete: the cascade takes these rows with the role.
	const assigned = await db
		.select()
		.from(grants)
		.where(and(eq(grants.org_id, orgId), eq(grants.role_id, roleId)));
	const [gone] = await db
		.delete(role)
		.where(and(eq(role.id, roleId), eq(role.organization_id, orgId), eq(role.is_builtin, false)))
		.returning({ name: role.name });
	if (!gone) return { name: null };
	for (const g of assigned) {
		const scope = grantScopeFromRow({
			orgId: g.org_id,
			principalType: g.principal_type === "team" ? "team" : "user",
			principalId: g.principal_id,
			effect: g.effect === "deny" ? "deny" : "allow",
			resourceType: g.resource_type,
			resourceId: g.resource_id,
		});
		if (scope === null) continue;
		void getTupleSync()
			.removeScopedGrant({ ...scope, roleId: g.role_id, permissionKey: g.permission_key })
			.catch((err: unknown) => log.error("[authz] grant tuple removal failed", { err, role_id: roleId }));
	}
	return { name: gone.name };
}
