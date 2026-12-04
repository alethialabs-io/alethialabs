// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// The fields of the `alethia sso groups` commands (#8658): what each takes, said once, read by the
// forms, the refusals and the docs tables on docsGroupMappingPage.
//
// `sso` is one of the org group's roots (org_fields.go), so these commands answer to every guard of
// that group — a field names a real flag or positional, an input-taking command has a field, and the
// docs table mirrors the spec. They join orgFields from this file's init rather than from the shared
// table, so this unit adds its rows without editing a list another unit owns. Nothing reads orgFields
// while package variables are initialized for these commands: every lookup below runs inside a
// command, after init.

// docsGroupMappingPage is the reference page of the group-mapping commands, from the repository root.
const docsGroupMappingPage = "apps/docs/content/docs/reference/cli/identity/group-mapping.mdx"

// The group-mapping commands, by path.
const (
	gmCmdSetSource = "alethia sso groups set-source"
	gmCmdCreate    = "alethia sso groups create"
	gmCmdRename    = "alethia sso groups rename"
	gmCmdDelete    = "alethia sso groups delete"
	gmCmdAddRole   = "alethia sso groups mappings add-role"
	gmCmdLinkTeam  = "alethia sso groups mappings link-team"
	gmCmdUnmap     = "alethia sso groups mappings delete"
)

// Field keys of the group-mapping commands.
const (
	gmKeySource    = "group-source"
	gmKeyClaim     = "group-claim"
	gmKeyValue     = "claim-value"
	gmKeyProvider  = "sso-provider"
	gmKeyLabel     = "label"
	gmKeyGroup     = "claim-group"
	gmKeyScimGroup = "scim-group"
	gmKeyRole      = "member-role"
	gmKeyTeam      = "team"
	gmKeyMapping   = "mapping"
)

// The descriptions more than one command shares.
const (
	gmGroupDescription     = "The claim group the mapping reads; its label, its value, or its id"
	gmScimGroupDescription = "Instead of a claim group: the SCIM group the mapping reads; its name or its id"
	gmPickGroupDescription = "Which claim group; name it by its label or its value"
)

// groupMappingFields are the group-mapping commands' fields, in each command's form order.
var groupMappingFields = []orgField{
	{
		Command: gmCmdSetSource, Key: gmKeySource, Title: "Group source",
		Description: "Where group membership comes from: none, scim, or sso_claim (the group claim of an SSO sign-in)",
		Arg:         "[source]", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdSetSource, Key: gmKeyClaim, Title: "Group claim",
		Description: "The OIDC claim or SAML attribute that carries the groups, read when the source is sso_claim",
		Flag:        "claim", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdCreate, Key: gmKeyValue, Title: "Group value",
		Description: "The group's value exactly as the identity provider sends it, such as an Entra object id",
		Arg:         "[value]", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdCreate, Key: gmKeyProvider, Title: "SSO provider",
		Description: "The SSO provider that sends the group; its provider id, such as okta",
		Flag:        "provider", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdCreate, Key: gmKeyLabel, Title: "Label",
		Description: "A name for the group, for people only; it is never matched",
		Flag:        "label", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdRename, Key: gmKeyGroup, Title: "Claim group",
		Description: gmPickGroupDescription,
		Arg:         "[id]", Selector: "group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdRename, Key: gmKeyLabel, Title: "New label",
		Description: "The group's new name; its value never changes",
		Flag:        "label", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdDelete, Key: gmKeyGroup, Title: "Claim group",
		Description: gmPickGroupDescription,
		Arg:         "[id]", Selector: "group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdAddRole, Key: gmKeyGroup, Title: "Claim group",
		Description: gmGroupDescription, Flag: "group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdAddRole, Key: gmKeyScimGroup, Title: "SCIM group",
		Description: gmScimGroupDescription, Flag: "scim-group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdAddRole, Key: gmKeyRole, Title: "Member role",
		Description: "The role the group's members hold: admin or member, never owner",
		Flag:        "role", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdLinkTeam, Key: gmKeyTeam, Title: "Team",
		Description: "The team that follows the group; its name or its id",
		Flag:        "team", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdLinkTeam, Key: gmKeyGroup, Title: "Claim group",
		Description: gmGroupDescription, Flag: "group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdLinkTeam, Key: gmKeyScimGroup, Title: "SCIM group",
		Description: gmScimGroupDescription, Flag: "scim-group", Page: docsGroupMappingPage,
	},
	{
		Command: gmCmdUnmap, Key: gmKeyMapping, Title: "Mapping",
		Description: "Which mapping to delete; pick it from the organization's mappings",
		Arg:         "[id]", Page: docsGroupMappingPage,
	},
}

func init() {
	orgFields = append(orgFields, groupMappingFields...)
}
