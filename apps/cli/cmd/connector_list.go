// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/bubbles/table"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

var connectorListColumns = []string{"Provider", "Account", "Connected"}

// connectionListColumns are the columns of the full list. The first three are the cloud list's,
// in its order and with its rendering, so a script reading a column by position reads the same
// cell it always did; kind and state are added after them.
var connectionListColumns = []string{"Provider", "Account", "Connected", "Kind", "State"}

// connectionKinds are the values --kind takes: the Connectors page's groups, in its order. They
// are the wire's `kind` values (apps/console/lib/validations/cli-connections.ts).
var connectionKinds = []string{"cloud", "git", "registry", "chart_repo", "secrets", "observability", "dns"}

// connectionStates are the values --state takes: the wire's `state` values.
var connectionStates = []string{
	"connected", "degraded", "testing", "failed", "expired", "unverified", "suspended", "pending_owner",
}

var (
	// connectorListKind is --kind: list one kind of connection.
	connectorListKind string
	// connectorListState is --state: list connections in one state.
	connectorListState string
)

var connectorListCmd = &cobra.Command{
	Use:   "list",
	Short: "List the organization's connections",
	Long: `List every connection of the active organization, with its state: cloud accounts,
your own git sign-ins, the GitHub App's installations, GitLab and Bitbucket bot
credentials, and API-key connectors (registries, chart repositories, secret stores,
observability and DNS). It is the same list the console's Connectors page shows.

Narrow it with --kind (cloud, git, registry, chart_repo, secrets, observability, dns)
and --state (connected, degraded, testing, failed, expired, unverified, suspended,
pending_owner). Read a connection's id with --output json, and its details with
` + "`alethia connector show`" + `. On a terminal the table can be sorted and navigated.

A cloud account's Account cell is the label a project names its cloud account by. Against a
control plane that predates this list, only the verified cloud accounts are listed.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		p := resultPrinter(cmd)
		filter, err := connectionFilterFromFlags(connectorListKind, connectorListState)
		if err != nil {
			fail(err)
		}
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		if filter, err = connectionKindFor(cmd, filter); err != nil {
			fail(formError(err))
		}
		if err := runConnectorList(cmd, p, api.NewClient(token), filter); err != nil {
			fail(err)
		}
	},
}

// connectionLister is what `connector list` needs of the control plane: the full list, and the
// cloud-only list an older control plane still answers.
type connectionLister interface {
	cloudIdentityLister
	ListConnections() ([]api.Connection, error)
}

// connectionFilter is what --kind and --state narrowed the list to. Empty fields do not narrow.
type connectionFilter struct {
	Kind  string
	State string
}

// matches reports whether a connection passes the filter.
func (f connectionFilter) matches(c api.Connection) bool {
	return (f.Kind == "" || c.Kind == f.Kind) && (f.State == "" || c.State == f.State)
}

// connectionFilterFromFlags validates --kind and --state before anything is fetched.
func connectionFilterFromFlags(kind, state string) (connectionFilter, error) {
	kind = strings.TrimSpace(kind)
	state = strings.TrimSpace(state)
	if kind != "" && !slices.Contains(connectionKinds, kind) {
		return connectionFilter{}, refusal(clierr.CodeInvalidFlag, "",
			"--kind %q is not a kind of connection (want one of: %s)", kind, strings.Join(connectionKinds, ", "))
	}
	if state != "" && !slices.Contains(connectionStates, state) {
		return connectionFilter{}, refusal(clierr.CodeInvalidFlag, "",
			"--state %q is not a connection state (want one of: %s)", state, strings.Join(connectionStates, ", "))
	}
	return connectionFilter{Kind: kind, State: state}, nil
}

// connectionKindFor asks which kind of connection to browse, when a person is about to browse the
// table and gave neither --kind nor --state. The first option lists everything, which is what the
// command does when nobody can be asked: a caller without a terminal, a pipe, --no-input or a
// document format is served the whole list, never refused. A picker that could not be shown falls
// back to the whole list and says so on stderr; an abort (Esc, Ctrl-C) stops the command.
func connectionKindFor(cmd *cobra.Command, filter connectionFilter) (connectionFilter, error) {
	if filter.Kind != "" || filter.State != "" || !interactiveTable(cmd) || !canPromptForm() {
		return filter, nil
	}
	options := []huh.Option[string]{huh.NewOption("Every connection", "")}
	for _, k := range connectionKinds {
		options = append(options, huh.NewOption(k, k))
	}
	chosen := ""
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which connections?").
			Description("The kinds --kind takes").
			Options(options...).
			Value(&chosen),
	)); err != nil {
		if errors.Is(err, huh.ErrUserAborted) {
			return filter, err
		}
		ui.MutedTo(os.Stderr, fmt.Sprintf("%s Listing every connection — the picker could not be shown (%v).", ui.SymbolPoint, err))
		return filter, nil
	}
	filter.Kind = chosen
	return filter, nil
}

// runConnectorList fetches the connections, narrows them and writes them in the invocation's format.
//
// A control plane that predates the connections route answers 404. The command then lists what that
// control plane can: its verified cloud accounts, in the output the command always had. A filter it
// cannot answer — a kind other than cloud, or a state — is refused rather than answered with a list
// that silently ignores it.
func runConnectorList(cmd *cobra.Command, p *Printer, client connectionLister, filter connectionFilter) error {
	var connections []api.Connection
	var err error
	runSpinner("Fetching connections...", func() { connections, err = client.ListConnections() })
	if routeMissing(err) {
		if (filter.Kind != "" && filter.Kind != "cloud") || filter.State != "" {
			return refusal(clierr.CodeConflict, "upgrade the control plane, or list cloud accounts with `alethia connector list --kind cloud`",
				"this control plane lists cloud accounts only")
		}
		identities, err := listCloudIdentities(client)
		if err != nil {
			return err
		}
		if interactiveTable(cmd) && len(identities) > 0 {
			return tableDrawError(showCloudIdentities(identities))
		}
		return renderCloudIdentities(p, identities)
	}
	if err != nil {
		return fmt.Errorf("failed to fetch connections: %w", err)
	}

	shown := []api.Connection{}
	for _, c := range connections {
		if filter.matches(c) {
			shown = append(shown, c)
		}
	}
	if interactiveTable(cmd) && len(shown) > 0 {
		return tableDrawError(showConnections(shown))
	}
	return renderConnections(p, shown, filter)
}

// tableDrawError is what drawing the navigable table came to: nothing, or the reason it could not be
// drawn.
func tableDrawError(err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("could not draw the table: %w", err)
}

// routeMissing reports whether err is the 404 of a control plane that does not have the route.
func routeMissing(err error) bool {
	var apiErr *api.APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

// connectionRows projects each connection into a plain table row for the given output format. The
// first three cells are rendered exactly as cloudIdentityRows renders them.
func connectionRows(connections []api.Connection, outFmt string) [][]string {
	rows := make([][]string, len(connections))
	for i, c := range connections {
		connected := ""
		if c.CreatedAt != "" {
			connected = ui.Cell(outFmt, c.CreatedAt, ui.RelativeTime(c.CreatedAt))
		}
		rows[i] = []string{
			ui.Cell(outFmt, c.Provider, strings.ToUpper(c.Provider)),
			c.Label,
			connected,
			c.Kind,
			ui.Cell(outFmt, c.State, connectionStateLabel(c.State)),
		}
	}
	return rows
}

// connectionStateLabel is how a person reads a state: the console's words for it.
func connectionStateLabel(state string) string {
	switch state {
	case "connected":
		return "Connected"
	case "degraded":
		return "Missing permissions"
	case "testing":
		return "Verifying"
	case "failed":
		return "Needs attention"
	case "expired":
		return "Expired"
	case "unverified":
		return "Not verified"
	case "suspended":
		return "Suspended"
	case "pending_owner":
		return "Waiting for an owner"
	}
	return state
}

// renderConnections writes the connections on the Printer's stdout in its format.
//
// With nothing to show, a person is told what to do next on stderr and stdout stays empty; json and
// csv always carry the document.
func renderConnections(p *Printer, connections []api.Connection, filter connectionFilter) error {
	if len(connections) == 0 && (p.Format == "" || p.Format == ui.FormatTable) {
		if filter.Kind != "" || filter.State != "" {
			p.Note("No connections match. Run `alethia connector list` without filters to see them all.")
			return nil
		}
		p.Note(connectorEmptyStateHint())
		return nil
	}
	return p.Table(ui.TableSpec{
		Columns: connectionListColumns,
		Rows:    connectionRows(connections, p.Format),
	}, connections)
}

// showConnections draws the navigable table of connections on a terminal.
func showConnections(connections []api.Connection) error {
	columns := []table.Column{
		{Title: "Provider", Width: 14},
		{Title: "Account", Width: 36},
		{Title: "Connected", Width: 16},
		{Title: "Kind", Width: 13},
		{Title: "State", Width: 20},
	}
	plain := connectionRows(connections, ui.FormatTable)
	rows := make([]table.Row, len(plain))
	for i, r := range plain {
		rows[i] = table.Row(r)
	}
	m := ui.NewTableModel(columns, rows, "connections", "provider", 0)
	_, err := tea.NewProgram(m).Run()
	return err
}

// showCloudIdentities draws the navigable table of connected accounts on a terminal.
func showCloudIdentities(identities []api.CloudIdentity) error {
	columns := []table.Column{
		{Title: "Provider", Width: 10},
		{Title: "Account", Width: 42},
		{Title: "Connected", Width: 18},
	}
	plain := cloudIdentityRows(identities, ui.FormatTable)
	rows := make([]table.Row, len(plain))
	for i, r := range plain {
		rows[i] = table.Row(r)
	}
	m := ui.NewTableModel(columns, rows, "connections", "provider", 0)
	_, err := tea.NewProgram(m).Run()
	return err
}

// connectorEmptyStateHint is the one empty-state sentence a person reads. The clouds it names are
// the ones `alethia connector` offers, so it cannot name a command the help does not list.
func connectorEmptyStateHint() string {
	return "No cloud accounts connected. Connect one with `alethia connector " +
		strings.Join(connectorProviderNames(), "|") + "`."
}

// cloudIdentityRows projects each cloud identity into a plain table row for the given output format.
//
// Two of the three cells were display decisions reaching a script through Render's verbatim CSV
// branch. The Provider cell is the one worth naming: `strings.ToUpper` makes this the ONLY surface
// in the product that spells a provider `AWS`. It is the same string `alethia connector aws` takes,
// the same string `-o json` marshals, and the same string every other table prints in lower case —
// so a script matching on it had to know that this one column shouts.
func cloudIdentityRows(identities []api.CloudIdentity, outFmt string) [][]string {
	rows := make([][]string, len(identities))
	for i, id := range identities {
		rows[i] = []string{
			ui.Cell(outFmt, id.Provider, strings.ToUpper(id.Provider)),
			id.Label,
			ui.Cell(outFmt, id.CreatedAt, ui.RelativeTime(id.CreatedAt)),
		}
	}
	return rows
}

// renderCloudIdentities writes the connected cloud accounts on the Printer's stdout in its format.
//
// With nothing connected, a person is told how to connect an account, on stderr: stdout stays
// empty, so a pipeline reading the table sees no rows and no sentence. json and csv always carry
// the document, which for no accounts is an empty list and a header row.
func renderCloudIdentities(p *Printer, identities []api.CloudIdentity) error {
	if identities == nil {
		identities = []api.CloudIdentity{}
	}
	if len(identities) == 0 && (p.Format == "" || p.Format == ui.FormatTable) {
		p.Note(connectorEmptyStateHint())
		return nil
	}
	return p.Table(ui.TableSpec{
		Columns: connectorListColumns,
		Rows:    cloudIdentityRows(identities, p.Format),
	}, identities)
}

func init() {
	connectorListCmd.Flags().StringVar(&connectorListKind, "kind", "",
		"List one kind of connection: "+strings.Join(connectionKinds, ", "))
	connectorListCmd.Flags().StringVar(&connectorListState, "state", "",
		"List connections in one state: "+strings.Join(connectionStates, ", "))
	connectorCmd.AddCommand(connectorListCmd)
}
