// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// TestDeploy_TheEmptyParentIsRegisteredAndNeverListed pins the beta seams parent (#10663): `alethia
// deploy` hangs under the root with no subcommands, and while it has none it is in neither the root's
// help nor `alethia describe`.
func TestDeploy_TheEmptyParentIsRegisteredAndNeverListed(t *testing.T) {
	applyCommandMeta()
	if deployCmd.Parent() != rootCmd {
		t.Fatal("deploy is not registered under the root")
	}
	if n := len(deployCmd.Commands()); n != 0 {
		t.Fatalf("deploy has %d subcommands; this test pins the empty parent", n)
	}
	if !deployCmd.Hidden {
		t.Error("an empty deploy parent is listed")
	}
	if help := helpOf(t, rootCmd); strings.Contains(help, "\n  deploy ") {
		t.Errorf("the root's help lists the empty deploy parent:\n%s", help)
	}
	for _, c := range describeCommands().Commands {
		if c.Path == "alethia deploy" || strings.HasPrefix(c.Path, "alethia deploy ") {
			t.Errorf("describe lists %q", c.Path)
		}
	}
}

// TestDeploy_ASubcommandListsTheParent proves the parent is listed once a subcommand is registered,
// so the first deploy lane does not have to edit deploy.go to show it.
func TestDeploy_ASubcommandListsTheParent(t *testing.T) {
	sub := &cobra.Command{Use: "probe-for-test", Run: func(*cobra.Command, []string) {}}
	deployCmd.AddCommand(sub)
	t.Cleanup(func() {
		deployCmd.RemoveCommand(sub)
		applyCommandMeta()
	})
	applyCommandMeta()
	if deployCmd.Hidden {
		t.Error("deploy stays hidden with a subcommand registered")
	}
}
