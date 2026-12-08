// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	type OpenApiOperation,
	type OperationPermission,
	type OperationResponse,
	ok,
	serverError,
} from "@/lib/openapi/operation-kit";
import {
	cliClaimGroupDeletedResponse,
	cliClaimGroupResponse,
	cliClaimGroupsResponse,
	cliClaimValuesSeenResponse,
	cliGroupClaimMissingResponse,
	cliGroupMappingCreatedResponse,
	cliGroupMappingDeletedResponse,
	cliGroupMappingReconcileResponse,
	cliGroupMappingScimGroupsResponse,
	cliGroupMappingSettingsResponse,
	cliGroupMappingSettingsUpdatedResponse,
	cliGroupMappingsResponse,
	cliSourceSwitchPreviewResponse,
	cliTeamLinkPreviewResponse,
	cliTeamLinkResponse,
	createClaimGroupBody,
	createRoleMappingBody,
	groupMappingSettingsBody,
	renameClaimGroupBody,
	sourceSwitchPreviewBody,
	teamLinkBody,
	teamLinkPreviewBody,
} from "@/lib/validations/cli-contract";

/** The 402 a write answers when the organization's plan or licence does not include group mapping. */
const planRequired: OperationResponse = {
	status: 402,
	description: "Identity-provider group mapping needs an Enterprise plan. The organization's plan or licence does not include it.",
};

/** What every write states about where its rules come from. */
const SAME_WRITE =
	"The same write the console's group-mapping settings make: the caller needs `member:manage_members` (an owner or admin), the organization needs the Enterprise group-mapping entitlement (402 otherwise), and a refusal is the console's, in its words.";

/** The permission every read asks. */
const VIEW: OperationPermission = { action: "view", resource: "member" };

/** The permission every write asks. */
const MANAGE: OperationPermission = { action: "manage_members", resource: "member" };

/** The answers every write can give, after its success. */
const WRITE_REFUSALS: readonly OperationResponse[] = [badRequest, planRequired, forbidden, notFound, conflict, serverError];

/**
 * The `/api/cli/group-mapping` operations: IdP group mappings — claim groups, their mapping to a team
 * or a member role, the group source and claim, and the link-team preview and confirm. The routes call
 * the same server-side code as the console's `sso-group-mapping` page and actions; there is no second
 * implementation. Spread into `OPERATIONS` by lib/openapi/operations.ts.
 */
export const GROUP_MAPPING_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/group-mapping",
		operationId: "getGroupMappingSettings",
		tag: "Access",
		summary: "Get the group-mapping settings",
		description:
			"The organization's group source (`none`, `scim` or `sso_claim`) and the claim read when it is `sso_claim`, whether its plan includes group mapping, whether the caller may change it, and the SSO providers claim groups belong to.",
		permission: VIEW,
		responses: [ok(cliGroupMappingSettingsResponse, "The settings."), forbidden, serverError],
	},
	{
		method: "put",
		path: "/api/cli/group-mapping",
		operationId: "updateGroupMappingSettings",
		tag: "Access",
		summary: "Set the group source and claim",
		description: `${SAME_WRITE} While the source is \`sso_claim\`, the claim is written into every SAML provider's attribute mapping. Every active member is then reconciled: a changed source applies the other kind's mappings, or none.`,
		permission: MANAGE,
		body: groupMappingSettingsBody,
		responses: [ok(cliGroupMappingSettingsUpdatedResponse, "Saved, and applied to every active member."), ...WRITE_REFUSALS],
	},
	{
		method: "get",
		path: "/api/cli/group-mapping/claim-groups",
		operationId: "listClaimGroups",
		tag: "Access",
		summary: "List claim groups",
		description: "The values the organization's SSO providers send in their group claim that a mapping can read, by provider then label, each with how many people the latest sign-ins placed in it.",
		permission: VIEW,
		responses: [ok(cliClaimGroupsResponse, "The claim groups."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/claim-groups",
		operationId: "createClaimGroup",
		tag: "Access",
		summary: "Add a claim group",
		description: `${SAME_WRITE} The value is matched exactly, as the identity provider sends it. A provider of another organization is answered with 404; a value the provider already has, with 409.`,
		permission: MANAGE,
		body: createClaimGroupBody,
		responses: [ok(cliClaimGroupResponse, "Added.", 201), ...WRITE_REFUSALS],
	},
	{
		method: "patch",
		path: "/api/cli/group-mapping/claim-groups/{id}",
		operationId: "renameClaimGroup",
		tag: "Access",
		summary: "Rename a claim group",
		description: `${SAME_WRITE} Only the label changes; the value never does, because the mappings and the sign-ins match on it.`,
		permission: MANAGE,
		pathParameters: { id: "The claim group id." },
		body: renameClaimGroupBody,
		responses: [ok(cliClaimGroupResponse, "The group as saved."), ...WRITE_REFUSALS],
	},
	{
		method: "delete",
		path: "/api/cli/group-mapping/claim-groups/{id}",
		operationId: "deleteClaimGroup",
		tag: "Access",
		summary: "Delete a claim group",
		description: `${SAME_WRITE} Every mapping that reads the group is deleted and undone first.`,
		permission: MANAGE,
		pathParameters: { id: "The claim group id." },
		responses: [ok(cliClaimGroupDeletedResponse, "Deleted."), ...WRITE_REFUSALS],
	},
	{
		method: "get",
		path: "/api/cli/group-mapping/mappings",
		operationId: "listGroupMappings",
		tag: "Access",
		summary: "List group mappings",
		description: "The organization's mappings, oldest first: the group each reads and the team or member role it grants.",
		permission: VIEW,
		responses: [ok(cliGroupMappingsResponse, "The mappings."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/mappings",
		operationId: "createRoleMapping",
		tag: "Access",
		summary: "Map a group to the member role",
		description: `${SAME_WRITE} Name exactly one group: \`claim_group_id\` or \`scim_group_id\`. The role is \`admin\` or \`member\`, never owner. Every active member is then reconciled, so the group's members hold the role at once.`,
		permission: MANAGE,
		body: createRoleMappingBody,
		responses: [ok(cliGroupMappingCreatedResponse, "Mapped, and applied.", 201), ...WRITE_REFUSALS],
	},
	{
		method: "delete",
		path: "/api/cli/group-mapping/mappings/{id}",
		operationId: "deleteGroupMapping",
		tag: "Access",
		summary: "Delete a group mapping",
		description: `${SAME_WRITE} What the mapping gave is undone: a linked team's members (owners aside) are taken off it, and a role mapping's members get back the role they held before, where no other mapping applies. A team link can be removed after the organization's licence lapses (it needs only \`member:manage_members\`), because it is the one way out of a team the identity provider still manages; a role mapping cannot.`,
		permission: MANAGE,
		pathParameters: { id: "The mapping id." },
		responses: [ok(cliGroupMappingDeletedResponse, "Deleted and undone."), ...WRITE_REFUSALS],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/team-links/preview",
		operationId: "previewTeamLink",
		tag: "Access",
		summary: "Preview linking a team to a group",
		description:
			"What linking the team to the group would change: who would be taken off the team (on it now, not in the group) and who would be put on it. Owners are never moved. Changes nothing. It needs `member:manage_members` and the group-mapping entitlement, because it names who would lose a team.",
		permission: MANAGE,
		body: teamLinkPreviewBody,
		responses: [ok(cliTeamLinkPreviewResponse, "The preview."), badRequest, planRequired, forbidden, notFound, serverError],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/team-links",
		operationId: "linkTeamToGroup",
		tag: "Access",
		summary: "Link a team to a group",
		description: `${SAME_WRITE} The confirm of the preview: \`confirm_removals\` names the people the preview said would be taken off the team. When that is no longer who would be, the link is refused with 409 and code \`preview_stale\`, and nothing changes. A team already linked to a group is refused with 409.`,
		permission: MANAGE,
		body: teamLinkBody,
		responses: [ok(cliTeamLinkResponse, "Linked, and applied.", 201), ...WRITE_REFUSALS],
	},
	{
		method: "get",
		path: "/api/cli/group-mapping/scim-groups",
		operationId: "listGroupMappingScimGroups",
		tag: "Access",
		summary: "List the SCIM groups a mapping can read",
		description: "The groups the identity provider pushed over SCIM for the organization, by name.",
		permission: VIEW,
		responses: [ok(cliGroupMappingScimGroupsResponse, "The SCIM groups."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/source-switch/preview",
		operationId: "previewGroupSourceSwitch",
		tag: "Access",
		summary: "Preview switching the group source",
		description:
			"What saving a different group source would change at once, for every member: per linked team, how many people would be taken off and put on and whether only owners would be left; per role mapping, how many people it reaches; and the totals. Owners are never moved. Changes nothing. It needs `member:manage_members` and the group-mapping entitlement, because it says who would lose a team.",
		permission: MANAGE,
		body: sourceSwitchPreviewBody,
		responses: [ok(cliSourceSwitchPreviewResponse, "The preview."), badRequest, planRequired, forbidden, serverError],
	},
	{
		method: "get",
		path: "/api/cli/group-mapping/claim-missing",
		operationId: "getGroupClaimMissing",
		tag: "Access",
		summary: "Count recent sign-ins without a groups claim",
		description:
			"How many sign-ins through the organization's SSO providers in the last seven days carried no groups claim (Microsoft Entra leaves it out past 150 groups in SAML or 200 in OIDC), and when the latest was. It never says who; the activity log does.",
		permission: VIEW,
		responses: [ok(cliGroupClaimMissingResponse, "The count and the latest time."), forbidden, serverError],
	},
	{
		method: "get",
		path: "/api/cli/group-mapping/claim-values",
		operationId: "listClaimValuesSeen",
		tag: "Access",
		summary: "List the group-claim values the providers have sent",
		description:
			"The group-claim values the organization's SSO providers have sent in sign-ins, newest first, at most 200, each with whether a claim group already reads it. Values only: it never says who sent them. It needs `member:manage_members`, because the values are the identity provider's group ids.",
		permission: MANAGE,
		responses: [ok(cliClaimValuesSeenResponse, "The values."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/group-mapping/reconcile",
		operationId: "reconcileGroupMappings",
		tag: "Access",
		summary: "Re-apply the group mappings now",
		description: `${SAME_WRITE} Every active member is reconciled against the mappings, as the daily sweep does.`,
		permission: MANAGE,
		responses: [ok(cliGroupMappingReconcileResponse, "Applied."), planRequired, forbidden, conflict, serverError],
	},
];
