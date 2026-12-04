// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

var ssoCmd = &cobra.Command{
	Use:   "sso",
	Short: "Manage the organization's SSO identity providers",
	Long: `List, register, change and remove the active organization's single sign-on identity
providers (OIDC and SAML). Writes run the same checks as the console's SSO settings; a
provider's domain is verified in the console. Secrets and config are never shown.`,
}

var ssoListCmd = &cobra.Command{
	Use:   "list",
	Short: "List configured SSO providers",
	Long: `List the active organization's SSO identity providers: the protocol, the email
domain each one serves, its issuer, and whether it is enabled.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		client := api.NewClient(token)
		if err := runListCommand(cmd, ssoListView, client.ListSsoProviders); err != nil {
			fail(err)
		}
	},
}

var ssoListColumns = []string{"Provider", "Domain", "Issuer", "Enabled", "ID"}

// ssoListView is how `sso list` is drawn.
var ssoListView = listView[api.SsoProvider]{
	Spinner: "Fetching SSO providers...",
	Title:   "SSO providers",
	Empty:   "No SSO providers configured. Register one with `alethia sso create`.",
	Columns: ssoListColumns,
	Rows:    ssoRows,
}

// ssoRows projects SSO providers into plain table rows.
func ssoRows(providers []api.SsoProvider, outFmt string) [][]string {
	rows := make([][]string, len(providers))
	for i, p := range providers {
		rows[i] = []string{p.ProviderType, p.Domain, p.Issuer, ui.Cell(outFmt, ui.WireBool(p.Enabled), ui.YesNo(p.Enabled)), p.ID}
	}
	return rows
}

// runSsoList fetches and renders the SSO providers (non-interactive path).
func runSsoList(c apiClient, out io.Writer, format string) error {
	providers, err := c.ListSsoProviders()
	if err != nil {
		return governanceError(err)
	}
	return renderList(out, format, ssoListView, providers)
}

// ssoGetDomain is the --domain selector: name the provider by the email domain it serves instead of
// copying a provider id out of `sso list`.
var ssoGetDomain string

var ssoGetCmd = &cobra.Command{
	Use:   "get [id]",
	Short: "Show a single SSO provider",
	Long: `Show one configured SSO provider. Name it with --domain, the email domain it
serves, or pass its id; with neither on a terminal, pick from the organization's
providers. Secrets and config are never shown.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runSsoGetCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// runSsoGetCmd is `sso get`: it resolves the provider and prints it.
func runSsoGetCmd(cmd *cobra.Command, args []string) error {
	format := outputFormat(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	ref, err := resolveOrgChoice(ssoPickSpec, id, ssoGetDomain, ssoChoices(client))
	if err != nil {
		return err
	}
	var provider *api.SsoProvider
	runSpinner("Fetching SSO provider...", func() { provider, err = client.GetSsoProvider(ref.ID) })
	if err != nil {
		return notFoundHint(err, ssoPickSpec.ListCmd)
	}
	if provider == nil {
		return errNoRecord("request")
	}
	return renderSsoProvider(printer.Out, format, provider)
}

// renderSsoProvider writes a single SSO provider as a KV card (table), the typed
// object (json), or Field/Value rows (csv).
func renderSsoProvider(out io.Writer, format string, p *api.SsoProvider) error {
	return ui.RenderCard(out, format, "SSO provider "+p.ID, ssoFieldRows(p, format), p)
}

// ssoFieldRows returns the key/value fields of an SSO provider: who it is, then Alethia's details
// for the IdP and the IdP's details as stored (#8363), each row present only when it applies.
func ssoFieldRows(p *api.SsoProvider, outFmt string) [][]string {
	rows := [][]string{
		{"ID", p.ID},
		{"Provider", p.ProviderType},
		{"Domain", p.Domain},
	}
	if p.ProviderType != "saml" {
		rows = append(rows, []string{"Issuer", p.Issuer})
	}
	rows = append(rows, []string{"Enabled", ui.Cell(outFmt, ui.WireBool(p.Enabled), ui.YesNo(p.Enabled))})
	rows = append(rows, ssoSpRows(*p)...)
	return append(rows, ssoIdpRows(*p)...)
}

// nonEmptyRows keeps the label/value pairs whose value is set.
func nonEmptyRows(pairs ...[2]string) [][]string {
	var rows [][]string
	for _, pair := range pairs {
		if pair[1] != "" {
			rows = append(rows, []string{pair[0], pair[1]})
		}
	}
	return rows
}

// ssoSpRows are Alethia's details for the IdP, as the provider sheet labels them.
func ssoSpRows(p api.SsoProvider) [][]string {
	return nonEmptyRows(
		[2]string{"ACS URL", p.Sp.AcsURL},
		[2]string{"SP entity ID", p.Sp.EntityID},
		[2]string{"SP metadata URL", p.Sp.MetadataURL},
		[2]string{"Redirect URI", p.Sp.RedirectURI},
	)
}

// ssoIdpRows are the IdP's details as stored; the signing certificate by subject and expiry only.
func ssoIdpRows(p api.SsoProvider) [][]string {
	cert := ""
	if c := p.Idp.Certificate; c != nil {
		state := "valid until"
		if c.Expired {
			state = "expired"
		}
		cert = fmt.Sprintf("%s, %s %s", c.Subject, state, ssoDate(c.NotAfter))
	}
	return nonEmptyRows(
		[2]string{"IdP entity ID", p.Idp.EntityID},
		[2]string{"IdP single sign-on URL", p.Idp.SsoURL},
		[2]string{"IdP signing certificate", cert},
	)
}

// ssoDate is an RFC 3339 instant as a date ("3 Dec 2036"), or the text as given when it is not one.
func ssoDate(instant string) string {
	t, err := time.Parse(time.RFC3339, instant)
	if err != nil {
		return instant
	}
	return t.UTC().Format("2 Jan 2006")
}

func init() {
	ssoGetCmd.Flags().StringVar(&ssoGetDomain, "domain", "",
		"Show the provider serving this email domain, instead of naming a provider id")
	ssoCmd.AddCommand(ssoListCmd)
	ssoCmd.AddCommand(ssoGetCmd)
	rootCmd.AddCommand(ssoCmd)
}
