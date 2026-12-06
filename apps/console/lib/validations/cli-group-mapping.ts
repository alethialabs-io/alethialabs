// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for IdP group mappings: the JSON the `/api/cli/group-mapping` routes answer
// and the `alethia sso groups` commands decode, and the request bodies those routes validate.
//
// `lib/validations/cli-contract.ts` re-exports this module and spreads the two maps below into its
// own, so this feature's schemas live here and the shared contract file is not edited. A route
// imports its response schema from `@/lib/validations/cli-contract` (the OpenAPI drift test counts an
// answer as contracted only through that specifier). Import nothing at runtime from cli-contract.ts:
// it imports this module, and the cycle would leave this module's imports undefined while it loads.
//
// The wire is FLAT where the console's own types are discriminated unions (a mapping's source and
// target): every key is always present and the arm that does not apply is null, so the Go structs
// decode it without a custom unmarshaller and the fixture sampler locks every field.
//
// The bodies are only the wire's shape. The values are checked by the console's own schemas
// (lib/validations/sso-group-mapping.ts), which the server actions run, so the CLI and the console
// refuse the same input with the same sentence.

import { z } from "zod";
import type { ReconcileSummary } from "@/app/server/actions/sso-group-mapping";
import { IDP_GROUP_SOURCES, IDP_MAPPED_MEMBER_ROLES } from "@/lib/db/schema/enterprise-identity";
import type {
	ClaimGroupRow,
	ClaimValueSeenRow,
	GroupClaimMissing,
	GroupMappingBootstrap,
	GroupMappingRow,
	GroupSourceSwitchPreview,
	LinkTeamPreview,
	ScimGroupRow,
	SourceSwitchRole,
	SourceSwitchTeam,
} from "@/lib/rpc/procedures/sso-group-mapping";

/** A count of members or rows. */
const count = z.number().int().nonnegative();

/** One of the organization's SSO providers, which claim groups belong to. */
export const groupMappingProviderWire = z.object({
	id: z.string(),
	provider_id: z.string(),
	type: z.enum(["oidc", "saml", "unknown"]),
});

/** The organization's group-mapping settings and what the commands need around them. */
export const groupMappingSettingsWire = z.object({
	/** Whether the organization's plan includes group mapping. */
	entitled: z.boolean(),
	/** Whether the caller may change mappings and settings (`member:manage_members`). */
	can_manage: z.boolean(),
	/** The one group source that authorizes. */
	group_source: z.enum(IDP_GROUP_SOURCES),
	/** The OIDC claim or SAML attribute read when the source is `sso_claim`. */
	group_claim: z.string(),
	providers: z.array(groupMappingProviderWire),
});

/** A claim group: a value one of the organization's SSO providers sends in its group claim. */
export const claimGroupWire = z.object({
	id: z.string(),
	sso_provider_id: z.string(),
	/** The provider's slug (`okta`). */
	provider_id: z.string(),
	claim_value: z.string(),
	label: z.string(),
	/** How many people the latest sign-ins placed in the group. */
	observed_members: count,
	created_at: z.string(),
});

/** A mapping: the group it reads, and the team or member role it grants. */
export const groupMappingWire = z.object({
	id: z.string(),
	/** `claim` (a claim group) or `scim` (a group the identity provider pushed over SCIM). */
	source_kind: z.enum(["claim", "scim"]),
	/** The claim group's or the SCIM group's id. */
	source_id: z.string(),
	/** The claim group's label, or the SCIM group's display name; null when the SCIM group is gone. */
	source_name: z.string().nullable(),
	/** The claim group's value; null for a SCIM group. */
	claim_value: z.string().nullable(),
	/** `team` (the team follows the group) or `role` (the group's members hold the role). */
	target_kind: z.enum(["team", "role"]),
	team_id: z.string().nullable(),
	team_name: z.string().nullable(),
	role: z.enum(IDP_MAPPED_MEMBER_ROLES).nullable(),
	/**
	 * Who removing it would move: a team link's people on the team who are not owners; a role
	 * mapping's active members, owners aside, in its group by the current group source.
	 */
	people: count,
	created_at: z.string(),
});

/** A SCIM group the identity provider pushed for the organization. */
export const groupMappingScimGroupWire = z.object({ id: z.string(), display_name: z.string() });

/** What re-applying the mappings changed, summed over the members it reconciled. */
export const groupMappingReconcileWire = z.object({
	members: count,
	teams_added: count,
	teams_removed: count,
	roles_set: count,
});

/** A person the link-team preview names. */
export const teamLinkPersonWire = z.object({ user_id: z.string(), name: z.string().nullable(), email: z.string() });

/** What linking a team to a group would change. */
export const teamLinkPreviewWire = z.object({
	team_id: z.string(),
	/** Whether the team is already linked to a group; a second link is refused. */
	already_linked: z.boolean(),
	/** The people who would be taken off the team: on it now, and not in the group. */
	would_remove: z.array(teamLinkPersonWire),
	/** The active members who would be put on the team: in the group, and not on it. */
	would_add: z.array(teamLinkPersonWire),
	/** How many people the group source places in the group; 0 means linking empties the team (owners aside). */
	group_members: count,
});

/** One linked team in the source-switch preview. */
export const sourceSwitchTeamWire = z.object({
	mapping_id: z.string(),
	team_id: z.string(),
	team_name: z.string(),
	/** The group the team follows, by name; null for a SCIM group that is gone. */
	group: z.string().nullable(),
	source_kind: z.enum(["claim", "scim"]),
	/** People taken off the team: on it, not owners, and not in the group by the new source. */
	would_remove: count,
	/** Active members put on it: in the group by the new source, not owners, and not on it. */
	would_add: count,
	/** Whether nobody but owners is left on it afterwards. */
	emptied: z.boolean(),
});

/** One role mapping in the source-switch preview. */
export const sourceSwitchRoleWire = z.object({
	mapping_id: z.string(),
	role: z.enum(IDP_MAPPED_MEMBER_ROLES),
	group: z.string().nullable(),
	source_kind: z.enum(["claim", "scim"]),
	/** Active members, owners aside, in its group: by the current source if it stops, the new if it starts. */
	people: count,
});

/** What saving a different group source would change, at once, for every member. */
export const sourceSwitchPreviewWire = z.object({
	from: z.enum(IDP_GROUP_SOURCES),
	to: z.enum(IDP_GROUP_SOURCES),
	/** The mappings that apply now and would stop. */
	stopping: z.object({ teams: z.array(sourceSwitchTeamWire), roles: z.array(sourceSwitchRoleWire) }),
	/** The mappings that would start applying. */
	starting: z.object({ teams: z.array(sourceSwitchTeamWire), roles: z.array(sourceSwitchRoleWire) }),
	/** Distinct people taken off at least one team. */
	people_taken_off: count,
	/** Teams that lose at least one person. */
	teams_losing_people: count,
	/** People whose role goes back to the one they held before a mapping set it. */
	roles_restored: count,
	/** People whose role a mapping would set to a different one. */
	roles_set: count,
});

/** Recent sign-ins that carried no groups claim: a count and the latest time, never who. */
export const groupClaimMissingWire = z.object({
	count: count,
	last_at: z.string().nullable(),
	/** The window counted, in days. */
	days: count,
});

/** A group-claim value one of the organization's SSO providers has sent: the value only. */
export const claimValueSeenWire = z.object({
	sso_provider_id: z.string(),
	provider_id: z.string(),
	claim_value: z.string(),
	first_seen_at: z.string(),
	last_seen_at: z.string(),
	/** Whether a claim group of that provider already reads this value. */
	mapped: z.boolean(),
});

/** POST /api/cli/group-mapping/source-switch/preview result. */
export const cliSourceSwitchPreviewResponse = z.object({ preview: sourceSwitchPreviewWire });

/** GET /api/cli/group-mapping/claim-missing result. */
export const cliGroupClaimMissingResponse = z.object({ claim_missing: groupClaimMissingWire });

/** GET /api/cli/group-mapping/claim-values result. */
export const cliClaimValuesSeenResponse = z.object({ claim_values: z.array(claimValueSeenWire) });

/** GET /api/cli/group-mapping result. */
export const cliGroupMappingSettingsResponse = z.object({ settings: groupMappingSettingsWire });

/** PUT /api/cli/group-mapping result. */
export const cliGroupMappingSettingsUpdatedResponse = z.object({
	settings: groupMappingSettingsWire,
	/** The SAML providers whose attribute mapping now carries the group claim. */
	saml_providers_updated: count,
	reconciled: groupMappingReconcileWire,
});

/** GET /api/cli/group-mapping/claim-groups result. */
export const cliClaimGroupsResponse = z.object({ claim_groups: z.array(claimGroupWire) });

/** POST /api/cli/group-mapping/claim-groups and PATCH …/claim-groups/:id result. */
export const cliClaimGroupResponse = z.object({ claim_group: claimGroupWire });

/** DELETE /api/cli/group-mapping/claim-groups/:id result. */
export const cliClaimGroupDeletedResponse = z.object({
	deleted: z.literal(true),
	/** The mappings that read the group, deleted and undone first. */
	mappings_removed: count,
});

/** GET /api/cli/group-mapping/mappings result. */
export const cliGroupMappingsResponse = z.object({ mappings: z.array(groupMappingWire) });

/** POST /api/cli/group-mapping/mappings result: the role mapping, and what applying it changed. */
export const cliGroupMappingCreatedResponse = z.object({
	mapping: groupMappingWire,
	reconciled: groupMappingReconcileWire,
});

/** DELETE /api/cli/group-mapping/mappings/:id result: what undoing the mapping changed. */
export const cliGroupMappingDeletedResponse = z.object({
	deleted: z.literal(true),
	undone: groupMappingReconcileWire,
});

/** POST /api/cli/group-mapping/team-links/preview result. */
export const cliTeamLinkPreviewResponse = z.object({ preview: teamLinkPreviewWire });

/** POST /api/cli/group-mapping/team-links result: the link, who was taken off, what was applied. */
export const cliTeamLinkResponse = z.object({
	mapping: groupMappingWire,
	removed: count,
	reconciled: groupMappingReconcileWire,
});

/** GET /api/cli/group-mapping/scim-groups result. */
export const cliGroupMappingScimGroupsResponse = z.object({ scim_groups: z.array(groupMappingScimGroupWire) });

/** POST /api/cli/group-mapping/reconcile result. */
export const cliGroupMappingReconcileResponse = z.object({ reconciled: groupMappingReconcileWire });

// ── the console's rows as the wire ─────────────────────────────────────────────────────────────
//
// One mapping per row type, shared by the routes and the MCP tools, so the CLI and an agent read the
// same shape.

/** The settings as the wire carries them. */
export function settingsWireOf(b: GroupMappingBootstrap): z.input<typeof groupMappingSettingsWire> {
	return {
		entitled: b.groupMapping,
		can_manage: b.canManage,
		group_source: b.groupSource,
		group_claim: b.groupClaim,
		providers: b.providers.map((p) => ({ id: p.id, provider_id: p.providerId, type: p.type })),
	};
}

/** A claim group as the wire carries it. */
export function claimGroupWireOf(g: ClaimGroupRow): z.input<typeof claimGroupWire> {
	return {
		id: g.id,
		sso_provider_id: g.ssoProviderId,
		provider_id: g.providerId,
		claim_value: g.claimValue,
		label: g.label,
		observed_members: g.observedMembers,
		created_at: g.createdAt,
	};
}

/** A mapping as the wire carries it: flat, the arm that does not apply null. */
export function mappingWireOf(m: GroupMappingRow): z.input<typeof groupMappingWire> {
	const source =
		m.source.kind === "claim"
			? { source_kind: "claim" as const, source_id: m.source.claimGroupId, source_name: m.source.label, claim_value: m.source.claimValue }
			: { source_kind: "scim" as const, source_id: m.source.scimGroupId, source_name: m.source.displayName, claim_value: null };
	const target =
		m.target.kind === "team"
			? { target_kind: "team" as const, team_id: m.target.teamId, team_name: m.target.teamName, role: null }
			: { target_kind: "role" as const, team_id: null, team_name: null, role: m.target.role };
	return { id: m.id, ...source, ...target, people: m.people, created_at: m.createdAt };
}

/** A source-switch team as the wire carries it. */
function switchTeamWireOf(t: SourceSwitchTeam): z.input<typeof sourceSwitchTeamWire> {
	return {
		mapping_id: t.mappingId,
		team_id: t.teamId,
		team_name: t.teamName,
		group: t.group,
		source_kind: t.sourceKind,
		would_remove: t.wouldRemove,
		would_add: t.wouldAdd,
		emptied: t.emptied,
	};
}

/** A source-switch role mapping as the wire carries it. */
function switchRoleWireOf(r: SourceSwitchRole): z.input<typeof sourceSwitchRoleWire> {
	return { mapping_id: r.mappingId, role: r.role, group: r.group, source_kind: r.sourceKind, people: r.people };
}

/** The source-switch preview as the wire carries it. */
export function sourceSwitchPreviewWireOf(p: GroupSourceSwitchPreview): z.input<typeof sourceSwitchPreviewWire> {
	return {
		from: p.from,
		to: p.to,
		stopping: { teams: p.stopping.teams.map(switchTeamWireOf), roles: p.stopping.roles.map(switchRoleWireOf) },
		starting: { teams: p.starting.teams.map(switchTeamWireOf), roles: p.starting.roles.map(switchRoleWireOf) },
		people_taken_off: p.peopleTakenOff,
		teams_losing_people: p.teamsLosingPeople,
		roles_restored: p.rolesRestored,
		roles_set: p.rolesSet,
	};
}

/** The missing-groups-claim notice as the wire carries it. */
export function claimMissingWireOf(m: GroupClaimMissing): z.input<typeof groupClaimMissingWire> {
	return { count: m.count, last_at: m.lastAt, days: m.days };
}

/** A claim value seen as the wire carries it. */
export function claimValueSeenWireOf(v: ClaimValueSeenRow): z.input<typeof claimValueSeenWire> {
	return {
		sso_provider_id: v.ssoProviderId,
		provider_id: v.providerId,
		claim_value: v.claimValue,
		first_seen_at: v.firstSeenAt,
		last_seen_at: v.lastSeenAt,
		mapped: v.mapped,
	};
}

/** A SCIM group as the wire carries it. */
export function scimGroupWireOf(g: ScimGroupRow): z.input<typeof groupMappingScimGroupWire> {
	return { id: g.id, display_name: g.displayName };
}

/** A reconcile summary as the wire carries it. */
export function reconcileWireOf(s: ReconcileSummary): z.input<typeof groupMappingReconcileWire> {
	return { members: s.members, teams_added: s.teamsAdded, teams_removed: s.teamsRemoved, roles_set: s.rolesSet };
}

/** The link-team preview as the wire carries it. */
export function previewWireOf(p: LinkTeamPreview): z.input<typeof teamLinkPreviewWire> {
	const person = (x: { userId: string; name: string | null; email: string }) => ({ user_id: x.userId, name: x.name, email: x.email });
	return {
		team_id: p.teamId,
		already_linked: p.alreadyLinked,
		would_remove: p.wouldRemove.map(person),
		would_add: p.wouldAdd.map(person),
		group_members: p.groupMembers,
	};
}

// ── request bodies ──────────────────────────────────────────────────────────────────────────────

/** PUT /api/cli/group-mapping body: the group source, and the claim read when it is `sso_claim`. */
export const groupMappingSettingsBody = z.object({
	group_source: z.enum(IDP_GROUP_SOURCES),
	group_claim: z.string(),
});

/** POST /api/cli/group-mapping/source-switch/preview body: the source a save would switch to. */
export const sourceSwitchPreviewBody = z.object({ group_source: z.enum(IDP_GROUP_SOURCES) });

/** POST /api/cli/group-mapping/claim-groups body. */
export const createClaimGroupBody = z.object({
	sso_provider_id: z.uuid(),
	claim_value: z.string(),
	label: z.string(),
});

/** PATCH /api/cli/group-mapping/claim-groups/:id body: the new label (a value never changes). */
export const renameClaimGroupBody = z.object({ label: z.string() });

/** The group a mapping reads: exactly one of a claim group and a SCIM group, by id. */
const mappingSourceFields = {
	claim_group_id: z.uuid().optional(),
	scim_group_id: z.uuid().optional(),
};

/** Refuses a body that names both a claim group and a SCIM group, or neither. */
function oneSource(body: { claim_group_id?: string; scim_group_id?: string }): boolean {
	return (body.claim_group_id === undefined) !== (body.scim_group_id === undefined);
}

/** The sentence a body naming no group, or two, is refused with. */
const ONE_SOURCE = "Name exactly one group: claim_group_id or scim_group_id";

/** POST /api/cli/group-mapping/mappings body: a group mapped to the member role. */
export const createRoleMappingBody = z
	.object({ ...mappingSourceFields, role: z.enum(IDP_MAPPED_MEMBER_ROLES) })
	.refine(oneSource, ONE_SOURCE);

/** POST /api/cli/group-mapping/team-links/preview body: the team, and the group it would follow. */
export const teamLinkPreviewBody = z
	.object({ ...mappingSourceFields, team_id: z.uuid() })
	.refine(oneSource, ONE_SOURCE);

/**
 * POST /api/cli/group-mapping/team-links body: the preview's input, and the people the preview said
 * would be taken off the team. The link is refused when that is no longer who would be.
 */
export const teamLinkBody = z
	.object({ ...mappingSourceFields, team_id: z.uuid(), confirm_removals: z.array(z.uuid()).max(10_000) })
	.refine(oneSource, ONE_SOURCE);

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const groupMappingCliContract = {
	GroupMappingSettingsResponse: cliGroupMappingSettingsResponse,
	GroupMappingSettingsUpdatedResponse: cliGroupMappingSettingsUpdatedResponse,
	ClaimGroupsResponse: cliClaimGroupsResponse,
	ClaimGroupResponse: cliClaimGroupResponse,
	ClaimGroupDeletedResponse: cliClaimGroupDeletedResponse,
	GroupMappingsResponse: cliGroupMappingsResponse,
	GroupMappingCreatedResponse: cliGroupMappingCreatedResponse,
	GroupMappingDeletedResponse: cliGroupMappingDeletedResponse,
	TeamLinkPreviewResponse: cliTeamLinkPreviewResponse,
	TeamLinkResponse: cliTeamLinkResponse,
	GroupMappingScimGroupsResponse: cliGroupMappingScimGroupsResponse,
	GroupMappingReconcileResponse: cliGroupMappingReconcileResponse,
	SourceSwitchPreviewResponse: cliSourceSwitchPreviewResponse,
	GroupClaimMissingResponse: cliGroupClaimMissingResponse,
	ClaimValuesSeenResponse: cliClaimValuesSeenResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const groupMappingCliFixtures: Record<keyof typeof groupMappingCliContract, string> = {
	GroupMappingSettingsResponse: "group_mapping_settings.json",
	GroupMappingSettingsUpdatedResponse: "group_mapping_settings_updated.json",
	ClaimGroupsResponse: "claim_groups.json",
	ClaimGroupResponse: "claim_group.json",
	ClaimGroupDeletedResponse: "claim_group_deleted.json",
	GroupMappingsResponse: "group_mappings.json",
	GroupMappingCreatedResponse: "group_mapping_created.json",
	GroupMappingDeletedResponse: "group_mapping_deleted.json",
	TeamLinkPreviewResponse: "team_link_preview.json",
	TeamLinkResponse: "team_link.json",
	GroupMappingScimGroupsResponse: "group_mapping_scim_groups.json",
	GroupMappingReconcileResponse: "group_mapping_reconcile.json",
	SourceSwitchPreviewResponse: "group_source_switch_preview.json",
	GroupClaimMissingResponse: "group_claim_missing.json",
	ClaimValuesSeenResponse: "claim_values_seen.json",
};
