// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// The fields of the `alethia scim` commands (#8659): what each takes, said once, read by the forms,
// the refusals and the docs tables on docsScimPage.
//
// They join orgFields from this file's init rather than from the shared table, so this unit adds its
// rows without editing a list another unit owns, and they answer to the guards every orgFields row
// answers to: a field names a real flag or positional (hyg_cli_orgform_test.go), and the docs table
// after `{/* fieldspec: <command> */}` mirrors the spec. Nothing reads orgFields while package
// variables are initialized for these commands: every lookup below runs inside a command, after init.

// docsScimPage is the reference page of the SCIM commands, from the repository root.
const docsScimPage = "apps/docs/content/docs/reference/cli/identity/scim.mdx"

// The SCIM commands that take a value, by path.
const (
	scimCmdConnect    = "alethia scim connect"
	scimCmdShow       = "alethia scim show"
	scimCmdEvents     = "alethia scim events"
	scimCmdRotate     = "alethia scim rotate"
	scimCmdRevoke     = "alethia scim revoke"
	scimCmdDisconnect = "alethia scim disconnect"
)

// Field keys of the SCIM commands.
const (
	scimKeyConnection = "scim-connection"
	scimKeyCredential = "scim-credential"
	scimKeyExpiry     = "scim-expires-in-days"
	scimKeyScopes     = "scim-scopes"
	scimKeyName       = "scim-name"
	scimKeyMode       = "scim-mode"
)

// The descriptions more than one command shares.
const (
	scimConnectionDescription = "Which SCIM connection; on a terminal, pick it from the organization's connections"
	scimExpiryDescription     = "How many days the new credential lives, from 1 to 365; a year when left out"
	scimScopesDescription     = "What the new credential may do: scim.users.read, scim.users.write, scim.groups.read, scim.groups.write; all four when left out"
)

// scimFields are the SCIM commands' fields, in each command's form order.
var scimFields = []orgField{
	{
		Command: scimCmdConnect, Key: scimKeyName, Title: "Name",
		Description: "What your team calls this identity provider, such as Okta; shown in the console and in Activity",
		Flag:        "name", Page: docsScimPage,
	},
	{
		Command: scimCmdConnect, Key: scimKeyMode, Title: "How it signs in",
		Description: "bearer (a bearer token: Okta and most SCIM 2.0 providers) or oauth (OAuth client credentials: the Microsoft Entra ID gallery app); bearer when left out",
		Flag:        "mode", Page: docsScimPage,
	},
	{
		Command: scimCmdConnect, Key: scimKeyExpiry, Title: "Expires in (days)",
		Description: scimExpiryDescription, Flag: "expires-in-days", Page: docsScimPage,
	},
	{
		Command: scimCmdConnect, Key: scimKeyScopes, Title: "Scopes",
		Description: scimScopesDescription, Flag: "scope", Page: docsScimPage,
	},
	{
		Command: scimCmdShow, Key: scimKeyConnection, Title: "Connection",
		Description: scimConnectionDescription, Arg: "[connection]", Page: docsScimPage,
	},
	{
		Command: scimCmdEvents, Key: scimKeyConnection, Title: "Connection",
		Description: scimConnectionDescription, Arg: "[connection]", Page: docsScimPage,
	},
	{
		Command: scimCmdRotate, Key: scimKeyConnection, Title: "Connection",
		Description: scimConnectionDescription, Arg: "[connection]", Page: docsScimPage,
	},
	{
		Command: scimCmdRotate, Key: scimKeyExpiry, Title: "Expires in (days)",
		Description: scimExpiryDescription, Flag: "expires-in-days", Page: docsScimPage,
	},
	{
		Command: scimCmdRotate, Key: scimKeyScopes, Title: "Scopes",
		Description: scimScopesDescription, Flag: "scope", Page: docsScimPage,
	},
	{
		Command: scimCmdRevoke, Key: scimKeyCredential, Title: "Credential",
		Description: "Which credential to revoke; on a terminal, pick it from the organization's active credentials",
		Arg:         "[credential]", Page: docsScimPage,
	},
	{
		Command: scimCmdRevoke, Key: scimKeyConnection, Title: "Connection",
		Description: "The credential's connection; looked up from the credential when left out",
		Flag:        "connection", Page: docsScimPage,
	},
	{
		Command: scimCmdDisconnect, Key: scimKeyConnection, Title: "Connection",
		Description: scimConnectionDescription, Arg: "[connection]", Page: docsScimPage,
	},
}

func init() {
	orgFields = append(orgFields, scimFields...)
}
