// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia agent connections` — the agent apps YOU connected to this organization (Settings →
// Connected agents in the console): the OAuth grants you gave Claude, Cursor or another MCP client.
//
// The name. `agent list` and `agent get` read agent IDENTITIES, a different object; `alethia grants`
// is the organization's access grants (who holds which role). "connections" is the console's word
// ("Connected agents", Disconnect) and keeps both of those apart. `revoke` is what happens to an
// OAuth grant, and what the console's Disconnect does to it.
//
// Only your own: the routes refuse a service token, whose user is only the profile that minted it.

// agentConnectionsRevokeYes is the --yes opt-in.
var agentConnectionsRevokeYes bool

var agentConnectionsCmd = &cobra.Command{
	Use:     "connections",
	Aliases: []string{"connection"},
	Short:   "List and disconnect the agent apps you connected",
	Long: `The agent apps you connected to the active organization — Claude, Cursor, or any other
MCP client you signed in to Alethia with — as Settings → Connected agents shows them. List them,
and disconnect one you no longer use. Only your own connections: a service token cannot reach
them. This is not ` + "`alethia agent list`" + `, which reads agent identities.`,
}

var agentConnectionsListCmd = &cobra.Command{
	Use:   "list",
	Short: "List the agent apps you connected",
	Long: `List the agent apps you connected to the active organization: each one's name, what it may
do (its scopes), the projects it may reach, and when you connected it.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		client := api.NewClient(token)
		if err := runListCommand(cmd, agentConnectionListView, client.ListAgentConnections); err != nil {
			fail(err)
		}
	},
}

// agentConnectionListView is how `agent connections list` is drawn.
var agentConnectionListView = listView[api.AgentConnection]{
	Spinner: "Fetching connected agents...",
	Title:   "connected agents",
	Empty:   "You have not connected an agent app to this organization. `alethia agent setup` configures one.",
	Columns: []string{"Agent", "Scopes", "Projects", "Connected", "ID"},
	Rows:    agentConnectionRows,
}

// agentConnectionRows projects each connected agent into a row for one output format.
func agentConnectionRows(items []api.AgentConnection, format string) [][]string {
	rows := make([][]string, len(items))
	for i, g := range items {
		projects := "All projects"
		if g.ProjectIDs != nil {
			projects = fmt.Sprintf("%d", len(g.ProjectIDs))
		}
		rows[i] = []string{
			g.Name,
			strings.Join(g.Scopes, " "),
			ui.Cell(format, strings.Join(g.ProjectIDs, " "), projects),
			ui.Cell(format, g.ConnectedAt, ui.RelativeTime(g.ConnectedAt)),
			g.ID,
		}
	}
	return rows
}

var agentConnectionsRevokeCmd = &cobra.Command{
	Use:   "revoke [connection-id]",
	Short: "Disconnect an agent app you connected",
	Long: `Disconnect one of the agent apps you connected, as the console's Disconnect does: its access
ends now and it must be connected again to come back. The disconnect is recorded in Activity.

Name it by its id (from ` + "`alethia agent connections list`" + `), or omit it for a picker. The
command asks first; pass --yes to skip the question.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		p := resultPrinter(cmd)
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		id := ""
		if len(args) == 1 {
			id = args[0]
		}
		if err := runAgentConnectionRevoke(p, api.NewClient(token), id, agentConnectionsRevokeYes); err != nil {
			fail(err)
		}
	},
}

// agentConnectionRevoker is what `agent connections revoke` needs of the control plane.
type agentConnectionRevoker interface {
	ListAgentConnections() ([]api.AgentConnection, error)
	RevokeAgentConnection(id string) error
}

// runAgentConnectionRevoke resolves the connection, asks, and revokes it.
func runAgentConnectionRevoke(p *Printer, client agentConnectionRevoker, id string, yes bool) error {
	name := id
	if id == "" {
		if err := requireInteractiveForm(); err != nil {
			return inputRequiredError(err, "no connection given: pass its id, from `alethia agent connections list`")
		}
		var list []api.AgentConnection
		var err error
		runSpinner("Fetching connected agents...", func() { list, err = client.ListAgentConnections() })
		if err != nil {
			return governanceError(err)
		}
		if len(list) == 0 {
			return refusal(clierr.CodeNotFound, "", "you have not connected an agent app to this organization")
		}
		options := make([]huh.Option[int], len(list))
		for i, g := range list {
			options[i] = huh.NewOption(fmt.Sprintf("%s — connected %s", g.Name, ui.RelativeTime(g.ConnectedAt)), i)
		}
		chosen := -1
		if err := runHuhForm(huh.NewGroup(
			huh.NewSelect[int]().Title("Disconnect which agent?").Options(options...).Value(&chosen),
		)); err != nil {
			return formError(err)
		}
		if chosen < 0 || chosen >= len(list) {
			return invalidInputError("no connection selected")
		}
		id, name = list[chosen].ID, list[chosen].Name
	}

	ok, err := confirmChange(yes, "alethia agent connections revoke "+id, fmt.Sprintf("Disconnect %s?", name),
		"Its access ends now. It has to be connected again to come back.")
	if err != nil || !ok {
		return err
	}
	runSpinner("Disconnecting...", func() { err = client.RevokeAgentConnection(id) })
	if err != nil {
		return governanceError(err)
	}
	return p.Result(MutationResult{ID: id, Kind: "agent_connection", Action: ResultDeleted}, func(w io.Writer) {
		ui.SuccessTo(w, "Disconnected "+name)
	})
}

func init() {
	addYesFlag(agentConnectionsRevokeCmd, &agentConnectionsRevokeYes)
	agentConnectionsCmd.AddCommand(agentConnectionsListCmd)
	agentConnectionsCmd.AddCommand(agentConnectionsRevokeCmd)
	agentCmd.AddCommand(agentConnectionsCmd)
}
