// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaProposal is the registry's entries for `alethia proposal` (proposal.go).
//
// accept, reject and place change the proposal and, for accept, the project's staged changes; none
// of them applies anything or queues a job. None is idempotent as a command: each one names the
// revision it read, and the decision moves the revision on, so running the same line twice reads the
// new revision and decides again (a change already accepted stays accepted).
var metaProposal = []cmdmeta.Meta{
	{Path: "alethia proposal", Group: groupDeploy},
	{
		Path: "alethia proposal show", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia proposal show --project shop", Note: "What the last scan proposes for shop, change by change"},
			{Cmd: "alethia proposal show -p shop --output json", Note: "The whole proposal, with each change's settings"},
		},
	},
	{
		Path: "alethia proposal accept", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia proposal accept database:main --project shop", Note: "Accept one change and stage it"},
			{Cmd: "alethia proposal accept --all -p shop --env staging", Note: "Accept every undecided change into the staging environment"},
			{Cmd: "alethia proposal accept --all -p shop --dry-run", Note: "Name the changes and send nothing"},
		},
	},
	{
		Path: "alethia proposal reject", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia proposal reject cache:sessions --project shop", Note: "Reject one change; it is staged nowhere"},
			{Cmd: "alethia proposal reject --all -p shop", Note: "Reject every undecided change"},
		},
	},
	{
		Path: "alethia proposal place", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia proposal place -p shop --account prod-aws --region eu-west-1", Note: "Price the proposal on another account and region"},
		},
	},
}
