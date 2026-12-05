// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaScim is the registry's entries for SCIM provisioning (#8659): the status and the URLs to
// configure, the connections and their credentials, a connection's events, and connecting,
// rotating, revoking and disconnecting.
//
// The family's commands hang under `alethia scim`, which sits in the Organization help group, and
// register through the init() of their own scim*.go files. `connect` and `rotate` print a
// credential's token once, so they are `OutputSecret`: the person at the terminal sees it, and the
// CLI's own MCP server never offers them.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaScim = []cmdmeta.Meta{
	{Path: "alethia scim", Group: groupOrganization},
	{
		Path: "alethia scim status", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim status", Note: "Whether SCIM is available, and the URLs your identity provider needs"},
			{Cmd: "alethia scim status --output json"},
		},
	},
	{
		Path: "alethia scim list", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim list", Note: "Each connection, its live credentials and their next expiry"},
			{Cmd: "alethia scim list --output json"},
		},
	},
	{
		Path: "alethia scim show", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim show", Note: "Pick a connection; see its OAuth client id and credentials"},
		},
	},
	{
		Path: "alethia scim events", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim events", Note: "Pick a connection; see its credentials issued and revoked"},
		},
	},
	{
		Path: "alethia scim connect", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputSecret,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim connect --name Okta", Note: "Connect Okta with a bearer token; the token is shown once"},
			{Cmd: "alethia scim connect --name \"Entra ID\" --mode oauth", Note: "Connect the Entra ID gallery app with OAuth client credentials"},
			{Cmd: "alethia scim connect --name Okta --expires-in-days 90 --scope scim.users.read --scope scim.users.write", Note: "A credential that lives 90 days and manages users only"},
			{Cmd: "alethia scim connect --name Okta --dry-run", Note: "Check the input and send nothing"},
		},
	},
	{
		Path: "alethia scim rotate", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputSecret,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim rotate", Note: "Pick a connection and issue its next credential; the token is shown once"},
			{Cmd: "alethia scim rotate --expires-in-days 180"},
		},
	},
	{
		Path: "alethia scim revoke", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim revoke", Note: "Pick an active credential and revoke it; you confirm"},
			{Cmd: "alethia scim revoke --dry-run", Note: "Name the credential and revoke nothing"},
		},
	},
	{
		Path: "alethia scim disconnect", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia scim disconnect", Note: "Pick a connection and decommission it; you confirm"},
		},
	},
}
