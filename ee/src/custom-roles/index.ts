// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The custom roles capability port (`CustomRolesPort` in @alethia/enterprise-api): the engine that
// creates, rewrites and deletes an organization's custom roles.
//
// What this module does NOT hold, on purpose: evaluating a role. The permission registry, the
// built-in roles, the policy decision point and the `role` / `role_permission` tables are core's,
// and the PDP reads a custom role's keys whatever the organization's plan. So a role that exists
// keeps conferring exactly what it confers today when its organization's plan lapses, and when this
// package is not loaded at all; only authoring one is refused.
//
// Every operation decides the `customRoles` entitlement for the organization its input names
// before anything else, and every statement it runs is bounded to that organization's roles that
// are not built in. Permission keys are filtered to the registry's (`ctx.knownPermissionKeys`) and
// then held to the caller's privilege ceiling (`ctx.assertWithinCeiling`) before any write.

import type {
  CustomRolesPort,
  PortRefusal,
  PortResult,
  StoredCustomRole,
} from "@alethia/enterprise-api";
import { type SQL, sql } from "drizzle-orm";
import type { Entitlements } from "@/lib/authz/types";
import type { ScopeQueryRunner } from "../scope";

/** The entitlement every operation of the port requires. */
export const CUSTOM_ROLES_CAPABILITY = "customRoles";

/** The refusal an organization without the entitlement is given. */
export const CUSTOM_ROLES_NOT_ENTITLED_MESSAGE = "Custom roles require an Enterprise license.";

/** The refusal for a rewrite of a role the organization has no editable copy of. */
export const CUSTOM_ROLE_NOT_FOUND_MESSAGE = "Role not found.";

/** What the port needs from the enterprise module. */
export interface CustomRolesPortDeps {
  /** A tagged-SQL runner over the service connection. */
  db: ScopeQueryRunner;
  /** The entitlements an organization holds: the instance licence when it grants, else its plan. */
  resolveEntitlements: (orgId: string) => Promise<Entitlements>;
}

/** The refusal of `reason`. */
function refusal(reason: PortRefusal["reason"]): PortRefusal {
  return {
    reason,
    capability: CUSTOM_ROLES_CAPABILITY,
    message: reason === "not-found" ? CUSTOM_ROLE_NOT_FOUND_MESSAGE : CUSTOM_ROLES_NOT_ENTITLED_MESSAGE,
  };
}

/**
 * The refusal for a request that acts for organization `orgId`, or null when that organization
 * holds the entitlement. No organization at all is refused.
 */
export async function customRolesRefusal(deps: CustomRolesPortDeps, orgId: string): Promise<PortRefusal | null> {
  if (!orgId) return refusal("not-entitled");
  return (await deps.resolveEntitlements(orgId)).customRoles === true ? null : refusal("not-entitled");
}

/** Keeps only the keys `known` defines, each once, in the order first given. */
export function sanitizePermissionKeys(keys: readonly string[], known: ReadonlySet<string>): string[] {
  return [...new Set(keys.filter((key) => known.has(key)))];
}

/** A description as stored: trimmed, and null when nothing is left. */
function storedDescription(description: string | undefined): string | null {
  return description?.trim() || null;
}

/** A string column of an unknown row, or null. */
function stringColumn(row: unknown, column: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value: unknown = Reflect.get(row, column);
  return typeof value === "string" ? value : null;
}

/** Inserts one `role_permission` row per key for `roleId`; nothing for no keys. */
async function insertPermissions(db: ScopeQueryRunner, roleId: string, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const rows: SQL[] = keys.map((key) => sql`(${roleId}, ${key})`);
  await db.execute(sql`insert into role_permission (role_id, permission_key) values ${sql.join(rows, sql`, `)}`);
}

/** A refusal as a port result: assignable to the result of every operation. */
function refused(reason: PortRefusal): { ok: false; refusal: PortRefusal } {
  return { ok: false, refusal: reason };
}

/**
 * The custom roles port. Every operation decides its own entitlement before it reads or writes.
 *
 * @param deps the database and the entitlement resolver of the enterprise module
 */
export function customRolesPort(deps: CustomRolesPortDeps): CustomRolesPort {
  return {
    create: async (input, ctx): Promise<PortResult<StoredCustomRole>> => {
      const denied = await customRolesRefusal(deps, input.organizationId);
      if (denied) return refused(denied);
      const keys = sanitizePermissionKeys(input.permissionKeys, ctx.knownPermissionKeys);
      // The privilege ceiling: a role may never hold a permission its author does not.
      await ctx.assertWithinCeiling(keys);
      const description = storedDescription(input.description);
      const rows = await deps.db.execute(
        sql`insert into role (organization_id, name, description, is_builtin) values (${input.organizationId}, ${input.name}, ${description}, false) returning id, name, description`,
      );
      const id = stringColumn(rows[0], "id");
      if (id === null) throw new Error("custom roles: the role insert returned no id");
      await insertPermissions(deps.db, id, keys);
      return {
        ok: true,
        value: {
          id,
          name: stringColumn(rows[0], "name") ?? input.name,
          description: stringColumn(rows[0], "description"),
          permissionKeys: keys,
        },
      };
    },

    update: async (input, ctx): Promise<PortResult<StoredCustomRole>> => {
      const denied = await customRolesRefusal(deps, input.organizationId);
      if (denied) return refused(denied);
      const keys = sanitizePermissionKeys(input.permissionKeys, ctx.knownPermissionKeys);
      // The load-bearing half of the ceiling: a role is a MUTABLE bundle, so without it an author
      // could hold an empty role (the ceiling passes vacuously) and then rewrite it here.
      await ctx.assertWithinCeiling(keys);
      const description = storedDescription(input.description);
      // Only this organization's roles that are not built in may be rewritten; any other reads as
      // not found, including another organization's.
      const target = await deps.db.execute(
        sql`select id from role where id = ${input.roleId} and organization_id = ${input.organizationId} and is_builtin = false limit 1`,
      );
      if (target.length === 0) return refused(refusal("not-found"));
      await deps.db.execute(
        sql`update role set name = ${input.name}, description = ${description} where id = ${input.roleId} and organization_id = ${input.organizationId} and is_builtin = false`,
      );
      await deps.db.execute(sql`delete from role_permission where role_id = ${input.roleId}`);
      await insertPermissions(deps.db, input.roleId, keys);
      return { ok: true, value: { id: input.roleId, name: input.name, description, permissionKeys: keys } };
    },

    delete: async (input): Promise<PortResult<{ name: string | null }>> => {
      const denied = await customRolesRefusal(deps, input.organizationId);
      if (denied) return refused(denied);
      // Grants of the role and its permission rows cascade (FK). Only this organization's roles
      // that are not built in are deleted; for any other id this deletes nothing.
      const rows = await deps.db.execute(
        sql`delete from role where id = ${input.roleId} and organization_id = ${input.organizationId} and is_builtin = false returning name`,
      );
      return { ok: true, value: { name: stringColumn(rows[0], "name") } };
    },
  };
}
