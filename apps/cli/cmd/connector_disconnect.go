// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/categories"
	"github.com/spf13/cobra"
)

// connectorDisconnectYes is the --yes opt-in: skip the confirmation (and make the command usable
// with --no-input).
var connectorDisconnectYes bool

var connectorDisconnectCmd = &cobra.Command{
	Use:   "disconnect [connection-id|provider]",
	Short: "Disconnect any connection",
	Long: `Disconnect one connection of the organization, whatever kind it is, with the console's
confirmation.

- An API-key connector (a registry, chart repository, secret store, observability or
  DNS connector): its stored credential is removed for the whole organization.
- A cloud account: it is disconnected as ` + "`alethia connector remove`" + ` does it, and every
  project that used it is left without a cloud account. While an environment still
  holds resources in it, the disconnect is refused and the error lists them.
- A git connection is unlinked in the console, where its sign-in lives: the command
  prints the address and changes nothing.

Name the connection by its id (from ` + "`alethia connector list --output json`" + `) or by its
provider, or omit it for a picker. The command asks before it disconnects; pass --yes
to skip the question.`,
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
		if err := runConnectorDisconnect(p, api.NewClient(token), ref, connectorDisconnectYes); err != nil {
			fail(err)
		}
	},
}

// connectionDisconnector is what `connector disconnect` needs of the control plane.
type connectionDisconnector interface {
	connectionReader
	connectorWriter
	DisconnectConnector(id string) (*api.ConnectionDisconnected, error)
	DisconnectProviderIdentity(provider, identityID string) error
}

// runConnectorDisconnect resolves the connection and disconnects it the way its kind is disconnected.
func runConnectorDisconnect(p *Printer, client connectionDisconnector, ref string, yes bool) error {
	c, err := resolveConnection(client, ref)
	if err != nil {
		return err
	}
	command := "alethia connector disconnect " + c.ID

	switch c.Method {
	case "cloud_account":
		ok, err := confirmChange(yes, command, fmt.Sprintf("Disconnect %s?", c.Label),
			"Projects using this account are left without a cloud account. Resources already running in your cloud are not changed or deleted.")
		if err != nil || !ok {
			return err
		}
		runSpinner("Disconnecting...", func() { err = client.DisconnectProviderIdentity(c.Provider, c.ID) })
		if err != nil {
			return fmt.Errorf("failed to disconnect %s: %w", c.Label, err)
		}
		return p.Result(MutationResult{
			ID: c.ID, Kind: kindCloudIdentity, Action: ResultDeleted,
			Object: removedConnection{Provider: c.Provider, Label: c.Label},
		}, func(w io.Writer) { ui.SuccessTo(w, "Disconnected "+c.Label) })

	case "api_key":
		// The console's sentence for this dialog (i18n connectors.disconnect.credential).
		ok, err := confirmChange(yes, command, fmt.Sprintf("Disconnect %s?", c.ProviderName),
			fmt.Sprintf("This removes the stored credential for the whole organization. %s cannot be used until you connect it again.", c.ProviderName))
		if err != nil || !ok {
			return err
		}
		var res *api.ConnectionDisconnected
		runSpinner("Disconnecting...", func() { res, err = client.DisconnectConnector(c.ID) })
		if err != nil {
			return err
		}
		if res == nil {
			return errNoRecord("disconnect")
		}
		return p.Result(MutationResult{ID: res.ID, Kind: kindConnection, Action: ResultDeleted, Object: res},
			func(w io.Writer) { ui.SuccessTo(w, "Disconnected "+c.ProviderName) })
	}

	meta, ok := categories.ConnectorBySlug(c.Provider)
	if !ok {
		meta = categories.CatalogConnector{Slug: c.Provider, Name: c.ProviderName}
	}
	return handOffToConsole(p, client, meta)
}

func init() {
	connectorCmd.AddCommand(connectorDisconnectCmd)
	addYesFlag(connectorDisconnectCmd, &connectorDisconnectYes)
}
