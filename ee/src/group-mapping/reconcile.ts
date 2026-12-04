// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The group-mapping reconcile (editions identity spec §5, Q9-Q13): makes ONE member's linked-team
// memberships and member role match what the organization's one group source says about them.
//
//   - Only the organization's `group_source` is read (Q12). A mapping whose source is the other
//     kind, or any mapping while the source is `none`, applies to nobody: it grants nothing.
//   - A linked team's roster is exactly its group's members (Q13): a member in the group is put on
//     the team, a member not in it is taken off (`addTeamMember` / `removeTeamMember`).
//   - The member role is the highest of `admin` > `member` among the role mappings that apply
//     (`setMemberRole`). The role the member held before the first one applied is kept in
//     `idp_managed_member_role.role_before` and restored when none applies any more. A hand change
//     of a mapped member's role is reverted here, because the identity provider wins for what it
//     manages (Q11).
//   - An OWNER is never touched (Q10, Q18): no team change, no role change. A provenance row left
//     behind by a member who has since been made an owner is dropped, so a later demotion is not
//     answered with a stale restore.
//   - A member who is not active (suspended) is not touched either; the reconcile after their
//     reactivation, or the daily sweep, applies their groups.
//   - No org-wide custom-role grant is written (Q9): custom roles are reached through a team.
//
// The entitlement is decided first: an organization without `groupMapping` is refused and nothing
// changes. `isTeamManaged` is deliberately NOT gated (see `IdentityGroupsPort`).

import {
  GROUP_RECONCILE_UNCHANGED,
  type GroupReconcileResult,
  type OrganizationMemberRef,
  type OrganizationTeamRef,
  type PortResult,
} from "@alethia/enterprise-api";
import { sql } from "drizzle-orm";
import type { IdpMappedMemberRole } from "@/lib/db/schema/enterprise-identity";
import type { ScopeQueryRunner } from "../scope";
import {
  boolColumn,
  GROUP_MAPPING_CAPABILITY,
  GROUP_MAPPING_NOT_ENTITLED_MESSAGE,
  type GroupMappingDeps,
  groupMappingEntitled,
  isOwnerRole,
  requiredText,
  textColumn,
} from "./store";

/** The sentence recorded beside every change the reconcile makes. */
export const RECONCILE_REASON = "Identity-provider group mapping: applied the organization's group mappings.";

/** The mapped roles, lowest first: the highest that applies wins. */
const ROLE_RANK: readonly IdpMappedMemberRole[] = ["member", "admin"];

/** One mapping as it bears on one member. */
export interface MappingForMember {
  id: string;
  teamId: string | null;
  memberRole: IdpMappedMemberRole | null;
  /** Whether the member is in the mapping's group, by the organization's one group source. */
  applies: boolean;
}

/** A stored `member_role` narrowed to a mapped role, or null for NULL (a team mapping). */
function mappedRole(value: string | null): IdpMappedMemberRole | null {
  if (value === null) return null;
  const found = ROLE_RANK.find((role) => role === value);
  if (!found) throw new Error(`group-mapping: unknown mapped role "${value}"`);
  return found;
}

/** The highest mapped role among the mappings that apply, or null when none of them maps a role. */
export function desiredRole(mappings: readonly MappingForMember[]): IdpMappedMemberRole | null {
  let best: IdpMappedMemberRole | null = null;
  for (const mapping of mappings) {
    if (!mapping.applies || mapping.memberRole === null) continue;
    if (best === null || ROLE_RANK.indexOf(mapping.memberRole) > ROLE_RANK.indexOf(best)) best = mapping.memberRole;
  }
  return best;
}

/** The member's stored role and status in the organization, or null when they hold no membership. */
async function membership(db: ScopeQueryRunner, ref: OrganizationMemberRef): Promise<{ role: string; status: string } | null> {
  const rows = await db.execute(sql`
    select role, status from member
    where organization_id = ${ref.organizationId}::uuid and user_id = ${ref.userId}::uuid
    limit 1
  `);
  const row: unknown = rows[0];
  if (row === undefined) return null;
  return { role: requiredText(row, "role"), status: requiredText(row, "status") };
}

/** The organization's one authorizing group source; `none` when it has no policy row. */
export async function groupSource(db: ScopeQueryRunner, organizationId: string): Promise<string> {
  const rows = await db.execute(sql`
    select group_source from org_sign_in_policy where org_id = ${organizationId}::uuid
  `);
  const row: unknown = rows[0];
  return row === undefined ? "none" : requiredText(row, "group_source");
}

/**
 * Every mapping of the organization, with whether the member is in its group. A claim group counts
 * only while the source is `sso_claim` (the rows the member's latest SSO sign-in left); a SCIM group
 * only while it is `scim` (the plugin's `scim_group_member`, through an ACTIVE `scim_user` of this
 * user, in a group whose provisioning domain is this organization).
 */
export async function mappingsForMember(
  db: ScopeQueryRunner,
  ref: OrganizationMemberRef,
  source: string,
): Promise<MappingForMember[]> {
  const rows = await db.execute(sql`
    select m.id::text as id, m.team_id::text as team_id, m.member_role,
      case
        when ${source}::text = 'sso_claim' and m.claim_group_id is not null then exists (
          select 1 from idp_claim_group_member cgm
          where cgm.group_id = m.claim_group_id and cgm.user_id = ${ref.userId}::uuid and cgm.org_id = m.org_id
        )
        when ${source}::text = 'scim' and m.scim_group_id is not null then exists (
          select 1 from scim_group_member sgm
          join scim_user su on su.id = sgm.scim_user_id
          join scim_group sg on sg.id = sgm.group_id
          where sgm.group_id = m.scim_group_id and su.user_id = ${ref.userId}::uuid and su.active
            and sg.provisioning_domain_id = m.org_id::text
        )
        else false
      end as applies
    from idp_group_mapping m
    where m.org_id = ${ref.organizationId}::uuid
    order by m.created_at, m.id
  `);
  return rows.map((row) => ({
    id: requiredText(row, "id"),
    teamId: textColumn(row, "team_id"),
    memberRole: mappedRole(textColumn(row, "member_role")),
    applies: boolColumn(row, "applies"),
  }));
}

/** The member's provenance row: the role they held before a mapping applied, or null. */
async function managedRole(db: ScopeQueryRunner, ref: OrganizationMemberRef): Promise<string | null> {
  const rows = await db.execute(sql`
    select role_before from idp_managed_member_role
    where org_id = ${ref.organizationId}::uuid and user_id = ${ref.userId}::uuid
  `);
  const row: unknown = rows[0];
  return row === undefined ? null : requiredText(row, "role_before");
}

/** Drops the member's provenance row. */
async function dropManagedRole(db: ScopeQueryRunner, ref: OrganizationMemberRef): Promise<void> {
  await db.execute(sql`
    delete from idp_managed_member_role
    where org_id = ${ref.organizationId}::uuid and user_id = ${ref.userId}::uuid
  `);
}

/** Logs a lifecycle refusal the reconcile met; the next reconcile or the sweep retries. */
function logRefusal(ref: OrganizationMemberRef, what: string, message: string): void {
  console.warn(
    `[group-mapping] ${what} refused for user ${ref.userId} in org ${ref.organizationId}: ${message}`,
  );
}

/** Applies the linked teams: on the team exactly while in its group. */
async function reconcileTeams(
  deps: GroupMappingDeps,
  ref: OrganizationMemberRef,
  mappings: readonly MappingForMember[],
): Promise<{ added: string[]; removed: string[] }> {
  const added: string[] = [];
  const removed: string[] = [];
  const target = { orgId: ref.organizationId, userId: ref.userId, reason: RECONCILE_REASON };
  for (const mapping of mappings) {
    if (mapping.teamId === null) continue;
    if (mapping.applies) {
      const outcome = await deps.members.addTeamMember({ ...target, teamId: mapping.teamId });
      if (!outcome.ok) logRefusal(ref, `adding to team ${mapping.teamId}`, outcome.refusal.message);
      else if (outcome.value.added) added.push(mapping.teamId);
    } else {
      const outcome = await deps.members.removeTeamMember({ ...target, teamId: mapping.teamId });
      if (!outcome.ok) logRefusal(ref, `removing from team ${mapping.teamId}`, outcome.refusal.message);
      else if (outcome.value.removed) removed.push(mapping.teamId);
    }
  }
  return { added, removed };
}

/**
 * Applies the member role: the highest mapped role while one applies, recording the role held
 * before; the recorded role once none does. Answers the role written, or null.
 */
async function reconcileRole(
  deps: GroupMappingDeps,
  ref: OrganizationMemberRef,
  currentRole: string,
  desired: IdpMappedMemberRole | null,
): Promise<string | null> {
  const target = { orgId: ref.organizationId, userId: ref.userId, reason: RECONCILE_REASON };
  const before = await managedRole(deps.db, ref);

  if (desired !== null) {
    // The provenance row first, so a failure after the role write cannot lose the role to restore.
    let inserted = false;
    if (before === null) {
      const rows = await deps.db.execute(sql`
        insert into idp_managed_member_role (org_id, user_id, role_before, applied_role)
        values (${ref.organizationId}::uuid, ${ref.userId}::uuid, ${currentRole}, ${desired})
        on conflict (org_id, user_id) do nothing
        returning role_before
      `);
      inserted = rows.length > 0;
    } else {
      await deps.db.execute(sql`
        update idp_managed_member_role set applied_role = ${desired}, updated_at = now()
        where org_id = ${ref.organizationId}::uuid and user_id = ${ref.userId}::uuid
          and applied_role is distinct from ${desired}
      `);
    }
    if (currentRole === desired) return null;
    const outcome = await deps.members.setMemberRole({ ...target, role: desired });
    if (!outcome.ok) {
      logRefusal(ref, `setting the role ${desired}`, outcome.refusal.message);
      if (inserted) await dropManagedRole(deps.db, ref);
      return null;
    }
    return outcome.value.changed ? desired : null;
  }

  if (before === null) return null;
  let restored: string | null = null;
  if (currentRole !== before) {
    const outcome = await deps.members.setMemberRole({ ...target, role: before });
    if (!outcome.ok) logRefusal(ref, `restoring the role ${before}`, outcome.refusal.message);
    else if (outcome.value.changed) restored = before;
  }
  // Dropped whether or not the restore was refused: a role that cannot be restored (an owner rule
  // of the org refused it) is not retried forever, and the member keeps the role they hold.
  await dropManagedRole(deps.db, ref);
  return restored;
}

/**
 * Reconciles one member of one organization with its group mappings (see the file header). Refuses
 * with `not-entitled` unless the organization holds `groupMapping`; answers "nothing changed" for a
 * person who is not an active member and for an owner.
 */
export async function reconcileMember(
  deps: GroupMappingDeps,
  ref: OrganizationMemberRef,
): Promise<PortResult<GroupReconcileResult>> {
  if (!(await groupMappingEntitled(deps, ref.organizationId))) {
    return {
      ok: false,
      refusal: {
        reason: "not-entitled",
        capability: GROUP_MAPPING_CAPABILITY,
        message: GROUP_MAPPING_NOT_ENTITLED_MESSAGE,
      },
    };
  }
  const m = await membership(deps.db, ref);
  if (m === null || m.status !== "active") return { ok: true, value: GROUP_RECONCILE_UNCHANGED };
  if (isOwnerRole(m.role)) {
    await dropManagedRole(deps.db, ref);
    return { ok: true, value: GROUP_RECONCILE_UNCHANGED };
  }

  const source = await groupSource(deps.db, ref.organizationId);
  const mappings = await mappingsForMember(deps.db, ref, source);
  const teams = await reconcileTeams(deps, ref, mappings);
  const roleSet = await reconcileRole(deps, ref, m.role, desiredRole(mappings));
  return { ok: true, value: { teamsAdded: teams.added, teamsRemoved: teams.removed, roleSet } };
}

/**
 * Whether team `teamId` of the organization is linked to an identity-provider group, so its roster
 * is the identity provider's and a hand edit is refused. Not gated by the entitlement: a linked team
 * stays managed when a licence lapses.
 */
export async function isTeamLinked(db: ScopeQueryRunner, ref: OrganizationTeamRef): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1 as linked from idp_group_mapping
    where org_id = ${ref.organizationId}::uuid and team_id = ${ref.teamId}::uuid
    limit 1
  `);
  return rows.length > 0;
}
