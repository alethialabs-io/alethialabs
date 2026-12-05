// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for IdP group mappings (#8658): claim groups, their mapping to a team or a
// member role, the group source and claim settings, and the link-team preview. EDN-E6-UI (#8651) adds
// the source-switch preview, the missing-groups-claim count and the claim values seen.
//
// `lib/ai/mcp/surface.ts` spreads GROUP_MAPPING_TOOLS into the declared surface and
// `lib/ai/mcp/identity/index.ts` dispatches createGroupMappingHandlers below. Every tool follows the
// scope rule in ./contract.ts:
//
//   - a read is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`, `annotations: ACCESS_READ`,
//     and served with `served` over the same server-side reads the console's group-mapping page uses
//     (lib/rpc/procedures/sso-group-mapping.ts), run as the token's actor, so they ask the PDP what the
//     page asks: the lists `member:view`, the preview `member:manage_members` and the plan;
//   - the one write, `request_group_mapping_change`, is a change request: served with
//     `servedAccessChange`, it records the change for a person to approve and calls nothing that
//     changes the setting. Its `change` is described in exactly the input the access-change family
//     (lib/approvals/access-change/families/group-mapping.ts) runs through the console's own write
//     when the person approves;
//   - no field of either is named for a secret, and every output names its fields.
//
// The outputs are the CLI's wire shapes (lib/validations/cli-group-mapping.ts), so an agent and the
// CLI read the same thing. Import nothing from surface.ts except types: it imports this module.

import { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import { type HandledTool, McpToolRefusal, served } from "@/lib/ai/mcp/served";
import type { GroupMappingChange } from "@/lib/approvals/access-change/families/group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { IDP_GROUP_SOURCES, IDP_MAPPED_MEMBER_ROLES } from "@/lib/db/schema/enterprise-identity";
import {
	claimGroupWire,
	claimGroupWireOf,
	claimMissingWireOf,
	claimValueSeenWire,
	claimValueSeenWireOf,
	groupClaimMissingWire,
	groupMappingScimGroupWire,
	groupMappingSettingsWire,
	groupMappingWire,
	mappingWireOf,
	previewWireOf,
	scimGroupWireOf,
	settingsWireOf,
	sourceSwitchPreviewWire,
	sourceSwitchPreviewWireOf,
	teamLinkPreviewWire,
} from "@/lib/validations/cli-group-mapping";
import type { MappingSource } from "@/lib/validations/sso-group-mapping";
import {
	ACCESS_CHANGE_REQUEST,
	ACCESS_CHANGE_SCOPE,
	ACCESS_GROUP,
	ACCESS_READ,
	ACCESS_READ_SCOPE,
	accessChangeInput,
	accessChangeRequestOutput,
} from "./contract";
import { type AccessHandlerDeps, type DescribedChange, servedAccessChange } from "./served";

/** An id the tools take: a uuid, as the console's own schemas take it. */
const id = (what: string) => z.uuid().describe(what);

/** The group a mapping reads: a claim group or a SCIM group, by id. Exactly one. */
const sourceFields = {
	claim_group_id: id("A claim group's id, from list_claim_groups. Give this or scim_group_id.").optional(),
	scim_group_id: id("A SCIM group's id, from list_group_mapping_scim_groups. Give this or claim_group_id.").optional(),
};

/** The changes `request_group_mapping_change` can ask for, one per action. */
const groupMappingChangeInput = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("set_source"),
			group_source: z.enum(IDP_GROUP_SOURCES).describe("Where group membership comes from."),
			group_claim: z.string().max(128).describe("The OIDC claim or SAML attribute that carries the groups, such as groups."),
		})
		.describe("Set the group source and claim. Every active member is then reconciled."),
	z
		.object({
			action: z.literal("create_claim_group"),
			sso_provider_id: id("The SSO provider's id, from get_group_mapping_settings."),
			claim_value: z.string().max(512).describe("The group's value exactly as the identity provider sends it."),
			label: z.string().max(200).describe("A name for people; never matched."),
		})
		.describe("Add a claim group."),
	z
		.object({ action: z.literal("rename_claim_group"), claim_group_id: id("The claim group's id."), label: z.string().max(200) })
		.describe("Rename a claim group. Its value never changes."),
	z
		.object({ action: z.literal("delete_claim_group"), claim_group_id: id("The claim group's id.") })
		.describe("Delete a claim group, after deleting and undoing every mapping that reads it."),
	z
		.object({ action: z.literal("add_role_mapping"), ...sourceFields, role: z.enum(IDP_MAPPED_MEMBER_ROLES) })
		.describe("Give the group's members a member role (admin or member, never owner)."),
	z
		.object({
			action: z.literal("link_team"),
			team_id: id("The team's id."),
			...sourceFields,
			confirm_removals: z
				.array(z.uuid())
				.max(10_000)
				.describe("The user ids preview_team_link listed in would_remove. The link is refused if they changed."),
		})
		.describe("Link a team to a group, so the team follows the group. Call preview_team_link first."),
	z
		.object({ action: z.literal("delete_mapping"), mapping_id: id("The mapping's id, from list_group_mappings.") })
		.describe("Delete a mapping and undo what it gave."),
	z.object({ action: z.literal("reconcile") }).describe("Re-apply every mapping to every active member now."),
]);

/** The declared tools of this feature, in listing order. */
export const GROUP_MAPPING_TOOLS = {
	get_group_mapping_settings: {
		title: "Get group-mapping settings",
		description:
			"Read where the organization's group membership comes from (none, scim or sso_claim), the claim read when it is sso_claim, whether its plan includes group mapping, whether the caller may change it, and the SSO providers claim groups belong to.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: groupMappingSettingsWire,
		replaces: [],
	},
	list_claim_groups: {
		title: "List claim groups",
		description:
			"List the organization's claim groups: the values its SSO providers send in their group claim that a mapping can read, with how many people the latest sign-ins placed in each.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ claim_groups: z.array(claimGroupWire) }),
		replaces: [],
	},
	list_group_mappings: {
		title: "List group mappings",
		description:
			"List the organization's group mappings, oldest first: the group each one reads (a claim group or a SCIM group) and the team it links or the member role it gives.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ mappings: z.array(groupMappingWire) }),
		replaces: [],
	},
	list_group_mapping_scim_groups: {
		title: "List SCIM groups for mappings",
		description: "List the groups the identity provider pushed over SCIM for the organization. A mapping reads one of these while the group source is scim.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ scim_groups: z.array(groupMappingScimGroupWire) }),
		replaces: [],
	},
	preview_team_link: {
		title: "Preview linking a team to a group",
		description:
			"Show what linking a team to a group would change: who would be taken off the team and who put on it. Owners are never moved. Changes nothing. Needs the caller to be allowed to manage members, and the group-mapping plan.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({ team_id: id("The team's id."), ...sourceFields }),
		outputSchema: teamLinkPreviewWire,
		replaces: [],
	},
	preview_group_source_switch: {
		title: "Preview switching the group source",
		description:
			"Show what switching the organization's group source (none, scim or sso_claim) would change at once, for every member: per linked team how many people would be taken off and put on and whether only owners would be left, per role mapping how many people it reaches, and the totals. Owners are never moved. Changes nothing. Call it before asking for a set_source change, and say what it found. Needs the caller to be allowed to manage members, and the group-mapping plan.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({ group_source: z.enum(IDP_GROUP_SOURCES).describe("The source a change would switch to.") }),
		outputSchema: sourceSwitchPreviewWire,
		replaces: [],
	},
	get_group_claim_missing: {
		title: "Count sign-ins without a groups claim",
		description:
			"Count the sign-ins through the organization's SSO providers in the last seven days that carried no groups claim, and say when the latest was. Such a sign-in gives the person no mapped group, so mappings take away what they gave. Microsoft Entra leaves the claim out past 150 groups (SAML) or 200 (OIDC). Never says who.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: groupClaimMissingWire,
		replaces: [],
	},
	list_claim_values_seen: {
		title: "List group-claim values seen",
		description:
			"List the group-claim values the organization's SSO providers have sent in sign-ins, newest first, at most 200, each with whether a claim group already reads it. Use one as claim_value when asking for a create_claim_group change. Values only: never who sent them. Needs the caller to be allowed to manage members.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ claim_values: z.array(claimValueSeenWire) }),
		replaces: [],
	},
	request_group_mapping_change: {
		title: "Request a group-mapping change",
		description:
			"Ask a person to approve one change to the organization's IdP group mappings: the group source and claim, a claim group, a role mapping, a team link, a mapping's deletion, or a reconcile. Nothing changes until a person approves it in the console; give them approve_url. A team link removes people from the team, so call preview_team_link first and pass its would_remove ids as confirm_removals. A source change can empty linked teams, so call preview_group_source_switch first; the approver sees the same preview.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ change: groupMappingChangeInput }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type GroupMappingToolName = keyof typeof GROUP_MAPPING_TOOLS;

/** The reads behind the tools, loaded when a tool is called so the declarations stay light. */
const reads = () => import("@/lib/rpc/procedures/sso-group-mapping");

/** The group a source's fields name, in the console's input. Exactly one is refused otherwise. */
function sourceOf(fields: { claim_group_id?: string; scim_group_id?: string }): MappingSource {
	if (fields.claim_group_id !== undefined && fields.scim_group_id === undefined) {
		return { kind: "claim", claimGroupId: fields.claim_group_id };
	}
	if (fields.scim_group_id !== undefined && fields.claim_group_id === undefined) {
		return { kind: "scim", scimGroupId: fields.scim_group_id };
	}
	throw new McpToolRefusal("invalid_input", "Name exactly one group: claim_group_id or scim_group_id.");
}

/** The name of a source, for the sentence the approver reads. */
function sourceName(fields: { claim_group_id?: string; scim_group_id?: string }): string {
	return fields.claim_group_id !== undefined ? `claim group ${fields.claim_group_id}` : `SCIM group ${fields.scim_group_id}`;
}

/**
 * The change a person is asked to approve, in the access-change family's input, and the sentence the
 * approval page shows for it.
 */
function describeGroupMappingChange(change: z.output<typeof groupMappingChangeInput>): DescribedChange {
	const described = (summary: string, value: GroupMappingChange): DescribedChange => ({ summary, change: value });
	switch (change.action) {
		case "set_source":
			return described(`Set the group source to ${change.group_source} (claim "${change.group_claim}") and re-apply every mapping.`, {
				action: "set_source",
				groupSource: change.group_source,
				groupClaim: change.group_claim,
			});
		case "create_claim_group":
			return described(`Add claim group "${change.label}" (value "${change.claim_value}") for SSO provider ${change.sso_provider_id}.`, {
				action: "create_claim_group",
				ssoProviderId: change.sso_provider_id,
				claimValue: change.claim_value,
				label: change.label,
			});
		case "rename_claim_group":
			return described(`Rename claim group ${change.claim_group_id} to "${change.label}".`, {
				action: "rename_claim_group",
				id: change.claim_group_id,
				label: change.label,
			});
		case "delete_claim_group":
			return described(`Delete claim group ${change.claim_group_id}, and delete and undo every mapping that reads it.`, {
				action: "delete_claim_group",
				id: change.claim_group_id,
			});
		case "add_role_mapping":
			return described(`Give the members of ${sourceName(change)} the ${change.role} role.`, {
				action: "add_role_mapping",
				source: sourceOf(change),
				role: change.role,
			});
		case "link_team":
			return described(
				`Link team ${change.team_id} to ${sourceName(change)}, taking ${change.confirm_removals.length} person(s) off the team.`,
				{ action: "link_team", teamId: change.team_id, source: sourceOf(change), confirmRemovals: change.confirm_removals },
			);
		case "delete_mapping":
			return described(`Delete group mapping ${change.mapping_id} and undo what it gave.`, {
				action: "delete_mapping",
				id: change.mapping_id,
			});
		case "reconcile":
			return described("Re-apply every group mapping to every active member now.", { action: "reconcile" });
	}
}

/** The handler of each of this feature's tools, over `deps`. */
export function createGroupMappingHandlers(deps: AccessHandlerDeps): Record<GroupMappingToolName, HandledTool> {
	const tools = GROUP_MAPPING_TOOLS;
	return {
		get_group_mapping_settings: served(tools.get_group_mapping_settings, async (_input, ctx) =>
			settingsWireOf(await runWithActor(ctx.actor, async () => (await reads()).readGroupMappingBootstrap())),
		),
		list_claim_groups: served(tools.list_claim_groups, async (_input, ctx) => ({
			claim_groups: (await runWithActor(ctx.actor, async () => (await reads()).readClaimGroups())).map(claimGroupWireOf),
		})),
		list_group_mappings: served(tools.list_group_mappings, async (_input, ctx) => ({
			mappings: (await runWithActor(ctx.actor, async () => (await reads()).readGroupMappings())).map(mappingWireOf),
		})),
		list_group_mapping_scim_groups: served(tools.list_group_mapping_scim_groups, async (_input, ctx) => ({
			scim_groups: (await runWithActor(ctx.actor, async () => (await reads()).readScimGroups())).map(scimGroupWireOf),
		})),
		preview_team_link: served(tools.preview_team_link, async (input, ctx) => {
			const source = sourceOf(input);
			const preview = await runWithActor(ctx.actor, async () =>
				(await reads()).readLinkTeamPreview({ teamId: input.team_id, source }),
			);
			return previewWireOf(preview);
		}),
		preview_group_source_switch: served(tools.preview_group_source_switch, async (input, ctx) =>
			sourceSwitchPreviewWireOf(
				await runWithActor(ctx.actor, async () =>
					(await reads()).readGroupSourceSwitchPreview({ groupSource: input.group_source }),
				),
			),
		),
		get_group_claim_missing: served(tools.get_group_claim_missing, async (_input, ctx) =>
			claimMissingWireOf(await runWithActor(ctx.actor, async () => (await reads()).readGroupClaimMissing())),
		),
		list_claim_values_seen: served(tools.list_claim_values_seen, async (_input, ctx) => ({
			claim_values: (await runWithActor(ctx.actor, async () => (await reads()).readClaimValuesSeen())).map(
				claimValueSeenWireOf,
			),
		})),
		request_group_mapping_change: servedAccessChange(
			"group_mapping",
			"request_group_mapping_change",
			tools.request_group_mapping_change,
			deps,
			(input) => describeGroupMappingChange(input.change),
		),
	};
}
