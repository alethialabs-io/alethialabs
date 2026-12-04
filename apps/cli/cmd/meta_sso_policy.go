// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaSsoPolicy is the registry's entries for the enforced SSO policy: the organization's
// enforcement switch and its status (#8657).
//
// The family's commands hang under `alethia sso policy`, which sits in the Organization help group
// through `alethia sso`, and register through the init() of sso_policy.go. None takes a value, so
// none has a form; `on` asks before it can lock members out, and takes --yes with nobody to ask.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaSsoPolicy = []cmdmeta.Meta{
	{
		Path: "alethia sso policy get", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso policy get", Note: "Whether members must sign in through the identity provider"},
			{Cmd: "alethia sso policy get --output json"},
		},
	},
	{
		Path: "alethia sso policy on", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso policy on", Note: "Require single sign-on; you confirm, because it can lock members out"},
			{Cmd: "alethia sso policy on --yes", Note: "Require it from a script"},
			{Cmd: "alethia sso policy on --dry-run", Note: "Say what would change and send nothing"},
		},
	},
	{
		Path: "alethia sso policy off", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sso policy off", Note: "Let members enter however they signed in"},
		},
	},
}
