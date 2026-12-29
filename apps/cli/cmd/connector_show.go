// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

var connectorShowCmd = &cobra.Command{
	Use:   "show [connection-id|provider]",
	Short: "Show one connection",
	Long: `Show one connection of the active organization: what it connects, its state, and
why it is not connected when it is not — the reason the console shows, and for a
cloud account the provisioning permissions it is missing.

Name the connection by its id (from ` + "`alethia connector list --output json`" + `) or by
its provider (aws, github, cloudflare), or omit the argument for a picker. When a
provider has more than one connection, pass the id.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		p := resultPrinter(cmd)
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		ref := ""
		if len(args) == 1 {
			ref = args[0]
		}
		if err := runConnectorShow(p, api.NewClient(token), ref); err != nil {
			fail(err)
		}
	},
}

// connectionReader is what `connector show` needs of the control plane.
type connectionReader interface {
	connectionLister
	GetConnection(id string) (*api.Connection, error)
}

// runConnectorShow resolves the argument to one connection and prints it as a card.
func runConnectorShow(p *Printer, client connectionReader, ref string) error {
	c, err := resolveConnection(client, ref)
	if err != nil {
		return err
	}
	return ui.RenderCard(p.Out, p.Format, "", connectionCardRows(c, p.Format), c)
}

// cloudAccountsAsConnections reads the verified cloud accounts of a control plane that predates the
// connections routes, as connections. Those are all it can list, and each is connected: that list
// holds verified accounts only.
func cloudAccountsAsConnections(client cloudIdentityLister) ([]api.Connection, error) {
	identities, err := listCloudIdentities(client)
	if err != nil {
		return nil, err
	}
	out := make([]api.Connection, len(identities))
	for i, id := range identities {
		out[i] = api.Connection{
			ID: id.ID, Kind: "cloud", Method: "cloud_account", Provider: id.Provider,
			ProviderName: cloudShortName(id.Provider), Label: id.Label, State: "connected",
			MissingPermissions: []string{}, CreatedAt: id.CreatedAt,
		}
	}
	return out, nil
}

// resolveConnection turns the argument into one connection.
//
// An id is looked up as it is, byte for byte. A value that names a provider of one of the listed
// connections is resolved against the list: one connection is that connection, more than one is
// refused with their ids, never guessed. No argument opens a picker over the list.
func resolveConnection(client connectionReader, ref string) (*api.Connection, error) {
	if ref == "" {
		if err := requireInteractiveForm(); err != nil {
			return nil, inputRequiredError(err,
				"no connection given: pass a connection id or a provider as the argument")
		}
	}

	var list []api.Connection
	var err error
	runSpinner("Fetching connections...", func() { list, err = client.ListConnections() })
	legacy := routeMissing(err)
	if legacy {
		list, err = cloudAccountsAsConnections(client)
	}
	if err != nil {
		return nil, fmt.Errorf("failed to fetch connections: %w", err)
	}

	if ref == "" {
		if len(list) == 0 {
			return nil, refusal(clierr.CodeNotFound, "connect one in the console's Connectors page, or with `alethia connector <cloud>`",
				"the organization has no connections")
		}
		return pickConnection(list)
	}

	var byProvider []api.Connection
	for i := range list {
		if list[i].ID == ref {
			return &list[i], nil
		}
		if strings.EqualFold(list[i].Provider, ref) {
			byProvider = append(byProvider, list[i])
		}
	}
	switch len(byProvider) {
	case 1:
		return &byProvider[0], nil
	case 0:
		if legacy {
			return nil, refusal(clierr.CodeNotFound, "this control plane lists cloud accounts only; `alethia connector list` shows them",
				"no connection %q", ref)
		}
		// Not in the list this caller reads: ask for it by id, so the answer is the control plane's
		// own (a 404 for an id the caller cannot see, as for one that does not exist).
		var c *api.Connection
		runSpinner("Fetching the connection...", func() { c, err = client.GetConnection(ref) })
		var apiErr *api.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
			return nil, refusal(clierr.CodeNotFound, "`alethia connector list` shows the organization's connections",
				"no connection %q", ref)
		}
		if err != nil {
			return nil, err
		}
		if c == nil {
			return nil, errNoRecord("request")
		}
		return c, nil
	}
	ids := make([]string, len(byProvider))
	for i, c := range byProvider {
		ids[i] = c.ID
	}
	return nil, refusal(clierr.CodeInvalidUsage, "The ids are "+strings.Join(ids, ", ")+".",
		"%d connections on %s: pass the connection id instead", len(byProvider), ref)
}

// pickConnection shows the picker over the organization's connections.
func pickConnection(list []api.Connection) (*api.Connection, error) {
	options := make([]huh.Option[int], len(list))
	for i, c := range list {
		options[i] = huh.NewOption(fmt.Sprintf("%s — %s (%s)", c.ProviderName, c.Label, connectionStateLabel(c.State)), i)
	}
	chosen := -1
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[int]().
			Title("Select a connection").
			Options(options...).
			Value(&chosen),
	)); err != nil {
		return nil, formError(err)
	}
	if chosen < 0 || chosen >= len(list) {
		return nil, invalidInputError("no connection selected")
	}
	return &list[chosen], nil
}

// connectionCardRows are a connection's facts as a card's rows. A fact the connection does not have
// is left out rather than shown as a dash.
func connectionCardRows(c *api.Connection, outFmt string) [][]string {
	rows := [][]string{
		{"Provider", c.ProviderName},
		{"Kind", c.Kind},
		{"Account", c.Label},
	}
	if c.Name != "" {
		rows = append(rows, []string{"Name", c.Name})
	}
	rows = append(rows, []string{"State", connectionStateLabel(c.State)})
	if c.Detail != "" {
		rows = append(rows, []string{"Detail", c.Detail})
	}
	if len(c.MissingPermissions) > 0 {
		rows = append(rows, []string{"Missing permissions", strings.Join(c.MissingPermissions, ", ")})
	}
	if c.Scope != "" {
		rows = append(rows, []string{"Shared with", connectionScopeLabel(c.Scope)})
	}
	if c.CreatedAt != "" {
		rows = append(rows, []string{"Connected", ui.Cell(outFmt, c.CreatedAt, ui.RelativeTime(c.CreatedAt))})
	}
	// A cloud account's verification times, as the console's Manage dialog says them: the last
	// check, and when a check last passed — "never" for an account whose checks have all failed.
	if c.CheckedAt != "" {
		rows = append(rows, []string{"Last checked", ui.Cell(outFmt, c.CheckedAt, ui.RelativeTime(c.CheckedAt))})
		switch {
		case c.LastPassedAt != "":
			rows = append(rows, []string{"Last passed", ui.Cell(outFmt, c.LastPassedAt, ui.RelativeTime(c.LastPassedAt))})
		case c.State != "connected":
			rows = append(rows, []string{"Last passed", "never"})
		}
	}
	return append(rows, []string{"ID", c.ID})
}

// connectionScopeLabel is who a connection is shared with, as a person reads it.
func connectionScopeLabel(scope string) string {
	if scope == "personal" {
		return "Only you"
	}
	return "The organization"
}

func init() {
	connectorCmd.AddCommand(connectorShowCmd)
}
