// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { and, asc, count, desc, eq, gte, inArray, max } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { getPdp } from "@/lib/authz";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorizeQuiet } from "@/lib/authz/guard";
import { toPdpRole } from "@/lib/authz/org-access-control";
import { getServiceDb } from "@/lib/db";
import {
	authzActivityLog,
	type IdpGroupSource,
	type IdpMappedMemberRole,
	idpClaimGroup,
	idpClaimGroupMember,
	idpClaimValueSeen,
	idpGroupMapping,
	idpManagedMemberRole,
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
import {
	CLAIM_VALUES_SEEN_CAP,
	GROUP_CLAIM_MISSING_WINDOW_DAYS,
	GROUP_MAPPING_LIST_CAP,
	groupSourceSwitchPreviewSchema,
	linkTeamPreviewSchema,
	type MappingSource,
} from "@/lib/validations/sso-group-mapping";

// THE READS FOR identity-provider group mapping (EDN-E6): the settings, the claim groups, the
// mappings, the SCIM groups a mapping can name, and the link-team preview (spec Q11). EDN-E6-UI
// (#8651) adds the source-switch preview (Q1), the missing-groups-claim notice (Q6) and the claim
// values the providers have sent (Q7). The claim-group and mapping lists are read whole and capped
// at GROUP_MAPPING_LIST_CAP, which every write that adds a row enforces (Q9).
//
// TENANCY. The actor is the one the read router bound for the request's ADDRESS (`lib/rpc/base.ts`);
// every predicate is the actor's org. An input id that names another org's team or group is
// answered exactly as an unknown one.
//
// AUTHORIZATION. The lists and the missing-claim notice answer `member:view`, quietly, as the SSO
// reads do. The two previews answer `member:manage_members`: each is the first half of a write and
// names who would lose a team. The claim values seen answer `member:manage_members` too: they are the
// identity provider's group ids, which a member's read-only view never shows. The plan gate
// (`groupMapping`) is not a refusal of the lists — the page renders the upsell from the bootstrap's
// flag — but it is of the previews.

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
	/**
	 * Who removing it would move: a team link's people on the team who are not owners; a role
	 * mapping's active members, owners aside, that the org's current group source places in its group.
	 */
	people: number;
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
	/**
	 * How many people the org's group source places in the group (owners included). Zero is the case
	 * the dialog warns about (#8651 Q8): linking takes everyone but owners off the team.
	 */
	groupMembers: number;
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
		.orderBy(asc(ssoProvider.providerId), asc(idpClaimGroup.label), asc(idpClaimGroup.id))
		.limit(GROUP_MAPPING_LIST_CAP);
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
	return mappingsOf(actor.orgId);
}

/** Org `orgId`'s mappings, oldest first, with their group, target and the people they move. */
export async function mappingsOf(orgId: string): Promise<GroupMappingRow[]> {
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
		.where(eq(idpGroupMapping.org_id, orgId))
		.orderBy(asc(idpGroupMapping.created_at), asc(idpGroupMapping.id))
		.limit(GROUP_MAPPING_LIST_CAP);

	const scimIds = rows.flatMap((r) => (r.scimGroupId ? [r.scimGroupId] : []));
	const scimNames = new Map<string, string>();
	if (scimIds.length > 0) {
		const named = await db
			.select({ id: scimGroup.id, displayName: scimGroup.displayName })
			.from(scimGroup)
			.where(and(inArray(scimGroup.id, scimIds), eq(scimGroup.provisioningDomainId, orgId)));
		for (const g of named) scimNames.set(g.id, g.displayName);
	}

	const linkedTeamIds = rows.flatMap((r) => (r.teamId ? [r.teamId] : []));
	const teamPeople = await nonOwnerRosterCounts(orgId, linkedTeamIds);
	const { groupSource } = await readGroupPolicy(orgId);
	const active = await activeNonOwnerIds(orgId);

	const mapped = await Promise.all(rows.map(async (r): Promise<GroupMappingRow | null> => {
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
			return null;
		}
		let target: GroupMappingRow["target"];
		let people: number;
		if (r.teamId) {
			target = { kind: "team", teamId: r.teamId, teamName: r.teamName ?? "" };
			people = teamPeople.get(r.teamId) ?? 0;
		} else if (r.memberRole) {
			target = { kind: "role", role: r.memberRole };
			const inGroup = await groupMemberIds(orgId, mappingSourceOf(source), groupSource);
			people = [...inGroup].filter((id) => active.has(id)).length;
		} else {
			return null;
		}
		return { id: r.id, source, target, people, createdAt: r.createdAt.toISOString() };
	}));
	return mapped.filter((m): m is GroupMappingRow => m !== null);
}

/** The mapping source a mapping row's source names. */
function mappingSourceOf(source: GroupMappingRow["source"]): MappingSource {
	return source.kind === "claim"
		? { kind: "claim", claimGroupId: source.claimGroupId }
		: { kind: "scim", scimGroupId: source.scimGroupId };
}

/** How many people on each of `teamIds` are not owners of org `orgId`. */
async function nonOwnerRosterCounts(orgId: string, teamIds: readonly string[]): Promise<Map<string, number>> {
	if (teamIds.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ teamId: teamMember.teamId, role: member.role })
		.from(teamMember)
		.leftJoin(member, and(eq(member.userId, teamMember.userId), eq(member.organizationId, orgId)))
		.where(inArray(teamMember.teamId, [...teamIds]));
	const counts = new Map<string, number>();
	for (const r of rows) {
		if (isOwnerMemberRole(r.role)) continue;
		counts.set(r.teamId, (counts.get(r.teamId) ?? 0) + 1);
	}
	return counts;
}

/** Org `orgId`'s active members who are not owners: the people a mapping can move. */
async function activeNonOwnerIds(orgId: string): Promise<Set<string>> {
	const rows = await getServiceDb()
		.select({ userId: member.userId, role: member.role })
		.from(member)
		.where(and(eq(member.organizationId, orgId), eq(member.status, "active")));
	return new Set(rows.filter((r) => !isOwnerMemberRole(r.role)).map((r) => r.userId));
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
 * (ee/src/group-mapping/reconcile.ts). `asSource` reads it as if the org's source were that one: the
 * source-switch preview's question.
 */
export async function groupMemberIds(
	orgId: string,
	source: MappingSource,
	asSource?: IdpGroupSource,
): Promise<Set<string>> {
	const groupSource = asSource ?? (await readGroupPolicy(orgId)).groupSource;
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

	return { teamId, alreadyLinked: linked !== undefined, wouldRemove, wouldAdd, groupMembers: inGroup.size };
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

/** One linked team in the source-switch preview: who the switch would move. */
export interface SourceSwitchTeam {
	mappingId: string;
	teamId: string;
	teamName: string;
	/** The group the team follows, by name (null for a SCIM group that is gone). */
	group: string | null;
	sourceKind: "claim" | "scim";
	/** People taken off the team: on it, not owners, and not in the group by the new source. */
	wouldRemove: number;
	/** Active members put on it: in the group by the new source, not owners, and not on it. */
	wouldAdd: number;
	/** Whether nobody but owners is left on it afterwards. */
	emptied: boolean;
}

/** One role mapping in the source-switch preview. */
export interface SourceSwitchRole {
	mappingId: string;
	role: IdpMappedMemberRole;
	group: string | null;
	sourceKind: "claim" | "scim";
	/** Active members, owners aside, in its group: by the current source if it stops, the new if it starts. */
	people: number;
}

/** What saving a different group source would change, at once, for every member (#8651 Q1). */
export interface GroupSourceSwitchPreview {
	from: IdpGroupSource;
	to: IdpGroupSource;
	/** The mappings that apply now and would stop: those on the current source's kind of group. */
	stopping: { teams: SourceSwitchTeam[]; roles: SourceSwitchRole[] };
	/** The mappings that would start applying: those on the new source's kind of group. */
	starting: { teams: SourceSwitchTeam[]; roles: SourceSwitchRole[] };
	/** Distinct people taken off at least one team. */
	peopleTakenOff: number;
	/** Teams that lose at least one person. */
	teamsLosingPeople: number;
	/** People whose role goes back to the one they held before a mapping set it. */
	rolesRestored: number;
	/** People whose role a mapping would set to a different one. */
	rolesSet: number;
}

/** The kind of group a source reads, or null for `none`. */
function kindOfSource(source: IdpGroupSource): "claim" | "scim" | null {
	if (source === "sso_claim") return "claim";
	if (source === "scim") return "scim";
	return null;
}

/** The group a mapping row names, by name. */
function groupNameOf(source: GroupMappingRow["source"]): string | null {
	return source.kind === "claim" ? source.label : source.displayName;
}

/** The highest mapped role among `roles`, or null (admin wins over member, as the reconcile decides). */
function highestRole(roles: readonly IdpMappedMemberRole[]): IdpMappedMemberRole | null {
	if (roles.includes("admin")) return "admin";
	return roles.includes("member") ? "member" : null;
}

/**
 * What switching org `orgId`'s group source to `to` would change (#8651 Q1): per linked team, who
 * would be taken off and put on; per role mapping, whom it reaches; and the totals the confirmation
 * names. Reads the same membership the reconcile reads, as if the source were already `to`. Owners
 * are never counted: the identity provider never moves them.
 */
export async function computeGroupSourceSwitchPreview(orgId: string, to: IdpGroupSource): Promise<GroupSourceSwitchPreview> {
	const { groupSource: from } = await readGroupPolicy(orgId);
	const empty: GroupSourceSwitchPreview = {
		from,
		to,
		stopping: { teams: [], roles: [] },
		starting: { teams: [], roles: [] },
		peopleTakenOff: 0,
		teamsLosingPeople: 0,
		rolesRestored: 0,
		rolesSet: 0,
	};
	if (from === to) return empty;
	const db = getServiceDb();
	const mappings = await mappingsOf(orgId);
	const active = await activeNonOwnerIds(orgId);
	const fromKind = kindOfSource(from);
	const toKind = kindOfSource(to);

	const preview = empty;
	const takenOff = new Set<string>();
	const desiredRoles = new Map<string, IdpMappedMemberRole[]>();
	for (const m of mappings) {
		const source = mappingSourceOf(m.source);
		const after = await groupMemberIds(orgId, source, to);
		const bucket = m.source.kind === fromKind ? preview.stopping : m.source.kind === toKind ? preview.starting : null;
		if (m.target.kind === "team") {
			const roster = await teamRoster(orgId, m.target.teamId);
			const nonOwners = roster.filter((r) => !isOwnerMemberRole(r.role));
			const onTeam = new Set(roster.map((r) => r.userId));
			const removed = nonOwners.filter((r) => !after.has(r.userId));
			const added = [...after].filter((id) => active.has(id) && !onTeam.has(id));
			for (const r of removed) takenOff.add(r.userId);
			if (removed.length > 0) preview.teamsLosingPeople += 1;
			if (bucket) {
				bucket.teams.push({
					mappingId: m.id,
					teamId: m.target.teamId,
					teamName: m.target.teamName,
					group: groupNameOf(m.source),
					sourceKind: m.source.kind,
					wouldRemove: removed.length,
					wouldAdd: added.length,
					emptied: nonOwners.length - removed.length + added.length === 0,
				});
			}
			continue;
		}
		const reached = [...after].filter((id) => active.has(id));
		for (const id of reached) desiredRoles.set(id, [...(desiredRoles.get(id) ?? []), m.target.role]);
		if (bucket) {
			const counted = bucket === preview.stopping ? await groupMemberIds(orgId, source, from) : after;
			bucket.roles.push({
				mappingId: m.id,
				role: m.target.role,
				group: groupNameOf(m.source),
				sourceKind: m.source.kind,
				people: [...counted].filter((id) => active.has(id)).length,
			});
		}
	}
	preview.peopleTakenOff = takenOff.size;

	const [members, managed] = await Promise.all([
		db
			.select({ userId: member.userId, role: member.role })
			.from(member)
			.where(and(eq(member.organizationId, orgId), eq(member.status, "active"))),
		db
			.select({ userId: idpManagedMemberRole.user_id, roleBefore: idpManagedMemberRole.role_before })
			.from(idpManagedMemberRole)
			.where(eq(idpManagedMemberRole.org_id, orgId)),
	]);
	const before = new Map(managed.map((r) => [r.userId, r.roleBefore]));
	for (const m of members) {
		if (!active.has(m.userId)) continue;
		const desired = highestRole(desiredRoles.get(m.userId) ?? []);
		if (desired !== null) {
			if (desired !== m.role) preview.rolesSet += 1;
			continue;
		}
		const restore = before.get(m.userId);
		if (restore !== undefined && restore !== m.role) preview.rolesRestored += 1;
	}
	return preview;
}

/**
 * The source-switch preview for the ADDRESSED org (#8651 Q1). `member:manage_members`, and the
 * `groupMapping` entitlement, as the save it previews.
 */
export async function readGroupSourceSwitchPreview(input: { groupSource: IdpGroupSource }): Promise<GroupSourceSwitchPreview> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	if (!getEntitlements(actor).groupMapping) {
		throw new ActionRefusal("entitlement", GROUP_MAPPING_UPSELL, "groupMapping");
	}
	return computeGroupSourceSwitchPreview(actor.orgId, input.groupSource);
}

/** Recent sign-ins that carried no groups claim, for the notice above the claim groups (#8651 Q6). */
export interface GroupClaimMissing {
	/** How many such sign-ins were recorded in the window. */
	count: number;
	/** When the latest was (ISO), or null when there was none. */
	lastAt: string | null;
	/** The window, in days. */
	days: number;
}

/**
 * The sign-ins through the org's SSO providers in the last GROUP_CLAIM_MISSING_WINDOW_DAYS that
 * carried no groups claim (Microsoft Entra's overage among them): a count and the latest time, from
 * the activity entries the claim capture writes (ee/src/group-mapping/claims.ts). Who signed in is not
 * part of the answer; the Activity page has it. `member:view`.
 */
export async function readGroupClaimMissing(): Promise<GroupClaimMissing> {
	const actor = await authorizeQuiet("view", { type: "member" });
	const since = new Date(Date.now() - GROUP_CLAIM_MISSING_WINDOW_DAYS * 24 * 60 * 60 * 1000);
	const [row] = await getServiceDb()
		.select({ n: count(), last: max(authzActivityLog.ts) })
		.from(authzActivityLog)
		.where(
			and(
				eq(authzActivityLog.org_id, actor.orgId),
				eq(authzActivityLog.action, GROUP_CLAIM_MISSING_ACTIVITY),
				gte(authzActivityLog.ts, since),
			),
		);
	return {
		count: row?.n ?? 0,
		lastAt: row?.last ? new Date(row.last).toISOString() : null,
		days: GROUP_CLAIM_MISSING_WINDOW_DAYS,
	};
}

/** The activity action the claim capture records a sign-in without the groups claim under. */
export const GROUP_CLAIM_MISSING_ACTIVITY = "sso_group_claim_missing";

/** A group-claim value one of the org's SSO providers has sent (#8651 Q7). */
export interface ClaimValueSeenRow {
	ssoProviderId: string;
	providerId: string;
	claimValue: string;
	firstSeenAt: string;
	lastSeenAt: string;
	/** Whether a claim group of that provider already reads this value. */
	mapped: boolean;
}

/**
 * The group-claim values the org's SSO providers have sent, newest first, at most
 * CLAIM_VALUES_SEEN_CAP: values only, never who sent them. `member:manage_members`.
 */
export async function readClaimValuesSeen(): Promise<ClaimValueSeenRow[]> {
	const actor = await authorizeQuiet("manage_members", { type: "member" });
	const db = getServiceDb();
	const [seen, groups] = await Promise.all([
		db
			.select({
				ssoProviderId: idpClaimValueSeen.sso_provider_id,
				providerId: ssoProvider.providerId,
				claimValue: idpClaimValueSeen.claim_value,
				firstSeenAt: idpClaimValueSeen.first_seen_at,
				lastSeenAt: idpClaimValueSeen.last_seen_at,
			})
			.from(idpClaimValueSeen)
			.innerJoin(ssoProvider, eq(ssoProvider.id, idpClaimValueSeen.sso_provider_id))
			.where(and(eq(idpClaimValueSeen.org_id, actor.orgId), eq(ssoProvider.organizationId, actor.orgId)))
			.orderBy(desc(idpClaimValueSeen.last_seen_at), asc(idpClaimValueSeen.claim_value))
			.limit(CLAIM_VALUES_SEEN_CAP),
		db
			.select({ ssoProviderId: idpClaimGroup.sso_provider_id, claimValue: idpClaimGroup.claim_value })
			.from(idpClaimGroup)
			.where(eq(idpClaimGroup.org_id, actor.orgId)),
	]);
	const mapped = new Set(groups.map((g) => `${g.ssoProviderId}\u0000${g.claimValue}`));
	return seen.map((v) => ({
		ssoProviderId: v.ssoProviderId,
		providerId: v.providerId,
		claimValue: v.claimValue,
		firstSeenAt: v.firstSeenAt.toISOString(),
		lastSeenAt: v.lastSeenAt.toISOString(),
		mapped: mapped.has(`${v.ssoProviderId}\u0000${v.claimValue}`),
	}));
}

/** The refusal an organization without group mapping is given. */
export const GROUP_MAPPING_UPSELL = "Identity-provider group mapping requires an Enterprise plan.";

/**
 * The group-mapping reads (EDN-E6, EDN-E6-UI). The lists and the missing-claim notice answer
 * `member:view`; the two previews and the claim values seen `member:manage_members`.
 */
export const ssoGroupMappingRouter = {
	bootstrap: query.handler(() => readGroupMappingBootstrap()),
	claimGroups: query.handler(() => readClaimGroups()),
	mappings: query.handler(() => readGroupMappings()),
	scimGroups: query.handler(() => readScimGroups()),
	linkTeamPreview: query.input(linkTeamPreviewSchema).handler(({ input }) => readLinkTeamPreview(input)),
	sourceSwitchPreview: query
		.input(groupSourceSwitchPreviewSchema)
		.handler(({ input }) => readGroupSourceSwitchPreview(input)),
	claimMissing: query.handler(() => readGroupClaimMissing()),
	claimValuesSeen: query.handler(() => readClaimValuesSeen()),
};
