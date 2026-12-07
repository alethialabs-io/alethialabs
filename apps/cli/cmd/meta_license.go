// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaLicense is the registry's entries for the instance license of a self-managed instance
// (#8937): its status, and checking a license before installing it.
//
// The family's commands hang under `alethia license`, which sits in the Organization help group
// beside billing, and register through the init() of license.go. Neither changes anything: `check`
// stores nothing, so it is idempotent and has no dry run. `check` takes a file, and asks for its path
// on a terminal when none is given.
var metaLicense = []cmdmeta.Meta{
	{Path: "alethia license", Group: groupOrganization},
	{
		Path: "alethia license status", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia license status", Note: "The instance license's status, tier, expiry and what it unlocks"},
			{Cmd: "alethia license status --output json"},
		},
	},
	{
		Path: "alethia license check", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia license check ./license.txt", Note: "Whether this instance can use the license, and how to install it"},
			{Cmd: "alethia license check", Note: "Asks for the file on a terminal"},
		},
	},
}
