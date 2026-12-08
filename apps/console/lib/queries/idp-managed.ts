// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHERE THE IDENTITY PROVIDER'S HAND SHOWS (EDN-E6-UI, #8651 Q3, Q4, Q5): which teams a group links,
// and which members' role a mapping set. The Teams and Members reads, the managed-team refusal and
// the refusal of a hand role change all name the group from here, so a row, a tooltip and a refusal
// cannot name two different groups.
//
// Every read is core SQL over core's schema (enterprise-identity.ts, scim.ts) and is scoped to one
// org. It is inert in community: nothing writes these tables there, so every answer is empty.
//
// The answers are FACTS about stored rows, not decisions: `isTeamManaged` (the enterprise port) still
// decides whether a hand edit is refused, and this only names the group it is refused for.

import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import {
	type IdpMappedMemberRole,
	idpClaimGroup,
	idpGroupMapping,
	scimGroup,
	ssoProvider,
} from "@/lib/db/schema";

/** The group a linked team follows. */
export interface TeamManagedBy {
	/** The mapping that links the team. */
	mappingId: string;
	/** The group's name: a claim group's label, or a SCIM group's display name (null when it is gone). */
	group: string | null;
	/** `claim` (an SSO claim group) or `scim` (a group pushed over SCIM). */
	sourceKind: "claim" | "scim";
	/** The SSO provider's slug for a claim group (`okta`); null for a SCIM group. */
	providerId: string | null;
}

/** The mapping that set a member's role. */
export interface RoleManagedBy {
	/** The role the mappings applied. */
	role: IdpMappedMemberRole;
	/** The groups mapped to that role that the member is in, by name; empty when none can be named. */
	groups: string[];
}

/** One member's place in a linked team. */
export interface ManagedTeamOfMember {
	teamId: string;
	team: string;
	group: string | null;
}

/**
 * The group each linked team of org `orgId` follows, by team id. `teamIds` narrows the read; left out,
 * every linked team of the org is answered.
 */
export async function teamsManagedBy(orgId: string, teamIds?: readonly string[]): Promise<Map<string, TeamManagedBy>> {
	if (teamIds && teamIds.length === 0) return new Map();
	const db = getServiceDb();
	const rows = await db
		.select({
			mappingId: idpGroupMapping.id,
			teamId: idpGroupMapping.team_id,
			scimGroupId: idpGroupMapping.scim_group_id,
			claimLabel: idpClaimGroup.label,
			providerId: ssoProvider.providerId,
		})
		.from(idpGroupMapping)
		.leftJoin(idpClaimGroup, eq(idpClaimGroup.id, idpGroupMapping.claim_group_id))
		.leftJoin(ssoProvider, eq(ssoProvider.id, idpClaimGroup.sso_provider_id))
		.where(
			and(
				eq(idpGroupMapping.org_id, orgId),
				sql`${idpGroupMapping.team_id} is not null`,
				teamIds ? inArray(idpGroupMapping.team_id, [...teamIds]) : undefined,
			),
		);
	const scimNames = await scimGroupNames(
		orgId,
		rows.flatMap((r) => (r.scimGroupId ? [r.scimGroupId] : [])),
	);
	const byTeam = new Map<string, TeamManagedBy>();
	for (const r of rows) {
		if (!r.teamId) continue;
		byTeam.set(
			r.teamId,
			r.scimGroupId
				? { mappingId: r.mappingId, group: scimNames.get(r.scimGroupId) ?? null, sourceKind: "scim", providerId: null }
				: { mappingId: r.mappingId, group: r.claimLabel, sourceKind: "claim", providerId: r.providerId },
		);
	}
	return byTeam;
}

/** The display names of SCIM groups `ids` of org `orgId`'s provisioning domain. */
async function scimGroupNames(orgId: string, ids: readonly string[]): Promise<Map<string, string>> {
	if (ids.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: scimGroup.id, displayName: scimGroup.displayName })
		.from(scimGroup)
		.where(and(inArray(scimGroup.id, [...ids]), eq(scimGroup.provisioningDomainId, orgId)));
	return new Map(rows.map((r) => [r.id, r.displayName]));
}

/** A row value as a string, or null. */
function text(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

/** A stored applied role narrowed to a mapped role, or null for anything else. */
function mappedRole(value: unknown): IdpMappedMemberRole | null {
	return value === "admin" || value === "member" ? value : null;
}

/**
 * The members of org `orgId` among `userIds` whose role a mapping set (`idp_managed_member_role`),
 * with the groups mapped to that role that each is in by the org's current group source — the same
 * membership the reconcile reads (ee/src/group-mapping/reconcile.ts).
 */
export async function rolesManagedBy(orgId: string, userIds: readonly string[]): Promise<Map<string, RoleManagedBy>> {
	if (userIds.length === 0) return new Map();
	const ids = sql.join(
		userIds.map((id) => sql`${id}::uuid`),
		sql`, `,
	);
	const rows = await getServiceDb().execute(sql`
		select r.user_id::text as user_id, r.applied_role,
			coalesce(cg.label, sg.display_name) as group_name
		from idp_managed_member_role r
		left join org_sign_in_policy p on p.org_id = r.org_id
		left join idp_group_mapping m on m.org_id = r.org_id and m.member_role = r.applied_role
			and (
				(coalesce(p.group_source, 'none') = 'sso_claim' and m.claim_group_id is not null and exists (
					select 1 from idp_claim_group_member cgm
					where cgm.group_id = m.claim_group_id and cgm.user_id = r.user_id and cgm.org_id = r.org_id
				))
				or (coalesce(p.group_source, 'none') = 'scim' and m.scim_group_id is not null and exists (
					select 1 from scim_group_member sgm
					join scim_user su on su.id = sgm.scim_user_id
					join scim_group g on g.id = sgm.group_id
					where sgm.group_id = m.scim_group_id and su.user_id = r.user_id and su.active
						and g.provisioning_domain_id = r.org_id::text
				))
			)
		left join idp_claim_group cg on cg.id = m.claim_group_id
		left join scim_group sg on sg.id = m.scim_group_id
		where r.org_id = ${orgId}::uuid and r.user_id in (${ids})
		order by r.user_id, group_name
	`);
	const byUser = new Map<string, RoleManagedBy>();
	for (const row of rows) {
		const userId = text(Reflect.get(row, "user_id"));
		const role = mappedRole(Reflect.get(row, "applied_role"));
		if (!userId || !role) continue;
		const entry = byUser.get(userId) ?? { role, groups: [] };
		const name = text(Reflect.get(row, "group_name"));
		if (name && !entry.groups.includes(name)) entry.groups.push(name);
		byUser.set(userId, entry);
	}
	return byUser;
}

/** The linked teams each of `userIds` is on in org `orgId`, with the group each follows. */
export async function managedTeamsOfMembers(
	orgId: string,
	userIds: readonly string[],
): Promise<Map<string, ManagedTeamOfMember[]>> {
	if (userIds.length === 0) return new Map();
	const linked = await teamsManagedBy(orgId);
	if (linked.size === 0) return new Map();
	const ids = sql.join(
		userIds.map((id) => sql`${id}::uuid`),
		sql`, `,
	);
	const teamIds = sql.join(
		[...linked.keys()].map((id) => sql`${id}::uuid`),
		sql`, `,
	);
	const rows = await getServiceDb().execute(sql`
		select tm.user_id::text as user_id, t.id::text as team_id, t.name
		from team_member tm
		join team t on t.id = tm.team_id
		where t.organization_id = ${orgId}::uuid and tm.team_id in (${teamIds}) and tm.user_id in (${ids})
		order by t.name
	`);
	const byUser = new Map<string, ManagedTeamOfMember[]>();
	for (const row of rows) {
		const userId = text(Reflect.get(row, "user_id"));
		const teamId = text(Reflect.get(row, "team_id"));
		const name = text(Reflect.get(row, "name"));
		if (!userId || !teamId || name === null) continue;
		const list = byUser.get(userId) ?? [];
		list.push({ teamId, team: name, group: linked.get(teamId)?.group ?? null });
		byUser.set(userId, list);
	}
	return byUser;
}

/** A uuid, as every member id here is; anything else names no member. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The refusal code of a hand change of a role a group mapping set (#8651 Q4). */
export const ROLE_MANAGED_BY_IDP_CODE = "ROLE_MANAGED_BY_IDP";

/**
 * The sentence a hand change of a mapped member's role is refused with (#8651 Q4, Q5), naming the
 * group when it can.
 */
function roleManagedByIdpMessage(groups: readonly string[]): string {
	const through =
		groups.length === 0
			? "through a group mapping"
			: groups.length === 1
				? `through the group "${groups[0]}"`
				: `through the groups ${groups.map((g) => `"${g}"`).join(", ")}`;
	return (
		`This member's role is set by your identity provider ${through}. ` +
		"Change the group in your identity provider, or remove the mapping in Single sign-on › Group mapping."
	);
}

/**
 * Why a person may not change member `memberId`'s role in org `orgId` by hand, or null when they may
 * (#8651 Q4): refused while a role mapping manages it (`idp_managed_member_role`) and the org holds
 * the `groupMapping` entitlement — with it lapsed, nothing would set the role back, so a hand change
 * stands. An owner is never managed (the reconcile drops an owner's row), so never refused here.
 */
export async function mappedRoleChangeRefusal(
	orgId: string,
	memberId: string,
	entitled: (orgId: string) => Promise<boolean>,
): Promise<string | null> {
	if (!UUID.test(memberId)) return null;
	const rows = await getServiceDb().execute(sql`
		select m.user_id::text as user_id from member m
		join idp_managed_member_role r on r.org_id = m.organization_id and r.user_id = m.user_id
		where m.id = ${memberId}::uuid and m.organization_id = ${orgId}::uuid
		limit 1
	`);
	const userId = text(Reflect.get(rows[0] ?? {}, "user_id"));
	if (!userId) return null;
	if (!(await entitled(orgId))) return null;
	const managed = (await rolesManagedBy(orgId, [userId])).get(userId);
	return roleManagedByIdpMessage(managed?.groups ?? []);
}
