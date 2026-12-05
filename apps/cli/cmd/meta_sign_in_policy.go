// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaSignInPolicy is the registry's entries for the sign-in policy (#8661): the second-factor
// requirement, phishing-resistant factors only, IdP MFA, and the absolute and idle session
// lifetimes.
//
// The family's commands hang under `alethia sign-in-policy`, which sits in the Organization help
// group, and register through the init() of sign_in_policy.go. `set` takes values, so it has a form
// (sign_in_policy_fields.go); tightening the policy asks first, and takes --yes with nobody to ask.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaSignInPolicy = []cmdmeta.Meta{
	{Path: "alethia sign-in-policy", Group: groupOrganization},
	{
		Path: "alethia sign-in-policy get", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sign-in-policy get", Note: "The second-factor requirement, the session lifetimes and what the plan includes"},
			{Cmd: "alethia sign-in-policy get --output json"},
		},
	},
	{
		Path: "alethia sign-in-policy set", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia sign-in-policy set", Note: "Change the policy in a form that starts from the current one"},
			{Cmd: "alethia sign-in-policy set --require-second-factor on --yes", Note: "Require a second factor from a script; members without one are stepped up"},
			{Cmd: "alethia sign-in-policy set --session-max-age 12h --session-idle 30m", Note: "Sessions live 12 hours at most and end after 30 idle minutes"},
			{Cmd: "alethia sign-in-policy set --session-idle none --dry-run", Note: "Say what would change and send nothing"},
		},
	},
}
