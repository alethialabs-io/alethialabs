// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia scim connect|rotate|revoke|disconnect` — the writes (#8659).
//
// THE TOKEN. `connect` and `rotate` print a credential's token: the bearer token, and the OAuth client
// secret. The control plane answers it once and stores only its digest, so this is the one moment a
// person can copy it. It is written to stdout (the result) and nowhere else: never to stderr, never
// into an error, and the request log (--debug) records no bodies. The registry marks both commands
// `OutputSecret`, which keeps them off the CLI's own MCP server: a credential is for the person at the
// terminal, never for an agent.

// The scopes a credential may carry, as the route spells them (lib/validations/scim.ts).
var scimScopes = []string{"scim.users.read", "scim.users.write", "scim.groups.read", "scim.groups.write"}

// The bounds and the default of a credential's lifetime, in days (lib/validations/scim.ts).
const (
	scimMinDays     = 1
	scimMaxDays     = 365
	scimDefaultDays = 365
)

// scimCredentialFlags are the flag values of `connect` and `rotate`.
type scimCredentialFlags struct {
	Days   int
	Scopes []string
}

var (
	scimConnectFlags scimCredentialFlags
	scimRotateFlags  scimCredentialFlags
)

// The ways a connection's identity provider signs in, as the route spells them
// (lib/db/schema/enterprise-identity.ts SCIM_AUTH_MODES), and the default.
var scimModes = []string{"bearer", "oauth"}

const scimDefaultMode = "bearer"

// The longest name a connection may be given (SCIM_CONNECTION_NAME_MAX).
const scimNameMax = 80

// scimConnectIdentity is `connect`'s --name and --mode.
var scimConnectIdentity struct {
	Name string
	Mode string
}

// errScimNameRequired is `connect` with no --name and nobody to ask.
var errScimNameRequired error = refusal(clierr.CodeInputRequired, "alethia scim connect --name Okta",
	"a connection name is required — pass --name, or run on a terminal to be asked")

// scimConnectDraft is a connection being set up: its name and mode, and whether each was given.
type scimConnectDraft struct {
	Name       string
	Mode       string
	ModeGiven  bool
	Credential scimCredentialDraft
}

// completeScimConnect asks, on a terminal, for the name and the mode the flags did not give, then for
// the credential, and checks all of it. With nobody to ask, the name is required and the mode is a
// bearer token.
func completeScimConnect(d scimConnectDraft) (api.ScimConnectRequest, error) {
	name := strings.TrimSpace(d.Name)
	mode := d.Mode
	if (name == "" || !d.ModeGiven) && canPromptForm() {
		var fields []huh.Field
		if name == "" {
			f := mustOrgField(scimCmdConnect, scimKeyName)
			fields = append(fields, huh.NewInput().Title(f.Title).Description(f.Description).Value(&name).
				Validate(scimValidateName))
		}
		if !d.ModeGiven {
			mode = scimDefaultMode
			f := mustOrgField(scimCmdConnect, scimKeyMode)
			fields = append(fields, huh.NewSelect[string]().Title(f.Title).Description(f.Description).Options(
				huh.NewOption("Bearer token (Okta, OneLogin, JumpCloud, Google and most providers)", "bearer"),
				huh.NewOption("OAuth client credentials (the Microsoft Entra ID gallery app)", "oauth"),
			).Value(&mode))
		}
		if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
			return api.ScimConnectRequest{}, err
		}
		name = strings.TrimSpace(name)
	}
	if name == "" {
		return api.ScimConnectRequest{}, errScimNameRequired
	}
	if err := scimValidateName(name); err != nil {
		return api.ScimConnectRequest{}, refusal(clierr.CodeInvalidFlag, "", "--name: %v", err)
	}
	if mode == "" {
		mode = scimDefaultMode
	}
	mode, err := canonicalOneOf("mode", mode, scimModes)
	if err != nil {
		return api.ScimConnectRequest{}, err
	}
	credential, err := completeScimCredential(scimCmdConnect, d.Credential)
	if err != nil {
		return api.ScimConnectRequest{}, err
	}
	return api.ScimConnectRequest{Name: name, AuthMode: mode, ScimCredentialRequest: credential}, nil
}

// scimValidateName is the check of a connection's name: 1 to 80 characters.
func scimValidateName(v string) error {
	n := len([]rune(strings.TrimSpace(v)))
	if n == 0 {
		return fmt.Errorf("give the connection a name, such as Okta")
	}
	if n > scimNameMax {
		return fmt.Errorf("keep the name to %d characters", scimNameMax)
	}
	return nil
}

// scimLabel is how a sentence names a connection: its name, or its id when it has none.
func scimLabel(name *string, connectionID string) string {
	if name != nil && *name != "" {
		return *name
	}
	return connectionID
}

// scimRevokeFlags are `scim revoke`'s flag values.
var scimRevokeFlags struct {
	Connection string
	Yes        bool
}

// scimDisconnectFlags are `scim disconnect`'s flag values.
var scimDisconnectFlags struct {
	Yes bool
}

// scimCredentialDraft is a credential request being answered, and whether each value was given.
type scimCredentialDraft struct {
	Days                 int
	Scopes               []string
	DaysGiven, ScopesSet bool
}

// scimDraftFrom reads a credential draft off the command's flags.
func scimDraftFrom(cmd *cobra.Command, f scimCredentialFlags) scimCredentialDraft {
	return scimCredentialDraft{
		Days: f.Days, Scopes: f.Scopes,
		DaysGiven: cmd.Flags().Changed("expires-in-days"), ScopesSet: cmd.Flags().Changed("scope"),
	}
}

// completeScimCredential asks, on a terminal, for whichever of the lifetime and the scopes was not
// given, then checks both. With nobody to ask, the defaults stand: a year, and all four scopes.
func completeScimCredential(command string, d scimCredentialDraft) (api.ScimCredentialRequest, error) {
	if (!d.DaysGiven || !d.ScopesSet) && canPromptForm() {
		var err error
		if d, err = askScimCredential(command, d); err != nil {
			return api.ScimCredentialRequest{}, err
		}
	}
	return scimCredentialRequest(d)
}

// askScimCredential asks for the lifetime and the scopes the flags did not give, starting from the
// defaults.
func askScimCredential(command string, d scimCredentialDraft) (scimCredentialDraft, error) {
	var fields []huh.Field
	days := strconv.Itoa(d.Days)
	if !d.DaysGiven {
		f := mustOrgField(command, scimKeyExpiry)
		fields = append(fields, huh.NewInput().Title(f.Title).Description(f.Description).Value(&days).
			Validate(scimValidateDays))
	}
	scopes := d.Scopes
	if !d.ScopesSet {
		scopes = append([]string{}, scimScopes...)
		f := mustOrgField(command, scimKeyScopes)
		options := make([]huh.Option[string], len(scimScopes))
		for i, s := range scimScopes {
			options[i] = huh.NewOption(s, s).Selected(true)
		}
		fields = append(fields, huh.NewMultiSelect[string]().Title(f.Title).Description(f.Description).
			Options(options...).Value(&scopes).
			Validate(scimRequireScope))
	}
	if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
		return d, err
	}
	n, err := scimParseDays(days)
	if err != nil {
		return d, invalidInputError("%v", err)
	}
	d.Days, d.Scopes, d.DaysGiven, d.ScopesSet = n, scopes, true, true
	return d, nil
}

// scimValidateDays is the form's check of a typed lifetime.
func scimValidateDays(v string) error {
	_, err := scimParseDays(v)
	return err
}

// scimRequireScope is the form's check that at least one scope is chosen.
func scimRequireScope(v []string) error {
	if len(v) == 0 {
		return fmt.Errorf("choose at least one scope")
	}
	return nil
}

// scimParseDays reads a lifetime typed into the form.
func scimParseDays(v string) (int, error) {
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || n < scimMinDays || n > scimMaxDays {
		return 0, fmt.Errorf("a credential lives from %d to %d days", scimMinDays, scimMaxDays)
	}
	return n, nil
}

// scimCredentialRequest checks a draft and returns the request it sends: each scope once, in the
// route's spelling, and the lifetime within its bounds. No scope given means all four.
func scimCredentialRequest(d scimCredentialDraft) (api.ScimCredentialRequest, error) {
	if d.Days < scimMinDays || d.Days > scimMaxDays {
		return api.ScimCredentialRequest{}, refusal(clierr.CodeInvalidFlag, "",
			"--expires-in-days %d is out of range: a credential lives from %d to %d days", d.Days, scimMinDays, scimMaxDays)
	}
	seen := map[string]bool{}
	var scopes []string
	for _, raw := range d.Scopes {
		for _, part := range strings.Split(raw, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			scope, err := canonicalOneOf("scope", part, scimScopes)
			if err != nil {
				return api.ScimCredentialRequest{}, err
			}
			if !seen[scope] {
				seen[scope] = true
				scopes = append(scopes, scope)
			}
		}
	}
	if len(scopes) == 0 {
		scopes = append([]string{}, scimScopes...)
	}
	return api.ScimCredentialRequest{ExpiresInDays: d.Days, Scopes: scopes}, nil
}

// printScimIssued writes a credential that was just issued. For a person: what happened and the
// shown-once notice on stderr, then on stdout the values the identity provider is configured with,
// labelled as that mode's identity provider names them (the console's show-once dialog), the secret
// last. For a program: the result, whose object carries the token.
func printScimIssued(p *Printer, issued *api.ScimIssuedCredential, action ResultAction, sentence, next string) error {
	result := MutationResult{ID: issued.ConnectionID, Kind: scimKindConnection, Action: action, Object: issued}
	human := p.Format == ui.FormatTable
	if human {
		ui.SuccessTo(p.Err, sentence)
		p.Note("The secret below is shown once: only its digest is stored. Copy it into your identity provider now.")
		fmt.Fprintln(p.Err)
	}
	mode := ""
	if issued.AuthMode != nil {
		mode = *issued.AuthMode
	}
	if err := p.Result(result, func(w io.Writer) {
		credential := fmt.Sprintf("%s (expires %s; %s)", issued.CredentialID, scimDate(issued.ExpiresAt), strings.Join(issued.Scopes, " "))
		switch mode {
		case "bearer":
			fmt.Fprintf(w, "SCIM connector base URL:  %s\n", issued.BaseURL)
			fmt.Fprintf(w, "Unique identifier field:  userName\n")
			fmt.Fprintf(w, "Credential:               %s\n", credential)
			fmt.Fprintf(w, "Bearer token:             %s\n", issued.Token)
		case "oauth":
			fmt.Fprintf(w, "Tenant URL:         %s\n", issued.BaseURL)
			fmt.Fprintf(w, "Token endpoint:     %s\n", issued.TokenURL)
			fmt.Fprintf(w, "Client identifier:  %s\n", issued.ConnectionID)
			fmt.Fprintf(w, "Credential:         %s\n", credential)
			fmt.Fprintf(w, "Client secret:      %s\n", issued.Token)
		default:
			fmt.Fprintf(w, "SCIM base URL:    %s\n", issued.BaseURL)
			fmt.Fprintf(w, "OAuth token URL:  %s\n", issued.TokenURL)
			fmt.Fprintf(w, "OAuth client ID:  %s\n", issued.ConnectionID)
			fmt.Fprintf(w, "Credential:       %s\n", credential)
			fmt.Fprintf(w, "Token:            %s\n", issued.Token)
		}
	}); err != nil {
		return err
	}
	if human && next != "" {
		fmt.Fprintln(p.Err)
		p.Note(next)
	}
	return nil
}

// ── connect ─────────────────────────────────────────────────────────────────────────────────────

var scimConnectCmd = &cobra.Command{
	Use:   "connect",
	Short: "Connect an identity provider, and issue its first credential",
	Long: `Create a SCIM connection for an identity provider, with its first credential, and print what
the identity provider is configured with. The secret is shown once; copy it now.

--name is what your team calls the identity provider (required; asked for on a terminal). --mode is
how it signs in, one way per connection: bearer (the default: a bearer token, for Okta and most
providers, which is given the SCIM connector base URL and the token) or oauth (OAuth client
credentials, for the Microsoft Entra ID gallery app, which is given the tenant URL, the token
endpoint, the client identifier and the client secret).

--expires-in-days sets how long the credential lives, from 1 to 365 (a year by default);
--scope limits what it may do (all four scopes by default; repeat the flag, or separate scopes with
commas). On a terminal, what you leave out is asked for. --dry-run checks the input and sends
nothing. Needs an Enterprise plan.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		draft := scimConnectDraft{
			Name: scimConnectIdentity.Name, Mode: scimConnectIdentity.Mode, ModeGiven: cmd.Flags().Changed("mode"),
			Credential: scimDraftFrom(cmd, scimConnectFlags),
		}
		if err := runScimConnect(client, resultPrinter(cmd), draft, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(scimError(err))
		}
	},
}

// runScimConnect completes the connection request, then creates the connection (or reports that it
// would).
func runScimConnect(c scimClient, p *Printer, d scimConnectDraft, dryRun bool) error {
	req, err := completeScimConnect(d)
	if err != nil {
		return err
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			Kind: scimKindConnection, Action: ResultCreated, Object: plannedRequest{Request: req},
		}, fmt.Sprintf("Would connect %s (%s) with a credential that lives %d days (%s)",
			req.Name, req.AuthMode, req.ExpiresInDays, strings.Join(req.Scopes, " ")))
	}
	var issued *api.ScimIssuedCredential
	runSpinner("Connecting...", func() { issued, err = c.CreateScimConnection(req) })
	if err != nil {
		return err
	}
	if issued == nil || issued.Token == "" {
		return errNoRecord("SCIM connection")
	}
	return printScimIssued(p, issued, ResultCreated,
		"Connected "+scimLabel(issued.Name, issued.ConnectionID)+": SCIM connection "+issued.ConnectionID,
		"Configure your identity provider with those values. `alethia scim show` shows the connection again, without the token.")
}

// ── rotate ──────────────────────────────────────────────────────────────────────────────────────

var scimRotateCmd = &cobra.Command{
	Use:   "rotate [connection]",
	Short: "Issue a new credential for a connection",
	Long: `Issue another credential for a SCIM connection, to rotate: give your identity provider the new
token, then revoke the old credential with ` + "`alethia scim revoke`" + `. A connection holds at most two
live credentials, so a third is refused until one is revoked. The token is shown once.

Pass the connection's id, or pick it on a terminal. --expires-in-days and --scope work as for
` + "`alethia scim connect`" + `. --dry-run checks the input and sends nothing. Needs an Enterprise plan.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := scimClientFor()
		if err != nil {
			fail(err)
		}
		draft := scimDraftFrom(cmd, scimRotateFlags)
		if err := runScimRotate(client, resultPrinter(cmd), firstArg(args), draft, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(scimError(err))
		}
	},
}

// runScimRotate resolves the connection, completes the request, and issues the credential (or
// reports that it would).
func runScimRotate(c scimClient, p *Printer, id string, d scimCredentialDraft, dryRun bool) error {
	ref, err := resolveScimConnection(c, scimCmdRotate, id)
	if err != nil {
		return err
	}
	req, err := completeScimCredential(scimCmdRotate, d)
	if err != nil {
		return err
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: ref.ID, Kind: scimKindConnection, Action: ResultUpdated, Object: plannedRequest{Request: req},
		}, fmt.Sprintf("Would issue a credential for %s that lives %d days (%s)",
			ref.ID, req.ExpiresInDays, strings.Join(req.Scopes, " ")))
	}
	announceResolvedChoice(ref.Summary, "Rotating")
	var issued *api.ScimIssuedCredential
	runSpinner("Issuing credential...", func() { issued, err = c.IssueScimCredential(ref.ID, req) })
	if err != nil {
		return notFoundHint(err, scimListCommand)
	}
	if issued == nil || issued.Token == "" {
		return errNoRecord("SCIM credential")
	}
	return printScimIssued(p, issued, ResultUpdated,
		"Issued credential "+issued.CredentialID+" for SCIM connection "+issued.ConnectionID,
		"Give your identity provider the new token, then revoke the old credential with `alethia scim revoke`.")
}

// ── revoke ──────────────────────────────────────────────────────────────────────────────────────

var scimRevokeCmd = &cobra.Command{
	Use:   "revoke [credential]",
	Short: "Revoke a SCIM credential",
	Long: `Revoke one SCIM credential at once: your identity provider can no longer use it, as a bearer
token or for OAuth. This cannot be undone. Rotate first (` + "`alethia scim rotate`" + `) if the
connection should keep working.

Pass the credential's id, or pick it on a terminal from the organization's active credentials.
--connection names its connection and saves a lookup. You confirm; in a script, pass --yes.
--dry-run names the credential and revokes nothing. Works after the plan lapses.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runScimRevokeCmd(cmd, args); err != nil {
			fail(scimError(err))
		}
	},
}

// scimCredentialPickSpec is how `scim revoke` asks which credential.
func scimCredentialPickSpec() orgPickSpec {
	return orgPickSpec{
		Field:   mustOrgField(scimCmdRevoke, scimKeyCredential),
		Noun:    "SCIM credential",
		ListCmd: "alethia scim show",
		Empty:   "this organization has no active SCIM credentials",
	}
}

// scimCredentialRef is a credential and the connection it belongs to.
type scimCredentialRef struct {
	orgRef
	ConnectionID string
}

// resolveScimCredential answers "which credential, of which connection" from the positional, the
// --connection flag, or the picker over every active credential.
func resolveScimCredential(c scimClient, credentialID, connectionID string) (scimCredentialRef, error) {
	credentialID, connectionID = strings.TrimSpace(credentialID), strings.TrimSpace(connectionID)
	if credentialID != "" && connectionID != "" {
		return scimCredentialRef{orgRef: orgRef{ID: credentialID}, ConnectionID: connectionID}, nil
	}
	owner := map[string]string{}
	list := func() ([]orgChoice, error) {
		conns, err := c.ListScimConnections()
		if err != nil {
			return nil, err
		}
		var out []orgChoice
		for _, conn := range conns {
			if connectionID != "" && conn.ConnectionID != connectionID {
				continue
			}
			for _, k := range conn.Credentials {
				if k.Status != "active" {
					continue
				}
				owner[k.CredentialID] = conn.ConnectionID
				out = append(out, orgChoice{ID: k.CredentialID,
					Label: k.CredentialID + " " + ui.SymbolBullet + " " + conn.ConnectionID + " " + ui.SymbolBullet + " " + scimCredentialSummary(k)})
			}
		}
		return out, nil
	}
	if credentialID != "" {
		choices, err := list()
		if err != nil {
			return scimCredentialRef{}, err
		}
		for _, ch := range choices {
			if ch.ID == credentialID {
				return scimCredentialRef{orgRef: orgRef{ID: ch.ID, Summary: ch.Label}, ConnectionID: owner[ch.ID]}, nil
			}
		}
		return scimCredentialRef{}, refusal(clierr.CodeNotFound, "alethia scim show",
			"no active SCIM credential %q in this organization", credentialID)
	}
	ref, err := resolveOrgChoice(scimCredentialPickSpec(), "", "", list)
	if err != nil {
		return scimCredentialRef{}, err
	}
	return scimCredentialRef{orgRef: ref, ConnectionID: owner[ref.ID]}, nil
}

// runScimRevokeCmd is `scim revoke`: it resolves the credential, confirms, and revokes it.
func runScimRevokeCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	client, err := scimClientFor()
	if err != nil {
		return err
	}
	ref, err := resolveScimCredential(client, firstArg(args), scimRevokeFlags.Connection)
	if err != nil {
		return err
	}
	result := MutationResult{ID: ref.ID, Kind: scimKindCredential, Action: ResultDeleted,
		Object: scimRevokedRecord{CredentialID: ref.ID, ConnectionID: ref.ConnectionID}}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, result, "Would revoke SCIM credential "+ref.ID+" of connection "+ref.ConnectionID)
	}
	announceResolvedChoice(ref.Summary, "Revoking")
	ok, err := confirmChange(scimRevokeFlags.Yes,
		"alethia scim revoke "+shellQuote(ref.ID)+" --connection "+shellQuote(ref.ConnectionID),
		"Revoke this SCIM credential?",
		"Your identity provider can no longer use it, at once. This cannot be undone.")
	if err != nil || !ok {
		return err
	}
	if err := client.RevokeScimCredential(ref.ConnectionID, ref.ID); err != nil {
		return notFoundHint(err, "alethia scim show")
	}
	return printChange(p, result, "Revoked SCIM credential "+ref.ID)
}

// scimRevokedRecord is the `object` of a revoke's result.
type scimRevokedRecord struct {
	CredentialID string `json:"credential_id"`
	ConnectionID string `json:"connection_id"`
}

// ── disconnect ──────────────────────────────────────────────────────────────────────────────────

var scimDisconnectCmd = &cobra.Command{
	Use:   "disconnect [connection]",
	Short: "Disconnect an identity provider",
	Long: `Decommission a SCIM connection: it and every credential of it stop working, so the identity
provider can no longer create, change or remove members. The members it provisioned stay members,
managed by hand from then on. This cannot be undone.

Pass the connection's id, or pick it on a terminal. You confirm; in a script, pass --yes.
--dry-run names the connection and changes nothing. Works after the plan lapses.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runScimDisconnectCmd(cmd, args); err != nil {
			fail(scimError(err))
		}
	},
}

// runScimDisconnectCmd is `scim disconnect`: it resolves the connection, confirms, and decommissions it.
func runScimDisconnectCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	client, err := scimClientFor()
	if err != nil {
		return err
	}
	ref, err := resolveScimConnection(client, scimCmdDisconnect, firstArg(args))
	if err != nil {
		return err
	}
	result := removalResult(scimKindConnection, ref)
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, result, "Would disconnect SCIM connection "+ref.ID)
	}
	announceResolvedChoice(ref.Summary, "Disconnecting")
	ok, err := confirmChange(scimDisconnectFlags.Yes, "alethia scim disconnect "+shellQuote(ref.ID),
		"Disconnect this identity provider?",
		"The connection and every credential of it stop working at once. Provisioned members stay members. This cannot be undone.")
	if err != nil || !ok {
		return err
	}
	if err := client.DecommissionScimConnection(ref.ID); err != nil {
		return notFoundHint(err, scimListCommand)
	}
	return printChange(p, result, "Disconnected SCIM connection "+ref.ID)
}

// addScimCredentialFlags registers --expires-in-days and --scope on a command that issues a credential.
func addScimCredentialFlags(cmd *cobra.Command, f *scimCredentialFlags) {
	cmd.Flags().IntVar(&f.Days, "expires-in-days", scimDefaultDays,
		"How many days the new credential lives, from 1 to 365")
	cmd.Flags().StringSliceVar(&f.Scopes, "scope", nil,
		"A scope the new credential carries: scim.users.read, scim.users.write, scim.groups.read or scim.groups.write (repeatable; all four when left out)")
}

func init() {
	scimConnectCmd.Flags().StringVar(&scimConnectIdentity.Name, "name", "",
		"What your team calls this identity provider, such as Okta (asked for on a terminal)")
	scimConnectCmd.Flags().StringVar(&scimConnectIdentity.Mode, "mode", scimDefaultMode,
		"How the identity provider signs in: bearer (a bearer token) or oauth (OAuth client credentials, for Entra ID)")
	addScimCredentialFlags(scimConnectCmd, &scimConnectFlags)
	addScimCredentialFlags(scimRotateCmd, &scimRotateFlags)
	scimRevokeCmd.Flags().StringVar(&scimRevokeFlags.Connection, "connection", "",
		"The credential's connection; looked up from the credential when left out")
	addYesFlag(scimRevokeCmd, &scimRevokeFlags.Yes)
	addYesFlag(scimDisconnectCmd, &scimDisconnectFlags.Yes)
	scimCmd.AddCommand(scimConnectCmd, scimRotateCmd, scimRevokeCmd, scimDisconnectCmd)
}
