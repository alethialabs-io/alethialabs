// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaGroupMapping is the registry's entries for IdP group mappings: the claim groups, each group's
// mapping to a team or a member role, the group source and claim settings, and the link-team
// preview (#8658).
//
// The family's commands hang under `alethia sso groups`, which sits in the Organization help group
// through `alethia sso`, and register through the init() of their own group_mapping*.go files.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaGroupMapping = []cmdmeta.Meta{
	{
		Path: "alethia sso groups settings", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups settings", Note: "Where group membership comes from, and the claim it is read from"},
			{Cmd: "alethia sso groups settings --output json"},
		},
	},
	{
		Path: "alethia sso groups set-source", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunServer, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups set-source sso_claim --claim groups", Note: "Read groups from the sign-in's groups claim"},
			{Cmd: "alethia sso groups set-source scim --dry-run", Note: "Preview which mappings stop and start applying, and who leaves each team"},
			{Cmd: "alethia sso groups set-source scim --yes", Note: "Switch from a script, even when it takes people off teams"},
			{Cmd: "alethia sso groups set-source", Note: "Pick the source on a form"},
		},
	},
	{
		Path: "alethia sso groups list", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups list", Note: "The claim groups a mapping can read"},
			{Cmd: "alethia sso groups list --output json"},
		},
	},
	{
		Path: "alethia sso groups seen", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups seen", Note: "The group values your providers sent in recent sign-ins"},
			{Cmd: "alethia sso groups seen --output json"},
		},
	},
	{
		Path: "alethia sso groups create", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups create 5f1c0d2e-entra-group --provider okta --label Engineering", Note: "Add a group the okta provider sends"},
			{Cmd: "alethia sso groups create", Note: "Pick a value your provider sent, or type one, on a form"},
		},
	},
	{
		Path: "alethia sso groups rename", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups rename --group Engineering --label Platform", Note: "Change a group's label; its value stays"},
		},
	},
	{
		Path: "alethia sso groups delete", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups delete --group Engineering", Note: "Delete a group and undo its mappings; you type its label to confirm"},
			{Cmd: "alethia sso groups delete --group Engineering --yes", Note: "Delete it from a script"},
		},
	},
	{
		Path: "alethia sso groups scim-groups", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups scim-groups", Note: "The groups the identity provider pushed over SCIM"},
		},
	},
	{
		Path: "alethia sso groups reconcile", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups reconcile", Note: "Re-apply every mapping to every active member now"},
		},
	},
	{
		Path: "alethia sso groups mappings list", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups mappings list", Note: "Each group's team or member role"},
			{Cmd: "alethia sso groups mappings list --output json"},
		},
	},
	{
		Path: "alethia sso groups mappings add-role", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups mappings add-role --group Engineering --role admin", Note: "Make the group's members admins"},
			{Cmd: "alethia sso groups mappings add-role --scim-group Contractors --role member"},
			{Cmd: "alethia sso groups mappings add-role", Note: "Pick the group and the role on a form"},
		},
	},
	{
		Path: "alethia sso groups mappings link-team", Mutates: true, DryRun: cmdmeta.DryRunServer, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups mappings link-team --team platform --group Engineering --dry-run", Note: "Preview who would join and leave the team"},
			{Cmd: "alethia sso groups mappings link-team --team platform --group Engineering", Note: "Link it; you confirm anyone it takes off the team"},
			{Cmd: "alethia sso groups mappings link-team --team platform --group Engineering --yes", Note: "Link it from a script"},
		},
	},
	{
		Path: "alethia sso groups mappings delete", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso groups mappings delete", Note: "Pick a mapping to delete and undo"},
		},
	},
}
