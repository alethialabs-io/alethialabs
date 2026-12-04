// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia sso create|update|delete` — an organization's identity providers from the CLI (#8317).
//
// The routes behind these run the SAME write path the console's SSO settings run
// (apps/console/lib/sso/provider-writes.ts, and the enterprise SSO port behind it): the PDP's
// member:manage_members, then the caller's active owner/admin membership, the Enterprise `sso`
// entitlement, the provider caps and the identity provider's own configuration checks (OIDC
// discovery included). So a refusal printed here is the console's refusal, in the console's words.
//
// Secrets go in, never come out: the client secret and the signing certificate are sent and are
// never printed back — not by a dry run, not in any output format. The client secret is best piped
// in with --client-secret-stdin; a flag value lands in the shell history and the process list.

// govKindSsoProvider is the `kind` of an SSO provider change's result.
const govKindSsoProvider = "sso_provider"

// ssoProtocols are the protocols a provider can speak, as the route spells them.
var ssoProtocols = []string{"oidc", "saml"}

// ssoCreateFlags are `sso create`'s flag values. Reset between test runs by the flag walk in
// hyg_cli_confirm_test.go.
var ssoCreateFlags struct {
	Type, Domain, Issuer            string
	ClientID, ClientSecret          string
	ClientSecretStdin               bool
	EntryPoint, CertFile, IdpEntity string
	IdpMetadataURL, IdpMetadataFile string
	MappingEmail, MappingName       string
}

// ssoUpdateFlags are `sso update`'s flag values.
var ssoUpdateFlags struct {
	Select                          string
	Domain, Issuer                  string
	ClientID, ClientSecret          string
	ClientSecretStdin               bool
	EntryPoint, CertFile, IdpEntity string
	IdpMetadataURL, IdpMetadataFile string
	MappingEmail, MappingName       string
}

// ssoDeleteFlags are `sso delete`'s flag values.
var ssoDeleteFlags struct {
	Select string
	Yes    bool
}

// ssoCreateExample is the complete command line the missing-value refusals of `sso create` offer.
const ssoCreateExample = `alethia sso create okta --type oidc --domain example.com --issuer https://example.okta.com --client-id 0oa1example`

var ssoCreateCmd = &cobra.Command{
	Use:   "create [provider_id]",
	Short: "Register an SSO identity provider",
	Long: `Register an identity provider for the active organization, so its people can sign in with
single sign-on. The provider id is a short lowercase slug (okta, entra-prod) used in sign-in URLs
and in the DNS record that verifies the domain.

  OIDC  --issuer is the issuer URL; its discovery document is read and checked. Pass --client-id
        and the client secret (--client-secret-stdin reads it from stdin).
  SAML  No --issuer: Alethia sets the provider's SP entity ID. Pass the IdP's metadata with
        --idp-metadata-url or --idp-metadata-file, and its entity ID, single sign-on URL and
        signing certificate are read from it. Or pass them: --idp-entity-id, --entry-point (the
        IdP single sign-on URL) and --cert-file (PEM). A value you pass wins over the metadata's.

--mapping-email and --mapping-name name the IdP claims that carry a person's email and name; left
out, each protocol's defaults apply. Omit anything on a terminal and you are asked for it.

For SAML, this prints Alethia's details for your IdP: the ACS URL, the SP entity ID and the SP
metadata URL, to paste into the SAML app in your identity provider. The provider starts
unverified: publish the DNS TXT record this prints, then verify the domain in the console's SSO
settings before anyone can sign in through it. The client secret and the
certificate are never printed back. --dry-run checks the input and sends nothing.

Single sign-on requires an Enterprise plan, and only an organization owner or admin can register a
provider.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runSsoCreateCmd(cmd, args, os.Stdin); err != nil {
			fail(governanceError(err))
		}
	},
}

// ssoDraft is one answered `sso create`: the same values whether they arrived as flags or answers.
type ssoDraft struct {
	ProviderID, Type, Domain, Issuer string
	ClientID, ClientSecret           string
	EntryPoint, Cert, IdpEntityID    string
	IdpMetadataURL, IdpMetadataXML   string
	MappingEmail, MappingName        string
}

// fromMetadata reports whether the draft names the SAML IdP's metadata, which fills the IdP values.
func (d ssoDraft) fromMetadata() bool {
	return strings.TrimSpace(d.IdpMetadataURL) != "" || strings.TrimSpace(d.IdpMetadataXML) != ""
}

// spec is the draft as the client sends it.
func (d ssoDraft) spec() api.SsoProviderSpec {
	return api.SsoProviderSpec{
		Type: d.Type, ProviderID: d.ProviderID, Domain: d.Domain, Issuer: d.Issuer,
		ClientID: d.ClientID, ClientSecret: d.ClientSecret,
		EntryPoint: d.EntryPoint, Cert: d.Cert, IdpEntityID: d.IdpEntityID,
		IdpMetadataURL: d.IdpMetadataURL, IdpMetadataXML: d.IdpMetadataXML,
		MappingEmail: d.MappingEmail, MappingName: d.MappingName,
	}
}

// missing returns the fields the draft still needs, in the order of the spec: the three every
// provider takes, then the ones its protocol takes. SAML needs its IdP's three values unless its
// metadata is given, which fills them. An unknown protocol needs nothing more here; the protocol
// check refuses it.
func (d ssoDraft) missing() []orgField {
	const command = "alethia sso create"
	var out []orgField
	need := func(value, key string) {
		if strings.TrimSpace(value) == "" {
			out = append(out, mustOrgField(command, key))
		}
	}
	need(d.ProviderID, orgFieldKeyProviderID)
	need(d.Type, orgFieldKeyProtocol)
	need(d.Domain, orgFieldKeyDomain)
	switch strings.ToLower(strings.TrimSpace(d.Type)) {
	case "oidc":
		need(d.Issuer, orgFieldKeyIssuer)
		need(d.ClientID, orgFieldKeyClientID)
		need(d.ClientSecret, orgFieldKeyClientSecret)
	case "saml":
		if !d.fromMetadata() {
			need(d.IdpEntityID, orgFieldKeyIdpEntityID)
			need(d.EntryPoint, orgFieldKeyEntryPoint)
			need(d.Cert, orgFieldKeyCert)
		}
	}
	return out
}

// readSsoSecret returns the client secret: from --client-secret, or from stdin when
// --client-secret-stdin was given. Naming it both ways is refused, as is an empty stdin.
func readSsoSecret(flagValue string, fromStdin bool, stdin io.Reader, command string) (string, error) {
	if !fromStdin {
		return flagValue, nil
	}
	if flagValue != "" {
		return "", refusal(clierr.CodeInvalidUsage, "",
			"--client-secret and --client-secret-stdin both name the client secret: pass one of them")
	}
	raw, err := io.ReadAll(stdin)
	if err != nil {
		return "", invalidInputError("read --client-secret-stdin from stdin: %v", err)
	}
	secret := strings.TrimSpace(string(raw))
	if secret == "" {
		return "", refusal(clierr.CodeInputRequired, `printf %s "$CLIENT_SECRET" | `+command+" --client-secret-stdin",
			"--client-secret-stdin was given and stdin was empty")
	}
	return secret, nil
}

// readCertFile returns the PEM in path, or "" when no path was given.
func readCertFile(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", invalidInputError("read --cert-file %s: %v", path, err)
	}
	cert := strings.TrimSpace(string(raw))
	if cert == "" {
		return "", invalidInputError("--cert-file %s is empty", path)
	}
	return cert, nil
}

// readMetadataFile returns the IdP metadata XML in path, or "" when no path was given.
func readMetadataFile(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", invalidInputError("read --idp-metadata-file %s: %v", path, err)
	}
	xml := strings.TrimSpace(string(raw))
	if xml == "" {
		return "", invalidInputError("--idp-metadata-file %s is empty", path)
	}
	return xml, nil
}

// metadataSourceRefusal refuses naming the IdP's metadata twice.
func metadataSourceRefusal(url, file string) error {
	if strings.TrimSpace(url) != "" && strings.TrimSpace(file) != "" {
		return refusal(clierr.CodeInvalidUsage, "",
			"--idp-metadata-url and --idp-metadata-file both name the IdP's metadata: pass one of them")
	}
	return nil
}

// errSamlIssuer is the refusal of --issuer on a SAML provider (#8363): on SAML the issuer is
// Alethia's own SP entity id, which Alethia sets, so the flag would name the wrong party.
var errSamlIssuer = refusal(clierr.CodeInvalidUsage, "",
	"--issuer is not used for SAML: Alethia sets its own SP entity ID. Pass your IdP's entity ID as --idp-entity-id, or pass --idp-metadata-url.")

// runSsoCreateCmd is `sso create`: it reads the secret and the certificate, fills the draft from
// the flags and the form, and registers the provider.
func runSsoCreateCmd(cmd *cobra.Command, args []string, stdin io.Reader) error {
	p := resultPrinter(cmd)
	f := ssoCreateFlags
	secret, err := readSsoSecret(f.ClientSecret, f.ClientSecretStdin, stdin, "alethia sso create")
	if err != nil {
		return err
	}
	cert, err := readCertFile(f.CertFile)
	if err != nil {
		return err
	}
	if err := metadataSourceRefusal(f.IdpMetadataURL, f.IdpMetadataFile); err != nil {
		return err
	}
	metadata, err := readMetadataFile(f.IdpMetadataFile)
	if err != nil {
		return err
	}
	draft := ssoDraft{
		Type: f.Type, Domain: f.Domain, Issuer: f.Issuer,
		ClientID: f.ClientID, ClientSecret: secret,
		EntryPoint: f.EntryPoint, Cert: cert, IdpEntityID: f.IdpEntity,
		IdpMetadataURL: strings.TrimSpace(f.IdpMetadataURL), IdpMetadataXML: metadata,
		MappingEmail: f.MappingEmail, MappingName: f.MappingName,
	}
	if len(args) > 0 {
		draft.ProviderID = strings.TrimSpace(args[0])
	}
	draft, err = resolveSsoDraft(draft)
	if err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return runSsoCreate(nil, p, draft, true)
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	return runSsoCreate(api.NewClient(token), p, draft, false)
}

// resolveSsoDraft checks the protocol, then asks for whatever is still missing. With nobody to ask,
// the refusal names exactly the flags still missing.
func resolveSsoDraft(draft ssoDraft) (ssoDraft, error) {
	draft.Type = strings.TrimSpace(draft.Type)
	if draft.Type != "" {
		canonical, err := canonicalOneOf("type", draft.Type, ssoProtocols)
		if err != nil {
			return draft, err
		}
		draft.Type = canonical
	}
	if draft.Type == "saml" && strings.TrimSpace(draft.Issuer) != "" {
		return draft, errSamlIssuer
	}
	missing := draft.missing()
	if len(missing) == 0 {
		return draft, nil
	}
	if err := requireInteractiveForm(); err != nil {
		e := refuseNoForm(missing...)
		e.Hint = ssoCreateExample
		return draft, e
	}
	return askSsoDraft(draft)
}

// askSsoDraft opens the create form for what the flags did not supply. TWO forms, as
// `channels create` has: the protocol decides which settings are asked, so it is settled first.
func askSsoDraft(draft ssoDraft) (ssoDraft, error) {
	const command = "alethia sso create"
	var first []huh.Field
	input := func(key string, value *string) {
		if strings.TrimSpace(*value) != "" {
			return
		}
		f := mustOrgField(command, key)
		first = append(first, huh.NewInput().Title(f.Title).Description(f.Description).Value(value).
			Validate(requireNonEmpty(strings.ToLower(f.Title))))
	}
	input(orgFieldKeyProviderID, &draft.ProviderID)
	if strings.TrimSpace(draft.Type) == "" {
		f := mustOrgField(command, orgFieldKeyProtocol)
		first = append(first, huh.NewSelect[string]().Title(f.Title).Description(f.Description).
			Options(huh.NewOption("OIDC (OpenID Connect)", "oidc"), huh.NewOption("SAML 2.0", "saml")).
			Value(&draft.Type))
	}
	input(orgFieldKeyDomain, &draft.Domain)
	if len(first) > 0 {
		if err := runHuhForm(huh.NewGroup(first...)); err != nil {
			return draft, err
		}
	}

	var second []huh.Field
	settings := func(key string, value *string, field func(orgField) huh.Field) {
		if strings.TrimSpace(*value) == "" {
			second = append(second, field(mustOrgField(command, key)))
		}
	}
	plain := func(value *string) func(orgField) huh.Field {
		return func(f orgField) huh.Field {
			return huh.NewInput().Title(f.Title).Description(f.Description).Value(value).
				Validate(requireNonEmpty(strings.ToLower(f.Title)))
		}
	}
	if draft.Type == "oidc" {
		settings(orgFieldKeyIssuer, &draft.Issuer, plain(&draft.Issuer))
		settings(orgFieldKeyClientID, &draft.ClientID, plain(&draft.ClientID))
		// Masked: the secret is a credential, and an unmasked field leaves it in the scrollback.
		settings(orgFieldKeyClientSecret, &draft.ClientSecret, func(f orgField) huh.Field {
			return huh.NewInput().Title(f.Title).Description(f.Description).EchoMode(huh.EchoModePassword).
				Value(&draft.ClientSecret).Validate(requireNonEmpty("client secret"))
		})
	} else if !draft.fromMetadata() {
		// The IdP's own three values; its metadata, when given, fills them instead.
		settings(orgFieldKeyIdpEntityID, &draft.IdpEntityID, plain(&draft.IdpEntityID))
		settings(orgFieldKeyEntryPoint, &draft.EntryPoint, plain(&draft.EntryPoint))
		settings(orgFieldKeyCert, &draft.Cert, func(f orgField) huh.Field {
			return huh.NewText().Title(f.Title).Description(f.Description).Value(&draft.Cert).
				Validate(requireNonEmpty("signing certificate"))
		})
	}
	if len(second) > 0 {
		if err := runHuhForm(huh.NewGroup(second...)); err != nil {
			return draft, err
		}
	}
	draft.ProviderID = strings.TrimSpace(draft.ProviderID)
	draft.Domain = strings.TrimSpace(draft.Domain)
	draft.Issuer = strings.TrimSpace(draft.Issuer)
	draft.IdpEntityID = strings.TrimSpace(draft.IdpEntityID)
	return draft, nil
}

// ssoCreateRequest is the request `sso create` sends, as a dry run reports it. The secret and the
// certificate are reported as present or absent, never by value.
type ssoCreateRequest struct {
	ProviderID         string `json:"provider_id"`
	Type               string `json:"type"`
	Domain             string `json:"domain"`
	Issuer             string `json:"issuer,omitempty"`
	ClientID           string `json:"client_id,omitempty"`
	HasClientSecret    bool   `json:"has_client_secret"`
	EntryPoint         string `json:"entry_point,omitempty"`
	HasCert            bool   `json:"has_cert"`
	IdpEntityID        string `json:"idp_entity_id,omitempty"`
	IdpMetadataURL     string `json:"idp_metadata_url,omitempty"`
	HasIdpMetadataFile bool   `json:"has_idp_metadata_file"`
	MappingEmail       string `json:"mapping_email,omitempty"`
	MappingName        string `json:"mapping_name,omitempty"`
}

// ssoRegistration is the `object` of a create's result: the provider, and the record that will
// verify its domain.
type ssoRegistration struct {
	Provider           *api.SsoProvider           `json:"sso_provider"`
	DomainVerification *api.SsoDomainVerification `json:"domain_verification"`
}

// ssoCreator is the one call `sso create` makes.
type ssoCreator interface {
	CreateSsoProvider(spec api.SsoProviderSpec) (*api.SsoProvider, *api.SsoDomainVerification, error)
}

// runSsoCreate registers the provider (or reports what it would send) and prints the record to
// publish.
func runSsoCreate(c ssoCreator, p *Printer, draft ssoDraft, dryRun bool) error {
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: draft.ProviderID, Kind: govKindSsoProvider, Action: ResultCreated,
			Object: plannedRequest{Request: ssoCreateRequest{
				ProviderID: draft.ProviderID, Type: draft.Type, Domain: draft.Domain, Issuer: draft.Issuer,
				ClientID: draft.ClientID, HasClientSecret: draft.ClientSecret != "",
				EntryPoint: draft.EntryPoint, HasCert: draft.Cert != "", IdpEntityID: draft.IdpEntityID,
				IdpMetadataURL: draft.IdpMetadataURL, HasIdpMetadataFile: draft.IdpMetadataXML != "",
				MappingEmail: draft.MappingEmail, MappingName: draft.MappingName,
			}},
		}, fmt.Sprintf("Would register %s provider %s for %s", draft.Type, draft.ProviderID, draft.Domain))
	}
	var (
		provider *api.SsoProvider
		record   *api.SsoDomainVerification
		err      error
	)
	runSpinner("Registering SSO provider...", func() { provider, record, err = c.CreateSsoProvider(draft.spec()) })
	if err != nil {
		return err
	}
	if provider == nil || record == nil {
		return errNoRecord("SSO provider")
	}
	sentence := fmt.Sprintf("Registered %s provider %s for %s (%s).", provider.ProviderType, draft.ProviderID, provider.Domain, provider.ID)
	if draft.fromMetadata() {
		sentence += "\nRead your IdP's metadata:\n" + ssoDetailLines(ssoIdpRows(*provider))
	}
	sentence += "\nAlethia's details for your IdP:\n" + ssoDetailLines(ssoSpRows(*provider))
	sentence += fmt.Sprintf("\nPublish a DNS TXT record named %s with the value %s, "+
		"then verify the domain in the console's SSO settings; sign-in stays off until it is verified.",
		record.Record, record.Token)
	return printChange(p, MutationResult{
		ID: provider.ID, Kind: govKindSsoProvider, Action: ResultCreated,
		Object: ssoRegistration{Provider: provider, DomainVerification: record},
	}, sentence)
}

// ssoDetailLines renders label/value rows as aligned, indented lines.
func ssoDetailLines(rows [][]string) string {
	width := 0
	for _, r := range rows {
		if len(r[0]) > width {
			width = len(r[0])
		}
	}
	lines := make([]string, len(rows))
	for i, r := range rows {
		lines[i] = fmt.Sprintf("  %-*s  %s", width, r[0], r[1])
	}
	return strings.Join(lines, "\n")
}

// ── update ──────────────────────────────────────────────────────────────────────────────────────

var ssoUpdateCmd = &cobra.Command{
	Use:   "update [id]",
	Short: "Change an SSO identity provider",
	Long: `Change a configured identity provider. Name it with --domain, the email domain it serves, or
pass its id; with neither on a terminal, pick from the organization's providers.

Pass only what changes: --new-domain and the protocol's own settings (OIDC: --issuer,
--client-id, --client-secret or --client-secret-stdin; SAML: --entry-point, --cert-file,
--idp-entity-id, or --idp-metadata-url / --idp-metadata-file, which fill the ones you leave out —
reading the metadata again is how a rotated certificate is picked up). Everything not passed keeps its stored value, the secret and the certificate
included. --mapping-email or --mapping-name REPLACES the stored claim mapping as a whole. With
nothing to change on a terminal, you are asked, starting from the provider's current values.

A changed domain has to be verified again. Changing who the provider's identities are (the
issuer, the client id, the IdP entity id or sign-on URL) is refused while anyone signs in through
it. --dry-run shows the change and sends nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runSsoUpdateCmd(cmd, args, os.Stdin); err != nil {
			fail(governanceError(err))
		}
	},
}

// ssoUpdatePickSpec is how `sso update` asks which provider.
var ssoUpdatePickSpec = orgPickSpec{
	Field:   mustOrgField("alethia sso update", orgFieldKeyProvider),
	Noun:    "SSO provider",
	ListCmd: "alethia sso list",
	Empty:   "this organization has no SSO providers configured",
}

// ssoChangeRequest is the change `sso update` sends, as a dry run reports it. A secret or a
// certificate is reported as present, never by value.
type ssoChangeRequest struct {
	ID                 string `json:"id"`
	Domain             string `json:"domain,omitempty"`
	Issuer             string `json:"issuer,omitempty"`
	ClientID           string `json:"client_id,omitempty"`
	HasClientSecret    bool   `json:"has_client_secret"`
	EntryPoint         string `json:"entry_point,omitempty"`
	HasCert            bool   `json:"has_cert"`
	IdpEntityID        string `json:"idp_entity_id,omitempty"`
	IdpMetadataURL     string `json:"idp_metadata_url,omitempty"`
	HasIdpMetadataFile bool   `json:"has_idp_metadata_file"`
	MappingEmail       string `json:"mapping_email,omitempty"`
	MappingName        string `json:"mapping_name,omitempty"`
}

// empty reports whether the change names nothing to change.
func ssoChangeEmpty(c api.SsoProviderChange) bool {
	return c == api.SsoProviderChange{}
}

// ssoUpdater is what `sso update` calls: the current provider, and the change.
type ssoUpdater interface {
	ssoLister
	GetSsoProvider(id string) (*api.SsoProvider, error)
	UpdateSsoProvider(id string, change api.SsoProviderChange) (*api.SsoProvider, error)
}

// runSsoUpdateCmd is `sso update`: it resolves the provider, works out the change from the flags or
// the form, and saves it.
func runSsoUpdateCmd(cmd *cobra.Command, args []string, stdin io.Reader) error {
	p := resultPrinter(cmd)
	f := ssoUpdateFlags
	secret, err := readSsoSecret(f.ClientSecret, f.ClientSecretStdin, stdin, "alethia sso update")
	if err != nil {
		return err
	}
	cert, err := readCertFile(f.CertFile)
	if err != nil {
		return err
	}
	if err := metadataSourceRefusal(f.IdpMetadataURL, f.IdpMetadataFile); err != nil {
		return err
	}
	metadata, err := readMetadataFile(f.IdpMetadataFile)
	if err != nil {
		return err
	}
	change := api.SsoProviderChange{
		Domain: strings.TrimSpace(f.Domain), Issuer: strings.TrimSpace(f.Issuer),
		ClientID: strings.TrimSpace(f.ClientID), ClientSecret: secret,
		EntryPoint: strings.TrimSpace(f.EntryPoint), Cert: cert, IdpEntityID: strings.TrimSpace(f.IdpEntity),
		IdpMetadataURL: strings.TrimSpace(f.IdpMetadataURL), IdpMetadataXML: metadata,
		MappingEmail: strings.TrimSpace(f.MappingEmail), MappingName: strings.TrimSpace(f.MappingName),
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	ref, err := resolveOrgChoice(ssoUpdatePickSpec, id, f.Select, ssoChoices(client))
	if err != nil {
		return err
	}
	return runSsoUpdate(client, p, ref, change, cmdmeta.DryRunRequested(cmd))
}

// runSsoUpdate asks for the change when none was passed, then saves it (or reports it).
func runSsoUpdate(c ssoUpdater, p *Printer, ref orgRef, change api.SsoProviderChange, dryRun bool) error {
	if ssoChangeEmpty(change) {
		var current *api.SsoProvider
		var err error
		runSpinner("Fetching SSO provider...", func() { current, err = c.GetSsoProvider(ref.ID) })
		if err != nil {
			return notFoundHint(err, ssoUpdatePickSpec.ListCmd)
		}
		if current == nil {
			return errNoRecord("request")
		}
		change, err = promptSsoChange(*current)
		if err != nil {
			return err
		}
		if ssoChangeEmpty(change) {
			return refusal(clierr.CodeInvalidUsage, "", "nothing was changed, so nothing was sent")
		}
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: ref.ID, Kind: govKindSsoProvider, Action: ResultUpdated,
			Object: plannedRequest{Request: ssoChangeRequest{
				ID: ref.ID, Domain: change.Domain, Issuer: change.Issuer,
				ClientID: change.ClientID, HasClientSecret: change.ClientSecret != "",
				EntryPoint: change.EntryPoint, HasCert: change.Cert != "", IdpEntityID: change.IdpEntityID,
				IdpMetadataURL: change.IdpMetadataURL, HasIdpMetadataFile: change.IdpMetadataXML != "",
				MappingEmail: change.MappingEmail, MappingName: change.MappingName,
			}},
		}, "Would update SSO provider "+orgRefLabel(ref))
	}
	var saved *api.SsoProvider
	var err error
	runSpinner("Updating SSO provider...", func() { saved, err = c.UpdateSsoProvider(ref.ID, change) })
	if err != nil {
		return notFoundHint(err, ssoUpdatePickSpec.ListCmd)
	}
	if saved == nil {
		return errNoRecord("SSO provider")
	}
	sentence := fmt.Sprintf("Updated SSO provider %s (%s)", saved.Domain, saved.ID)
	if !saved.Enabled {
		sentence += ". Its domain is not verified; verify it in the console's SSO settings before anyone can sign in"
	}
	return printChange(p, MutationResult{ID: saved.ID, Kind: govKindSsoProvider, Action: ResultUpdated, Object: saved},
		sentence)
}

// promptSsoChange asks what to change, starting from the provider's current domain and its
// identity: the issuer of an OIDC provider, the IdP entity id of a SAML one (#8363 — a SAML
// provider's issuer is Alethia's SP entity id, never typed). A setting left blank keeps its stored
// value; secrets are never shown, only replaced.
func promptSsoChange(current api.SsoProvider) (api.SsoProviderChange, error) {
	const command = "alethia sso update"
	saml := current.ProviderType == "saml"
	domainField := mustOrgField(command, orgFieldKeyDomain)
	identityField := mustOrgField(command, orgFieldKeyIssuer)
	identity := current.Issuer
	if saml {
		identityField = mustOrgField(command, orgFieldKeyIdpEntityID)
		identity = current.Idp.EntityID
	}
	if !canPromptForm() {
		return api.SsoProviderChange{}, refuseNoForm(domainField, identityField)
	}
	domain := current.Domain
	stored := identity
	var a, b string
	fields := []huh.Field{
		huh.NewInput().Title(domainField.Title).Description(domainField.Description).Value(&domain).
			Validate(requireNonEmpty("domain")),
		huh.NewInput().Title(identityField.Title).Description(identityField.Description).Value(&identity).
			Validate(requireNonEmpty(strings.ToLower(identityField.Title))),
	}
	blank := " Leave blank to keep the stored one."
	if current.ProviderType == "oidc" {
		id := mustOrgField(command, orgFieldKeyClientID)
		secret := mustOrgField(command, orgFieldKeyClientSecret)
		fields = append(fields,
			huh.NewInput().Title(id.Title).Description(id.Description+"."+blank).Value(&a),
			huh.NewInput().Title(secret.Title).Description(secret.Description+"."+blank).
				EchoMode(huh.EchoModePassword).Value(&b))
	} else {
		entry := mustOrgField(command, orgFieldKeyEntryPoint)
		cert := mustOrgField(command, orgFieldKeyCert)
		fields = append(fields,
			huh.NewInput().Title(entry.Title).Description(entry.Description+"."+blank).Value(&a),
			huh.NewText().Title(cert.Title).Description(cert.Description+"."+blank).Value(&b))
	}
	if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
		return api.SsoProviderChange{}, err
	}
	var change api.SsoProviderChange
	if d := strings.TrimSpace(domain); d != current.Domain {
		change.Domain = d
	}
	if i := strings.TrimSpace(identity); i != stored {
		if saml {
			change.IdpEntityID = i
		} else {
			change.Issuer = i
		}
	}
	if current.ProviderType == "oidc" {
		change.ClientID, change.ClientSecret = strings.TrimSpace(a), strings.TrimSpace(b)
	} else {
		change.EntryPoint, change.Cert = strings.TrimSpace(a), strings.TrimSpace(b)
	}
	return change, nil
}

// ── delete ──────────────────────────────────────────────────────────────────────────────────────

var ssoDeleteCmd = &cobra.Command{
	Use:   "delete [id]",
	Short: "Remove an SSO identity provider",
	Long: `Remove a configured identity provider. The people who signed in through it can no longer do
so, and their sign-in links to it are removed. This cannot be undone.

Name it with --domain, the email domain it serves, or pass its id; with neither on a terminal,
pick from the organization's providers. You confirm by typing the provider's domain. With nobody
to ask, pass --yes. --dry-run names the provider that would be removed and removes nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runSsoDeleteCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// ssoDeletePickSpec is how `sso delete` asks which provider.
var ssoDeletePickSpec = orgPickSpec{
	Field:   mustOrgField("alethia sso delete", orgFieldKeyProvider),
	Noun:    "SSO provider",
	ListCmd: "alethia sso list",
	Empty:   "this organization has no SSO providers configured",
}

// runSsoDeleteCmd is `sso delete`: it resolves the provider, confirms by its domain, and removes it.
func runSsoDeleteCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	ref, err := resolveOrgChoice(ssoDeletePickSpec, id, ssoDeleteFlags.Select, ssoChoices(client))
	if err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, removalResult(govKindSsoProvider, ref), "Would remove SSO provider "+orgRefLabel(ref))
	}
	announceResolvedChoice(ref.Summary, "Removing")
	ok, err := confirmChangeByName(ssoDeleteFlags.Yes, "alethia sso delete "+shellQuote(ref.ID),
		"Remove this identity provider?",
		"People who sign in through it can no longer do so. This cannot be undone.",
		func() string { return ssoProviderDomain(client, &ref) })
	if err != nil || !ok {
		return err
	}
	return runSsoDelete(client, p, ref)
}

// ssoProviderDomain is what a person types to confirm removing ref: the provider's domain, learnt
// from the control plane and recorded on ref, or its id when it cannot be read.
func ssoProviderDomain(c interface {
	GetSsoProvider(id string) (*api.SsoProvider, error)
}, ref *orgRef) string {
	provider, err := c.GetSsoProvider(ref.ID)
	if err != nil || provider == nil || provider.Domain == "" {
		return ref.ID
	}
	ref.Name = provider.Domain
	return provider.Domain
}

// runSsoDelete removes a provider and confirms it.
func runSsoDelete(c interface{ DeleteSsoProvider(id string) error }, p *Printer, ref orgRef) error {
	if err := c.DeleteSsoProvider(ref.ID); err != nil {
		return notFoundHint(err, ssoDeletePickSpec.ListCmd)
	}
	return printChange(p, removalResult(govKindSsoProvider, ref), "Removed SSO provider "+orgRefLabel(ref))
}

func init() {
	c := ssoCreateCmd.Flags()
	c.StringVar(&ssoCreateFlags.Type, "type", "", "The protocol the identity provider speaks: oidc or saml")
	c.StringVar(&ssoCreateFlags.Domain, "domain", "", "The email domain the provider serves, e.g. example.com")
	c.StringVar(&ssoCreateFlags.Issuer, "issuer", "", "OIDC: the issuer URL, where discovery is read (SAML takes none: Alethia sets its SP entity ID)")
	c.StringVar(&ssoCreateFlags.ClientID, "client-id", "", "OIDC client id")
	c.StringVar(&ssoCreateFlags.ClientSecret, "client-secret", "", "OIDC client secret (prefer --client-secret-stdin)")
	c.BoolVar(&ssoCreateFlags.ClientSecretStdin, "client-secret-stdin", false, "Read the OIDC client secret from stdin")
	c.StringVar(&ssoCreateFlags.EntryPoint, "entry-point", "", "SAML: the IdP single sign-on URL")
	c.StringVar(&ssoCreateFlags.CertFile, "cert-file", "", "SAML: a file holding the IdP's signing certificate (PEM)")
	c.StringVar(&ssoCreateFlags.IdpEntity, "idp-entity-id", "", "SAML: the IdP's own entity ID (never Alethia's SP entity ID)")
	c.StringVar(&ssoCreateFlags.IdpMetadataURL, "idp-metadata-url", "", "SAML: the IdP's metadata URL; read once, it fills the IdP values you leave out")
	c.StringVar(&ssoCreateFlags.IdpMetadataFile, "idp-metadata-file", "", "SAML: a file holding the IdP's metadata XML; it fills the IdP values you leave out")
	c.StringVar(&ssoCreateFlags.MappingEmail, "mapping-email", "", "The IdP claim that carries a person's email")
	c.StringVar(&ssoCreateFlags.MappingName, "mapping-name", "", "The IdP claim that carries a person's name")

	u := ssoUpdateCmd.Flags()
	u.StringVar(&ssoUpdateFlags.Select, "domain", "", "Change the provider serving this email domain, instead of naming a provider id")
	u.StringVar(&ssoUpdateFlags.Domain, "new-domain", "", "Serve this email domain from now on (it must be verified again)")
	u.StringVar(&ssoUpdateFlags.Issuer, "issuer", "", "OIDC: a new issuer URL")
	u.StringVar(&ssoUpdateFlags.ClientID, "client-id", "", "OIDC: a new client id")
	u.StringVar(&ssoUpdateFlags.ClientSecret, "client-secret", "", "OIDC: a new client secret (prefer --client-secret-stdin)")
	u.BoolVar(&ssoUpdateFlags.ClientSecretStdin, "client-secret-stdin", false, "Read a new OIDC client secret from stdin")
	u.StringVar(&ssoUpdateFlags.EntryPoint, "entry-point", "", "SAML: a new IdP single sign-on URL")
	u.StringVar(&ssoUpdateFlags.CertFile, "cert-file", "", "SAML: a file holding a new signing certificate (PEM)")
	u.StringVar(&ssoUpdateFlags.IdpEntity, "idp-entity-id", "", "SAML: a new IdP entity ID")
	u.StringVar(&ssoUpdateFlags.IdpMetadataURL, "idp-metadata-url", "", "SAML: the IdP's metadata URL; read once, it fills the IdP values you leave out")
	u.StringVar(&ssoUpdateFlags.IdpMetadataFile, "idp-metadata-file", "", "SAML: a file holding the IdP's metadata XML; it fills the IdP values you leave out")
	u.StringVar(&ssoUpdateFlags.MappingEmail, "mapping-email", "", "The IdP claim that carries a person's email (replaces the stored mapping)")
	u.StringVar(&ssoUpdateFlags.MappingName, "mapping-name", "", "The IdP claim that carries a person's name (replaces the stored mapping)")

	ssoDeleteCmd.Flags().StringVar(&ssoDeleteFlags.Select, "domain", "",
		"Remove the provider serving this email domain, instead of naming a provider id")
	addYesFlag(ssoDeleteCmd, &ssoDeleteFlags.Yes)

	ssoCmd.AddCommand(ssoCreateCmd)
	ssoCmd.AddCommand(ssoUpdateCmd)
	ssoCmd.AddCommand(ssoDeleteCmd)
}
