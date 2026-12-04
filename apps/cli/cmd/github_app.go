// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// The GitHub App commands (GIT-G8). Read-only by design: a self-hosted instance's App is created
// in the console by an instance admin, because GitHub's manifest flow ends with a person clicking
// Create GitHub App on github.com. The CLI says where things stand and prints the link.

var githubCmd = &cobra.Command{
	Use:   "github",
	Short: "Inspect this instance's GitHub integration",
	Long: `Inspect this instance's GitHub integration.

'alethia github app status' says whether this instance has its GitHub App and
where to manage it.`,
}

var githubAppCmd = &cobra.Command{
	Use:   "app",
	Short: "Inspect this instance's GitHub App",
	Long: `Inspect this instance's GitHub App: the App that reads repositories, plans
pull requests and reports checks for git-managed projects.`,
}

var githubAppStatusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show whether this instance has its GitHub App, and where to manage it",
	Long: `Show whether this instance has its GitHub App: its name, the GitHub account
that owns it, its app id and, for instance admins, whether GitHub's webhook has
been verified. It also prints the console link to the GitHub connector.

Nothing is created or changed. A self-hosted instance's App is created in the
console by an instance admin (ALETHIA_INSTANCE_ADMINS), because GitHub needs a
person to click Create GitHub App; open the printed link to do that.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(asAuthRequired(err))
			return
		}
		if err := runGitHubAppStatus(api.NewClient(token), printer.Out, outputFormat(cmd)); err != nil {
			fail(err)
		}
	},
}

// orDash is a value, or the dash a card shows for none.
func orDash(v *string) string {
	if v == nil || *v == "" {
		return ui.SymbolDash
	}
	return *v
}

// runGitHubAppStatus reads the status and renders it as a card, json or Field/Value csv rows.
func runGitHubAppStatus(c apiClient, out io.Writer, format string) error {
	status, err := c.GetGitHubAppStatus()
	if err != nil {
		return err
	}
	registered := "no"
	if status.Registered {
		registered = "yes"
	}
	rows := [][]string{
		{"Deployment", status.Deployment},
		{"GitHub App", registered},
	}
	if status.Registered {
		rows = append(rows,
			[]string{"Name", orDash(status.Name)},
			[]string{"Owner", orDash(status.Owner)},
			[]string{"App id", orDash(status.AppID)},
		)
	}
	if status.Webhook != nil {
		webhook := status.Webhook.State
		if status.Webhook.CheckedAt != nil {
			webhook = fmt.Sprintf("%s (%s)", webhook, *status.Webhook.CheckedAt)
		}
		rows = append(rows, []string{"Webhook", webhook})
	}
	rows = append(rows, []string{"Manage", orDash(status.ManageURL)})
	return ui.RenderCard(out, format, "alethia · github app status", rows, status)
}

func init() {
	githubAppCmd.AddCommand(githubAppStatusCmd)
	githubCmd.AddCommand(githubAppCmd)
	rootCmd.AddCommand(githubCmd)
}
