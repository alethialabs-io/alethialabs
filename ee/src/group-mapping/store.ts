// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// What the group-mapping module needs from core, and the small readers its queries share. Every
// statement goes through `core.db` as tagged SQL (the ee idiom: no core runtime import), and every
// change to a membership, a team roster or a member role goes through `core.members` — core mirrors
// those to OpenFGA, so nothing here writes a tuple.

import type { Entitlements } from "@/lib/authz/types";
import type { MemberLifecycle } from "@/lib/authz/member-lifecycle";
import type { ScopeQueryRunner } from "../scope";

/** A tagged-SQL runner that can also run a callback inside one transaction. */
export interface GroupMappingDb extends ScopeQueryRunner {
  transaction<T>(run: (tx: ScopeQueryRunner) => Promise<T>): Promise<T>;
}

/** The member lifecycle capabilities the reconcile drives (lib/authz/member-lifecycle.ts). */
export type GroupMappingMembers = Pick<MemberLifecycle, "addTeamMember" | "removeTeamMember" | "setMemberRole">;

/** Records one activity-log entry as `actor` (core's `recordActivity`). */
export type GroupMappingActivity = (
  actor: { userId: string; orgId: string },
  action: string,
  resource: { type: string; id?: string | null },
  opts?: { decision?: boolean; reason?: string; resourceName?: string | null },
) => void;

/** Everything the module's members are built from. */
export interface GroupMappingDeps {
  db: GroupMappingDb;
  members: GroupMappingMembers;
  /** The organization's entitlements: the instance licence when it grants, else its plan. */
  resolveEntitlements: (orgId: string) => Promise<Entitlements>;
  recordActivity: GroupMappingActivity;
}

/** The entitlement the reconcile and the sweep require. */
export const GROUP_MAPPING_CAPABILITY = "groupMapping";

/** The refusal an organization without the entitlement is given. */
export const GROUP_MAPPING_NOT_ENTITLED_MESSAGE =
  "Identity-provider group mapping requires an Enterprise license.";

/** Whether organization `orgId` holds the `groupMapping` entitlement. */
export async function groupMappingEntitled(deps: Pick<GroupMappingDeps, "resolveEntitlements">, orgId: string): Promise<boolean> {
  return (await deps.resolveEntitlements(orgId)).groupMapping === true;
}

/** The value of `column` of an unknown row, or undefined when the row is not an object. */
function column(row: unknown, name: string): unknown {
  if (typeof row !== "object" || row === null) return undefined;
  return Reflect.get(row, name);
}

/** The string `column` of a row; null when the value is SQL NULL. Throws on any other shape. */
export function textColumn(row: unknown, name: string): string | null {
  const value = column(row, name);
  if (value === null) return null;
  if (typeof value === "string") return value;
  throw new Error(`group-mapping: row has no text column "${name}"`);
}

/** The string `column` of a row, which must be present. */
export function requiredText(row: unknown, name: string): string {
  const value = textColumn(row, name);
  if (value === null) throw new Error(`group-mapping: column "${name}" is null`);
  return value;
}

/** The boolean `column` of a row. Throws on any other shape. */
export function boolColumn(row: unknown, name: string): boolean {
  const value = column(row, name);
  if (typeof value === "boolean") return value;
  throw new Error(`group-mapping: row has no boolean column "${name}"`);
}

/** Whether a stored member role (possibly a comma list, as better-auth writes) includes `owner`. */
export function isOwnerRole(role: string): boolean {
  return role.split(",").some((part) => part.trim() === "owner");
}
