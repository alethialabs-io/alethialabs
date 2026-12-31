// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/spf13/cobra"
)

// deployCmd is `alethia deploy`, the parent of the commands that work with an environment's
// deployments: shipping an image, listing, reading, comparing, rolling back and restarting them, and
// previews. The beta seams change (#10663) created it with no subcommands, so each beta lane adds its
// own subcommand in its own file (deploy_<name>.go) and never edits this one.
//
// A subcommand file registers itself in its init():
//
//	deployCmd.AddCommand(deployImageCmd)
//	deploySubcommandMeta = append(deploySubcommandMeta, cmdmeta.Meta{Path: "alethia deploy image", …})
//
// While it has no subcommand it is never listed (metaDeploy), so neither the root's help nor
// `alethia describe` shows an empty group.
var deployCmd = &cobra.Command{
	Use:   "deploy",
	Short: "Work with an environment's deployments",
	Long: `Works with the deployments of a project's environments: the applications Alethia delivers to
their clusters. Each subcommand names what it does.`,
	Args: cobra.NoArgs,
}

// deploySubcommandMeta is the registry's entries for the subcommands of `alethia deploy`, appended
// by each subcommand's own file in its init() (Go runs a package's init functions before main, so
// every entry is in place before commandRegistry reads it).
var deploySubcommandMeta []cmdmeta.Meta

// metaDeploy is the registry's entries for `alethia deploy` and its subcommands. The parent sits in
// the Deploy help group and is listed only once a subcommand is registered under it.
func metaDeploy() []cmdmeta.Meta {
	parent := cmdmeta.Meta{Path: "alethia deploy", Group: groupDeploy, Hidden: len(deployCmd.Commands()) == 0}
	return append([]cmdmeta.Meta{parent}, deploySubcommandMeta...)
}

func init() {
	rootCmd.AddCommand(deployCmd)
}
