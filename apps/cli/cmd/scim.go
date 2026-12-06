// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// `alethia scim` — SCIM provisioning from the CLI (#8659): the status and the URLs an identity
// provider is configured with, the connections and their credentials, a connection's events, and
// connecting, rotating, revoking and disconnecting (scim_credentials.go).
//
// The routes behind these (apps/console/app/api/cli/scim/**) run the console's own SCIM reads and
// server actions as the token's caller, so every permission, the Enterprise `scim` entitlement and
// every rule of the plugin is the console's, and a refusal printed here is the console's sentence.

// The `kind` of each subject a SCIM command changes.
const (
	scimKindConnection = "scim_connection"
	scimKindCredential = "scim_credential"
)

// scimSignInPolicyCode is the code of a request the organization's sign-in policy refused.
const scimSignInPolicyCode = "sign_in_policy"

// scimListCmd is the command that lists the connections, which every "which one?" refusal names.
const scimListCommand = "alethia scim list"

var scimCmd = &cobra.Command{
	Use:   "scim",
	Short: "Provision members from your identity provider over SCIM",
	Long: `Connect an identity provider (Okta, Microsoft Entra ID) to the organization over SCIM 2.0, so
it creates, updates and removes members for you.

A connection is one identity provider. It authenticates with a credential: a bearer token, which
is also the OAuth client secret of the client-credentials mode (Entra), whose client id is the
connection id. A credential lives at most a year, and a connection holds at most two live ones, so
you can rotate without a gap. A new credential's token is shown once, when it is created.

Changes run the same checks as the console's SCIM settings: you must be an organization owner or
admin, and connecting or rotating needs an Enterprise plan. Revoking and disconnecting do not, so
an organization whose plan lapsed can still shut off what it set up.`,
}

// scimError returns err classified for the fatal path, with what to do next. A request the
// organization's sign-in policy refused names the console and `alethia login`.
func scimError(err error) error {
	if err == nil {
		return nil
	}
	e := clierr.From(governanceError(err))
	switch {
	case e.Code == scimSignInPolicyCode:
		e.Message = "the organization's sign-in policy refused this request: complete sign-in in the console, " +
			"then run `alethia login` and approve it from that browser session"
		e.Hint = "alethia login"
	case e.HTTPStatus == http.StatusConflict && e.Hint == "":
		e.Hint = "`alethia scim show` lists the connection's credentials; revoke one with `alethia scim revoke`"
	}
	return e
}

// scimClientFor returns the control-plane client for the stored credentials.
func scimClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// scimDate is an RFC 3339 instant as a date ("3 Dec 2026"), or the text as given when it is not one.
func scimDate(instant string) string {
	t, err := time.Parse(time.RFC3339, instant)
	if err != nil {
		return instant
	}
	return t.UTC().Format("2 Jan 2006")
}

// scimLiveCount is how many of a connection's credentials the identity provider can use now.
func scimLiveCount(c api.ScimConnection) int {
	n := 0
	for _, k := range c.Credentials {
		if k.Live {
			n++
		}
	}
	return n
}

// scimNextExpiry is the earliest expiry among a connection's live credentials, or "" with none live.
func scimNextExpiry(c api.ScimConnection) string {
	next := ""
	for _, k := range c.Credentials {
		if k.Live && (next == "" || k.ExpiresAt < next) {
			next = k.ExpiresAt
		}
	}
	return next
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────

var scimStatusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show whether SCIM is available, and the URLs to configure",
	Long: `Show whether the organization's plan includes SCIM provisioning, whether this Alethia instance
serves it, whether you may manage it, and the two URLs an identity provider is configured with:
the SCIM base URL (Okta's "SCIM connector base URL", Entra's "Tenant URL") and the OAuth token URL
of the client-credentials mode.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		if err := runScimStatus(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(scimError(err))
		}
	},
}

// runScimStatus fetches the status and prints it as a card.
func runScimStatus(c scimClient, out io.Writer, format string) error {
	var status *api.ScimStatus
	var err error
	runSpinner("Fetching SCIM status...", func() { status, err = c.GetScimStatus() })
	if err != nil {
		return err
	}
	if status == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "SCIM provisioning", scimStatusRows(status, format), status)
}

// scimStatusRows are the status's fields as a card's rows.
func scimStatusRows(s *api.ScimStatus, outFmt string) [][]string {
	return [][]string{
		{"Plan includes it", ui.Cell(outFmt, ui.WireBool(s.Entitled), ui.YesNo(s.Entitled))},
		{"Served by this instance", ui.Cell(outFmt, ui.WireBool(s.Available), ui.YesNo(s.Available))},
		{"You can manage it", ui.Cell(outFmt, ui.WireBool(s.CanManage), ui.YesNo(s.CanManage))},
		{"SCIM base URL", s.BaseURL},
		{"OAuth token URL", s.TokenURL},
	}
}

// ── list ────────────────────────────────────────────────────────────────────────────────────────

var scimListCmd = &cobra.Command{
	Use:   "list",
	Short: "List SCIM connections",
	Long: `List the organization's SCIM connections: each one's name, how its identity provider signs in
(bearer or oauth), its id (also its OAuth client id), its status, how many of its credentials are
live, and when the first of them expires. A credential's token is never listed.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, scimConnectionListView, client.ListScimConnections); err != nil {
			fail(scimError(err))
		}
	},
}

// scimConnectionListView is how `scim list` is drawn.
var scimConnectionListView = listView[api.ScimConnection]{
	Spinner: "Fetching SCIM connections...",
	Title:   "SCIM connections",
	Empty:   "No SCIM connections. Connect an identity provider with `alethia scim connect`.",
	Columns: []string{"Name", "Mode", "Connection", "Status", "Live credentials", "Next expiry", "Created"},
	Rows: func(conns []api.ScimConnection, outFmt string) [][]string {
		rows := make([][]string, len(conns))
		for i, c := range conns {
			next := scimNextExpiry(c)
			name, mode := scimOptional(c.Name), scimOptional(c.AuthMode)
			rows[i] = []string{ui.Cell(outFmt, name, ui.OrDash(name)), ui.Cell(outFmt, mode, ui.OrDash(mode)),
				c.ConnectionID, c.Status, strconv.Itoa(scimLiveCount(c)),
				ui.Cell(outFmt, next, ui.OrDash(scimDateOrEmpty(next))), ui.Cell(outFmt, c.CreatedAt, scimDate(c.CreatedAt))}
		}
		return rows
	},
}

// scimOptional is a value the wire may leave null, or "".
func scimOptional(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

// scimFormerMember is who an event or a connection names when the person is gone.
const scimFormerMember = "a former member"

// scimDateOrEmpty is scimDate for an instant that may be absent.
func scimDateOrEmpty(instant string) string {
	if instant == "" {
		return ""
	}
	return scimDate(instant)
}

// ── which connection ────────────────────────────────────────────────────────────────────────────

// scimConnectionPickSpec is how a command asks which connection.
func scimConnectionPickSpec(command string) orgPickSpec {
	return orgPickSpec{
		Field:   mustOrgField(command, scimKeyConnection),
		Noun:    "SCIM connection",
		ListCmd: scimListCommand,
		Empty:   "this organization has no SCIM connections; connect an identity provider with `alethia scim connect`",
	}
}

// scimConnectionLabel renders one connection for a picker: its name, its id, its live credentials,
// its age.
func scimConnectionLabel(c api.ScimConnection) string {
	parts := []string{c.ConnectionID}
	if name := scimOptional(c.Name); name != "" {
		parts = []string{name, c.ConnectionID}
	}
	parts = append(parts, fmt.Sprintf("%d live credential(s)", scimLiveCount(c)), "since "+scimDate(c.CreatedAt))
	return strings.Join(parts, " "+ui.SymbolBullet+" ")
}

// scimConnectionChoices lists the organization's connections for a picker. A connection is chosen
// from the list (by its name) or by its id.
func scimConnectionChoices(c scimClient) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		conns, err := c.ListScimConnections()
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(conns))
		for i, conn := range conns {
			out[i] = orgChoice{ID: conn.ConnectionID, Label: scimConnectionLabel(conn)}
		}
		return out, nil
	}
}

// resolveScimConnection answers "which connection" from the positional id or the picker.
func resolveScimConnection(c scimClient, command, id string) (orgRef, error) {
	return resolveOrgChoice(scimConnectionPickSpec(command), id, "", scimConnectionChoices(c))
}

// ── show ────────────────────────────────────────────────────────────────────────────────────────

var scimShowCmd = &cobra.Command{
	Use:   "show [connection]",
	Short: "Show a SCIM connection and its credentials",
	Long: `Show one SCIM connection: its name and mode, who connected it, how many members its identity
provider added, its OAuth client id (the connection id), the SCIM base URL and OAuth token URL to
configure, and each credential's status, scopes, expiry and last use. A credential's token is never
shown here. Pass the connection's id, or pick it on a terminal.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		if err := runScimShow(client, printer.Out, outputFormat(cmd), firstArg(args)); err != nil {
			fail(scimError(err))
		}
	},
}

// scimConnectionDetail is `scim show`'s record: the connection, and the URLs to configure with it.
type scimConnectionDetail struct {
	api.ScimConnection
	OAuthClientID string `json:"oauth_client_id"`
	BaseURL       string `json:"base_url"`
	TokenURL      string `json:"token_url"`
}

// runScimShow resolves the connection and prints it with its credentials.
func runScimShow(c scimClient, out io.Writer, format, id string) error {
	ref, err := resolveScimConnection(c, scimCmdShow, id)
	if err != nil {
		return err
	}
	var conns []api.ScimConnection
	var status *api.ScimStatus
	runSpinner("Fetching SCIM connection...", func() {
		if conns, err = c.ListScimConnections(); err == nil {
			status, err = c.GetScimStatus()
		}
	})
	if err != nil {
		return err
	}
	for _, conn := range conns {
		if conn.ConnectionID != ref.ID {
			continue
		}
		detail := scimConnectionDetail{ScimConnection: conn, OAuthClientID: conn.ConnectionID}
		if status != nil {
			detail.BaseURL, detail.TokenURL = status.BaseURL, status.TokenURL
		}
		return ui.RenderCard(out, format, "SCIM connection", scimDetailRows(detail, format), detail)
	}
	return refusal(clierr.CodeNotFound, scimListCommand, "no SCIM connection %q in this organization", ref.ID)
}

// scimDetailRows are a connection's fields, then one row per credential.
func scimDetailRows(d scimConnectionDetail, outFmt string) [][]string {
	name, mode, by := scimOptional(d.Name), scimOptional(d.AuthMode), scimOptional(d.CreatedByName)
	if by == "" {
		by = scimFormerMember
	}
	rows := [][]string{
		{"Name", ui.Cell(outFmt, name, ui.OrDash(name))},
		{"Mode", ui.Cell(outFmt, mode, ui.OrDash(mode))},
		{"Connection", d.ConnectionID},
		{"Status", d.Status},
		{"Created", scimDate(d.CreatedAt) + " by " + by},
		{"Members it added", strconv.Itoa(d.ProvisionedMembers)},
		{"SCIM base URL", ui.Cell(outFmt, d.BaseURL, ui.OrDash(d.BaseURL))},
		{"OAuth token URL", ui.Cell(outFmt, d.TokenURL, ui.OrDash(d.TokenURL))},
		{"OAuth client ID", d.OAuthClientID},
	}
	if len(d.Credentials) == 0 {
		return append(rows, []string{"Credentials", ui.Cell(outFmt, "", ui.OrDash(""))})
	}
	for _, k := range d.Credentials {
		rows = append(rows, []string{"Credential " + k.CredentialID, scimCredentialSummary(k)})
	}
	return rows
}

// scimCredentialSummary says one credential's state in a line: status, expiry, last use, scopes.
func scimCredentialSummary(k api.ScimCredential) string {
	state := k.Status
	if k.Status == "active" && !k.Live {
		state = "expired"
	}
	used := "never used"
	if k.LastUsedAt != nil {
		used = "last used " + scimDate(*k.LastUsedAt)
	}
	return fmt.Sprintf("%s, expires %s, %s, %s", state, scimDate(k.ExpiresAt), used, strings.Join(k.Scopes, " "))
}

// ── events ──────────────────────────────────────────────────────────────────────────────────────

var scimEventsCmd = &cobra.Command{
	Use:   "events [connection]",
	Short: "Show a SCIM connection's events",
	Long: `Show the newest events of one SCIM connection, newest first: when it was created, and each
credential issued, rotated or revoked. Pass the connection's id, or pick it on a terminal.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		ref, err := resolveScimConnection(client, scimCmdEvents, firstArg(args))
		if err != nil {
			fail(scimError(err))
		}
		fetch := func() ([]api.ScimConnectionEvent, error) { return client.ListScimConnectionEvents(ref.ID) }
		if err := runListCommand(cmd, scimEventListView, fetch); err != nil {
			fail(scimError(err))
		}
	},
}

// scimEventListView is how `scim events` is drawn.
var scimEventListView = listView[api.ScimConnectionEvent]{
	Spinner: "Fetching SCIM connection events...",
	Title:   "events",
	Empty:   "No events for this connection.",
	Columns: []string{"#", "Event", "Credential", "By", "When"},
	Rows: func(events []api.ScimConnectionEvent, outFmt string) [][]string {
		rows := make([][]string, len(events))
		for i, e := range events {
			credential := ""
			if e.CredentialID != nil {
				credential = *e.CredentialID
			}
			by := scimOptional(e.ActorName)
			if by == "" {
				by = scimFormerMember
			}
			rows[i] = []string{strconv.Itoa(e.Sequence), e.Type, ui.Cell(outFmt, credential, ui.OrDash(credential)),
				ui.Cell(outFmt, e.ActorID, by), e.CreatedAt}
		}
		return rows
	},
}

func init() {
	scimCmd.AddCommand(scimStatusCmd, scimListCmd, scimShowCmd, scimEventsCmd)
	rootCmd.AddCommand(scimCmd)
}
