// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, asc, eq, inArray } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getServiceDb } from "@/lib/db";
import {
	type IdpGroupSource,
	type IdpMappedMemberRole,
	idpClaimGroup,
	idpClaimGroupMember,
	idpGroupMapping,
	member,
	orgSignInPolicy,
	scimGroup,
	scimGroupMember,
	scimUser,
	ssoProvider,
	team,
	teamMember,
	user,
} from "@/lib/db/schema";
import { query } from "@/lib/rpc/base";
import { ssoProviderType } from "@/lib/rpc/procedures/sso";
import { linkTeamPreviewSchema, type MappingSource } from "@/lib/validations/sso-group-mapping";

// THE READS FOR identity-provider group mapping (EDN-E6): the settings, the claim groups, the
// mappings, the SCIM groups a mapping can name, and the link-team preview (spec Q11).
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// every predicate is the actor's org. An input id that names another org's team or group is
// answered exactly as an unknown one.
//
// AUTHORIZATION. The lists answer `member:view`, quietly, as the SSO reads do. The preview answers
// `member:manage_members`: it is the first half of a write and names who would lose a team. The
// plan gate (`groupMapping`) is not a refusal of the lists — the page renders the upsell from the
// bootstrap's flag — but it is of the preview.

/** The group-mapping settings and what the page needs around them. */
export interface GroupMappingBootstrap {
	/** The `groupMapping` entitlement. */
	groupMapping: boolean;
	/** Whether the caller may change mappings and settings (`member:manage_members`). */
	canManage: boolean;
	/** The one group source that authorizes (spec Q12). */
	groupSource: IdpGroupSource;
	/** The OIDC claim or SAML attribute read when the source is `sso_claim`. */
	groupClaim: string;
	/** The org's SSO providers, which claim groups belong to. */
	providers: { id: string; providerId: string; type: "oidc" | "saml" | "unknown" }[];
}

/** One claim group, with how many people the latest sign-ins placed in it. */
export interface ClaimGroupRow {
	id: string;
	ssoProviderId: string;
	providerId: string;
	claimValue: string;
	label: string;
	observedMembers: number;
	createdAt: string;
}

/** One mapping: the group it reads and what it grants. */
export interface GroupMappingRow {
	id: string;
	source:
		| { kind: "claim"; claimGroupId: string; label: string; claimValue: string }
		| { kind: "scim"; scimGroupId: string; displayName: string | null };
	target: { kind: "team"; teamId: string; teamName: string } | { kind: "role"; role: IdpMappedMemberRole };
	createdAt: string;
}

/** One SCIM group the identity provider pushed for the org. */
export interface ScimGroupRow {
	id: string;
	displayName: string;
}

/** A person the link-team preview names. */
export interface PreviewPerson {
	userId: string;
	name: string | null;
	email: string;
}

/** What linking a team to a group would change (spec Q11). */
export interface LinkTeamPreview {
	teamId: string;
	/** Whether the team is already linked to a group; a second link is refused. */
	alreadyLinked: boolean;
	/** The people who would be taken off the team: on it now, and not in the group. */
	wouldRemove: PreviewPerson[];
	/** The active members who would be put on the team: in the group, and not on it. */
	wouldAdd: PreviewPerson[];
}

/** The org's group source and claim; the defaults when it has no policy row. */
export async function readGroupPolicy(orgId: string): Promise<{ groupSource: IdpGroupSource; groupClaim: string }> {
	const [row] = await getServiceDb()
		.select({ groupSource: orgSignInPolicy.group_source, groupClaim: orgSignInPolicy.group_claim })
		.from(orgSignInPolicy)
		.where(eq(orgSignInPolicy.org_id, orgId))
		.limit(1);
	return row ?? { groupSource: "none", groupClaim: "groups" };
}

/** The settings, the entitlement, the caller's manage permission and the org's providers. `member:view`. */
export async function readGroupMappingBootstrap(): Promise<GroupMappingBootstrap> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const [policy, decision, providers] = await Promise.all([
		readGroupPolicy(actor.orgId),
		getPdp().can(actor, "manage_members", { type: "member" }),
		getServiceDb()
			.select({
				id: ssoProvider.id,
				providerId: ssoProvider.providerId,
				oidcConfig: ssoProvider.oidcConfig,
				samlConfig: ssoProvider.samlConfig,
			})
			.from(ssoProvider)
			.where(eq(ssoProvider.organizationId, actor.orgId))
			.orderBy(ssoProvider.providerId),
	]);
	return {
		groupMapping: getEntitlements(actor).groupMapping,
		canManage: decision.allowed,
		groupSource: policy.groupSource,
		groupClaim: policy.groupClaim,
		providers: providers.map((p) => ({
			id: p.id,
			providerId: p.providerId,
			type: ssoProviderType(p.oidcConfig, p.samlConfig),
		})),
	};
}

/** The org's claim groups, by provider then label. `member:view`. */
export async function readClaimGroups(): Promise<ClaimGroupRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const db = getServiceDb();
	const groups = await db
		.select({
			id: idpClaimGroup.id,
			ssoProviderId: idpClaimGroup.sso_provider_id,
			providerId: ssoProvider.providerId,
			claimValue: idpClaimGroup.claim_value,
			label: idpClaimGroup.label,
			createdAt: idpClaimGroup.created_at,
		})
		.from(idpClaimGroup)
		.innerJoin(ssoProvider, eq(ssoProvider.id, idpClaimGroup.sso_provider_id))
		.where(eq(idpClaimGroup.org_id, actor.orgId))
		.orderBy(asc(ssoProvider.providerId), asc(idpClaimGroup.label), asc(idpClaimGroup.id));
	const observed = await db
		.select({ groupId: idpClaimGroupMember.group_id })
		.from(idpClaimGroupMember)
		.where(eq(idpClaimGroupMember.org_id, actor.orgId));
	const counts = new Map<string, number>();
	for (const row of observed) counts.set(row.groupId, (counts.get(row.groupId) ?? 0) + 1);
	return groups.map((g) => ({
		...g,
		observedMembers: counts.get(g.id) ?? 0,
		createdAt: g.createdAt.toISOString(),
	}));
}

/** The org's mappings, oldest first, with their group and target named. `member:view`. */
export async function readGroupMappings(): Promise<GroupMappingRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const db = getServiceDb();
	const rows = await db
		.select({
			id: idpGroupMapping.id,
			scimGroupId: idpGroupMapping.scim_group_id,
			claimGroupId: idpGroupMapping.claim_group_id,
			teamId: idpGroupMapping.team_id,
			memberRole: idpGroupMapping.member_role,
			createdAt: idpGroupMapping.created_at,
			claimLabel: idpClaimGroup.label,
			claimValue: idpClaimGroup.claim_value,
			teamName: team.name,
		})
		.from(idpGroupMapping)
		.leftJoin(idpClaimGroup, eq(idpClaimGroup.id, idpGroupMapping.claim_group_id))
		.leftJoin(team, eq(team.id, idpGroupMapping.team_id))
		.where(eq(idpGroupMapping.org_id, actor.orgId))
		.orderBy(asc(idpGroupMapping.created_at), asc(idpGroupMapping.id));

	const scimIds = rows.flatMap((r) => (r.scimGroupId ? [r.scimGroupId] : []));
	const scimNames = new Map<string, string>();
	if (scimIds.length > 0) {
		const named = await db
			.select({ id: scimGroup.id, displayName: scimGroup.displayName })
			.from(scimGroup)
			.where(and(inArray(scimGroup.id, scimIds), eq(scimGroup.provisioningDomainId, actor.orgId)));
		for (const g of named) scimNames.set(g.id, g.displayName);
	}

	return rows.flatMap((r): GroupMappingRow[] => {
		let source: GroupMappingRow["source"];
		if (r.claimGroupId) {
			source = {
				kind: "claim",
				claimGroupId: r.claimGroupId,
				label: r.claimLabel ?? "",
				claimValue: r.claimValue ?? "",
			};
		} else if (r.scimGroupId) {
			source = { kind: "scim", scimGroupId: r.scimGroupId, displayName: scimNames.get(r.scimGroupId) ?? null };
		} else {
			return [];
		}
		let target: GroupMappingRow["target"];
		if (r.teamId) target = { kind: "team", teamId: r.teamId, teamName: r.teamName ?? "" };
		else if (r.memberRole) target = { kind: "role", role: r.memberRole };
		else return [];
		return [{ id: r.id, source, target, createdAt: r.createdAt.toISOString() }];
	});
}

/** The SCIM groups the identity provider pushed for the org, by name. `member:view`. */
export async function readScimGroups(): Promise<ScimGroupRow[]> {
	const actor = await authorizeQuiet("view", { type: "member" });
	return getServiceDb()
		.select({ id: scimGroup.id, displayName: scimGroup.displayName })
		.from(scimGroup)
		.where(eq(scimGroup.provisioningDomainId, actor.orgId))
		.orderBy(asc(scimGroup.displayName), asc(scimGroup.id));
}

/**
 * Whether `source` names a group of org `orgId`: a claim group of one of its providers, or a SCIM
 * group of its provisioning domain.
 */
export async function sourceInOrg(orgId: string, source: MappingSource): Promise<boolean> {
	const db = getServiceDb();
	if (source.kind === "claim") {
		const [row] = await db
			.select({ id: idpClaimGroup.id })
			.from(idpClaimGroup)
			.where(and(eq(idpClaimGroup.id, source.claimGroupId), eq(idpClaimGroup.org_id, orgId)))
			.limit(1);
		return row !== undefined;
	}
	const [row] = await db
		.select({ id: scimGroup.id })
		.from(scimGroup)
		.where(and(eq(scimGroup.id, source.scimGroupId), eq(scimGroup.provisioningDomainId, orgId)))
		.limit(1);
	return row !== undefined;
}

/**
 * The users the org's one group source places in `source`'s group. A group of the other kind than
 * the source — or any group while the source is `none` — has nobody in it, as the reconcile reads it
 * (ee/src/group-mapping/reconcile.ts).
 */
export async function groupMemberIds(orgId: string, source: MappingSource): Promise<Set<string>> {
	const { groupSource } = await readGroupPolicy(orgId);
	const db = getServiceDb();
	if (source.kind === "claim") {
		if (groupSource !== "sso_claim") return new Set();
		const rows = await db
			.select({ userId: idpClaimGroupMember.user_id })
			.from(idpClaimGroupMember)
			.where(and(eq(idpClaimGroupMember.group_id, source.claimGroupId), eq(idpClaimGroupMember.org_id, orgId)));
		return new Set(rows.map((r) => r.userId));
	}
	if (groupSource !== "scim") return new Set();
	const rows = await db
		.select({ userId: scimUser.userId })
		.from(scimGroupMember)
		.innerJoin(scimUser, eq(scimUser.id, scimGroupMember.scimUserId))
		.innerJoin(scimGroup, eq(scimGroup.id, scimGroupMember.groupId))
		.where(
			and(
				eq(scimGroupMember.groupId, source.scimGroupId),
				eq(scimUser.active, true),
				eq(scimGroup.provisioningDomainId, orgId),
			),
		);
	return new Set(rows.map((r) => r.userId));
}

/** Whether a stored member role is an owner's (immune to the identity provider, Q10/Q18). */
export function isOwnerMemberRole(role: string | null): boolean {
	return role !== null && toPdpRole(role) === "owner";
}

/** The people on team `teamId` of org `orgId` with their membership in the org (null when none). */
export async function teamRoster(
	orgId: string,
	teamId: string,
): Promise<{ userId: string; name: string | null; email: string; role: string | null }[]> {
	return getServiceDb()
		.select({ userId: teamMember.userId, name: user.name, email: user.email, role: member.role })
		.from(teamMember)
		.innerJoin(user, eq(user.id, teamMember.userId))
		.leftJoin(member, and(eq(member.userId, teamMember.userId), eq(member.organizationId, orgId)))
		.where(eq(teamMember.teamId, teamId))
		.orderBy(asc(user.email));
}

/**
 * What linking team `teamId` of org `orgId` to `source`'s group would change. Owners are neither
 * removed nor added: the identity provider never touches an owner. Null when the team or the group
 * is not the org's.
 */
export async function computeLinkTeamPreview(
	orgId: string,
	teamId: string,
	source: MappingSource,
): Promise<LinkTeamPreview | null> {
	const db = getServiceDb();
	const [t] = await db
		.select({ id: team.id })
		.from(team)
		.where(and(eq(team.id, teamId), eq(team.organizationId, orgId)))
		.limit(1);
	if (!t || !(await sourceInOrg(orgId, source))) return null;

	const [linked] = await db
		.select({ id: idpGroupMapping.id })
		.from(idpGroupMapping)
		.where(and(eq(idpGroupMapping.org_id, orgId), eq(idpGroupMapping.team_id, teamId)))
		.limit(1);
	const inGroup = await groupMemberIds(orgId, source);
	const roster = await teamRoster(orgId, teamId);
	const onTeam = new Set(roster.map((r) => r.userId));

	const wouldRemove = roster
		.filter((r) => !isOwnerMemberRole(r.role) && !inGroup.has(r.userId))
		.map(({ userId, name, email }) => ({ userId, name, email }));

	const candidates = inGroup.size
		? await db
				.select({ userId: member.userId, role: member.role, name: user.name, email: user.email })
				.from(member)
				.innerJoin(user, eq(user.id, member.userId))
				.where(
					and(
						eq(member.organizationId, orgId),
						eq(member.status, "active"),
						inArray(member.userId, [...inGroup]),
					),
				)
				.orderBy(asc(user.email))
		: [];
	const wouldAdd = candidates
		.filter((c) => !isOwnerMemberRole(c.role) && !onTeam.has(c.userId))
		.map(({ userId, name, email }) => ({ userId, name, email }));

	return { teamId, alreadyLinked: linked !== undefined, wouldRemove, wouldAdd };
}

/**
 * The link-team preview for the ADDRESSED org (spec Q11). `member:manage_members`, and the
 * `groupMapping` entitlement. A team or group of another org is not found.
 */
export async function readLinkTeamPreview(input: { teamId: string; source: MappingSource }): Promise<LinkTeamPreview> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!getEntitlements(actor).groupMapping) {
		throw new ActionRefusal("entitlement", GROUP_MAPPING_UPSELL, "groupMapping");
	}
	const preview = await computeLinkTeamPreview(actor.orgId, input.teamId, input.source);
	if (!preview) throw new ActionRefusal("not-found", "Team or group not found.");
	return preview;
}

/** The refusal an organization without group mapping is given. */
export const GROUP_MAPPING_UPSELL = "Identity-provider group mapping requires an Enterprise plan.";

/** The group-mapping reads (EDN-E6). The lists answer `member:view`; the preview `member:manage_members`. */
export const ssoGroupMappingRouter = {
	bootstrap: query.handler(() => readGroupMappingBootstrap()),
	claimGroups: query.handler(() => readClaimGroups()),
	mappings: query.handler(() => readGroupMappings()),
	scimGroups: query.handler(() => readScimGroups()),
	linkTeamPreview: query.input(linkTeamPreviewSchema).handler(({ input }) => readLinkTeamPreview(input)),
};
