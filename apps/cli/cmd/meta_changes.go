// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaChanges is the registry's entries for `alethia changes` (changes.go).
//
// open-pr is idempotent: the control plane keys its render on the project's synced commit and the
// staged rows, so running it again with nothing staged since answers with the same job and branch,
// and once that job ended, with the pull request. It queues a DESIGN_FILE job (long-running: the pull
// request opens after the request returns), which renders a file and applies nothing, so it is not
// destructive.
var metaChanges = []cmdmeta.Meta{
	{Path: "alethia changes", Group: groupDeploy},
	{
		Path: "alethia changes open-pr", Mutates: true, LongRunning: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia changes open-pr --project shop", Note: "Propose what is staged in shop as a pull request against its alethia.yaml"},
			{Cmd: "alethia changes open-pr -p shop --output json", Note: "The render job, the branch and, once opened, the pull request"},
			{Cmd: "alethia changes open-pr -p shop --dry-run", Note: "Name the project and send nothing"},
		},
	},
}
