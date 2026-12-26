// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"os"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/categories"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia connector connect <slug>` — store an API-key connector's credential (a registry, a chart
// repository, a secret store, observability, DNS) for the organization, as the console's connect
// form does, or hand a git connector off to the console, where its sign-in happens.
//
// SECRETS. A field the catalogue marks secret is read from a prompt that does not echo, from stdin
// (--secret-stdin) or from an environment variable (--from-env field=VAR) — never from a flag value,
// which would sit in the shell's history and in the process list. It travels only in the request
// body, is never printed, and no diagnostic names it. The command is in the `connector` family,
// which the local MCP server offers for reading only, and --secret-stdin alone keeps it out of every
// tool set (apps/cli/internal/mcp/tools.go Excluded): an agent is never handed or asked for a
// credential.

var (
	// connectorConnectFields is --field key=value, for the fields that are not secret.
	connectorConnectFields []string
	// connectorConnectFromEnv is --from-env field=VAR, for any field, secret or not.
	connectorConnectFromEnv []string
	// connectorConnectSecretStdin is --secret-stdin: the secret field(s) on stdin.
	connectorConnectSecretStdin bool
)

var connectorConnectCmd = &cobra.Command{
	Use:   "connect [connector]",
	Short: "Connect a registry, chart repository, secret store, observability or DNS connector",
	Long: `Connect an API-key connector for the whole organization: a container registry, a chart
repository, a secret store, an observability tool or a DNS provider. It stores the same credential
the console's connect form does, checks it against the provider, and says whether the provider
accepted it. A credential the provider refuses is stored anyway and listed as not verified.

Name the connector by its slug (cloudflare, ghcr, datadog, vault), or omit it for a picker. The
fields are the connector's own. Give the ones that are not secret with --field key=value. A secret
field is never taken from a flag value: it is asked for at a prompt that does not echo, read from
stdin with --secret-stdin, or read from an environment variable with --from-env key=VAR.

A git connector (github, gitlab, bitbucket) is connected in the console, where you sign in to it:
the command prints the address. A cloud is connected with its own command, such as
` + "`alethia connector aws`" + `.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		p := resultPrinter(cmd)
		slug := ""
		if len(args) == 1 {
			slug = args[0]
		}
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		if err := runConnectorConnect(p, api.NewClient(token), slug, connectOptions{
			Fields:      connectorConnectFields,
			FromEnv:     connectorConnectFromEnv,
			SecretStdin: connectorConnectSecretStdin,
			Stdin:       os.Stdin,
		}); err != nil {
			fail(err)
		}
	},
}

// connectorWriter is what `connector connect` needs of the control plane.
type connectorWriter interface {
	ListConnectionsPage() (*api.ConnectionList, error)
	ConnectConnector(slug string, fields map[string]string) (*api.ConnectionConnected, error)
}

// connectOptions are the inputs of one `connector connect` beyond the connector.
type connectOptions struct {
	Fields      []string
	FromEnv     []string
	SecretStdin bool
	Stdin       io.Reader
}

// kindConnection is the kind a result of the connections family names.
const kindConnection = "connection"

// connectionHandoff is the object of a result that hands a connection off to the console.
type connectionHandoff struct {
	Provider string `json:"provider"`
	// URL is the console page where the connection is finished.
	URL string `json:"url"`
}

// runConnectorConnect connects one connector, or hands it off.
func runConnectorConnect(p *Printer, client connectorWriter, slug string, opts connectOptions) error {
	if slug == "" {
		if err := requireInteractiveForm(); err != nil {
			return inputRequiredError(err, "no connector given: pass a connector slug such as cloudflare, ghcr or datadog")
		}
		chosen, err := pickCatalogConnector()
		if err != nil {
			return err
		}
		slug = chosen
	}

	meta, ok := categories.ConnectorBySlug(strings.ToLower(strings.TrimSpace(slug)))
	if !ok {
		return refusal(clierr.CodeNotFound, "run `alethia connector connect` with no argument for the list",
			"no connector %q", slug)
	}
	switch {
	case meta.Category == "cloud":
		if connectorHasProvider(meta.Slug) {
			return refusal(clierr.CodeInvalidUsage, "run `alethia connector "+meta.Slug+"`",
				"%s is a cloud: it is connected with its own command", meta.Name)
		}
		if err := requireCloudOffered(meta.Slug); err != nil {
			return err
		}
		return refusal(clierr.CodeInvalidUsage, "connect it in the console's Connectors page",
			"%s has no connector command in this release", meta.Name)
	case meta.Category == "git":
		return handOffToConsole(p, client, meta)
	case meta.AuthMethod != "api_key" || len(meta.Fields()) == 0:
		return refusal(clierr.CodeInvalidUsage, "choose it on a project's design; it uses the project's cloud account",
			"%s signs in with the cloud account's own identity, so there is no credential to connect", meta.Name)
	}

	fields, err := collectCredentialFields(meta, opts)
	if err != nil {
		return err
	}

	var res *api.ConnectionConnected
	runSpinner("Checking the credential with "+meta.Name+"...", func() {
		res, err = client.ConnectConnector(meta.Slug, fields)
	})
	if err != nil {
		return err
	}
	if res == nil {
		return errNoRecord("credential")
	}
	result := MutationResult{ID: meta.Slug, Kind: kindConnection, Action: ResultCreated, Object: res}
	return p.Result(result, func(w io.Writer) {
		if res.Verified {
			ui.SuccessTo(w, "Connected "+meta.Name+".")
			return
		}
		msg := "Stored, but " + meta.Name + " did not accept the credential when it was checked"
		if res.Message != "" {
			msg += ": " + res.Message
		}
		ui.WarningTo(w, msg+". Run the command again with a working credential.")
	})
}

// handOffToConsole prints where a connection made in a browser is finished: the organization's
// Connectors page with the connector's sheet open. Nothing is changed.
func handOffToConsole(p *Printer, client connectorWriter, meta categories.CatalogConnector) error {
	var list *api.ConnectionList
	var err error
	runSpinner("Fetching the Connectors page...", func() { list, err = client.ListConnectionsPage() })
	if routeMissing(err) {
		return refusal(clierr.CodeConflict, "open the console's Connectors page and choose "+meta.Name,
			"%s is connected in the console", meta.Name)
	}
	if err != nil {
		return err
	}
	url := strings.TrimRight(list.ConnectorsURL, "/") + "?connect=" + meta.Slug
	result := MutationResult{
		ID: meta.Slug, Kind: kindConnection, Action: ResultUnchanged,
		Object: connectionHandoff{Provider: meta.Slug, URL: url},
	}
	return p.Result(result, func(w io.Writer) {
		ui.MutedTo(w, meta.Name+" is connected in the console, where you sign in to it. Open:")
		fmt.Fprintln(w, url)
	})
}

// pickCatalogConnector shows the picker over the connectors this command connects or hands off.
func pickCatalogConnector() (string, error) {
	var options []huh.Option[string]
	for _, c := range categories.Connectors() {
		if c.Category == "git" || (c.AuthMethod == "api_key" && c.Category != "cloud" && len(c.Fields()) > 0) {
			options = append(options, huh.NewOption(fmt.Sprintf("%s (%s)", c.Name, c.Slug), c.Slug))
		}
	}
	chosen := ""
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().Title("Which connector?").Options(options...).Value(&chosen),
	)); err != nil {
		return "", formError(err)
	}
	// The select starts on its first option, so an answered form always names a connector.
	return chosen, nil
}

// splitAssignment splits `key=value` at its first `=`. flag names the flag, for the refusal.
func splitAssignment(raw, flag string) (string, string, error) {
	key, value, ok := strings.Cut(raw, "=")
	key = strings.TrimSpace(key)
	if !ok || key == "" {
		return "", "", refusal(clierr.CodeInvalidFlag, "", "--%s %q is not key=value", flag, redactAssignment(raw))
	}
	return key, value, nil
}

// redactAssignment shows what a malformed assignment was without its value: only the part before
// `=`, so a refusal can never print a secret someone typed into the wrong flag.
func redactAssignment(raw string) string {
	key, _, ok := strings.Cut(raw, "=")
	if ok {
		return key + "=…"
	}
	if len(raw) > 0 {
		return "…"
	}
	return raw
}

// collectCredentialFields gathers every field of the connector's credential from the flags, the
// environment, stdin and — for what is still missing, when someone can be asked — a form.
//
// Order: --field and --from-env first (a field given twice is refused), then stdin for the secret
// fields, then the form. A field the catalogue does not list is refused by name, so a typo is not
// silently dropped; a secret field given with --field is refused, naming the two ways that keep it
// out of the shell's history.
func collectCredentialFields(meta categories.CatalogConnector, opts connectOptions) (map[string]string, error) {
	byKey := map[string]categories.CredentialField{}
	for _, f := range meta.Fields() {
		byKey[f.Key] = f
	}
	known := func(key, flag string) (categories.CredentialField, error) {
		f, ok := byKey[key]
		if !ok {
			keys := make([]string, 0, len(byKey))
			for k := range byKey {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			return f, refusal(clierr.CodeInvalidFlag, "", "--%s names %q, which %s does not have (its fields: %s)",
				flag, key, meta.Name, strings.Join(keys, ", "))
		}
		return f, nil
	}

	values := map[string]string{}
	set := func(key, value string) error {
		if _, dup := values[key]; dup {
			return refusal(clierr.CodeInvalidUsage, "", "%s is given twice; pass it once", key)
		}
		values[key] = value
		return nil
	}

	for _, raw := range opts.Fields {
		key, value, err := splitAssignment(raw, "field")
		if err != nil {
			return nil, err
		}
		f, err := known(key, "field")
		if err != nil {
			return nil, err
		}
		if f.Secret {
			return nil, refusal(clierr.CodeInvalidFlag,
				"pass it with --from-env "+key+"=VAR or --secret-stdin, or leave it out to be asked",
				"%s is secret and is never taken from a flag value, which would stay in your shell's history", key)
		}
		if err := set(key, value); err != nil {
			return nil, err
		}
	}
	for _, raw := range opts.FromEnv {
		key, name, err := splitAssignment(raw, "from-env")
		if err != nil {
			return nil, err
		}
		if _, err := known(key, "from-env"); err != nil {
			return nil, err
		}
		value, ok := os.LookupEnv(strings.TrimSpace(name))
		if !ok || value == "" {
			return nil, refusal(clierr.CodeInputRequired, "", "--from-env %s=%s: the environment variable %s is not set", key, name, name)
		}
		if err := set(key, value); err != nil {
			return nil, err
		}
	}

	if opts.SecretStdin {
		if err := readSecretsFromStdin(meta, values, opts.Stdin); err != nil {
			return nil, err
		}
	}

	var missing []categories.CredentialField
	for _, f := range meta.Fields() {
		if _, ok := values[f.Key]; !ok && f.Required {
			missing = append(missing, f)
		}
	}
	if len(missing) == 0 {
		return values, nil
	}
	if err := requireInteractiveForm(); err != nil {
		return nil, inputRequiredError(err, "%s needs %s: %s", meta.Name, joinWithAnd(fieldKeys(missing)), credentialFlagHint(missing))
	}
	if err := askCredentialFields(meta, missing, values); err != nil {
		return nil, err
	}
	return values, nil
}

// readSecretsFromStdin fills the secret fields from stdin. With one secret field still missing,
// stdin is its value; with more, each line is `key=value`.
func readSecretsFromStdin(meta categories.CatalogConnector, values map[string]string, stdin io.Reader) error {
	var open []string
	for _, f := range meta.Fields() {
		if _, ok := values[f.Key]; !ok && f.Secret {
			open = append(open, f.Key)
		}
	}
	if len(open) == 0 {
		return refusal(clierr.CodeInvalidUsage, "", "--secret-stdin was given, and every secret field already has a value")
	}
	if len(open) == 1 {
		secret, err := readSecretLine(stdin, "secret-stdin")
		if err != nil {
			return err
		}
		values[open[0]] = secret
		return nil
	}
	raw, err := io.ReadAll(stdin)
	if err != nil {
		return invalidInputError("read --secret-stdin: %v", err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		key, value, err := splitAssignment(line, "secret-stdin")
		if err != nil {
			return err
		}
		if !containsString(open, key) {
			return refusal(clierr.CodeInvalidFlag, "", "--secret-stdin names %q, which is not a secret field of %s still to fill (%s)",
				key, meta.Name, strings.Join(open, ", "))
		}
		values[key] = strings.TrimSpace(value)
	}
	return nil
}

// containsString reports whether list holds s.
func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// fieldKeys are the fields' keys, in order.
func fieldKeys(fields []categories.CredentialField) []string {
	keys := make([]string, len(fields))
	for i, f := range fields {
		keys[i] = f.Key
	}
	return keys
}

// credentialFlagHint names the flags that supply the missing fields without a prompt.
func credentialFlagHint(missing []categories.CredentialField) string {
	var parts []string
	for _, f := range missing {
		if f.Secret {
			parts = append(parts, "--from-env "+f.Key+"=VAR (or --secret-stdin)")
		} else {
			parts = append(parts, "--field "+f.Key+"=…")
		}
	}
	return "pass " + strings.Join(parts, ", ")
}

// askCredentialFields asks for the missing fields in one form. A secret field does not echo.
func askCredentialFields(meta categories.CatalogConnector, missing []categories.CredentialField, values map[string]string) error {
	answers := make([]string, len(missing))
	inputs := make([]huh.Field, len(missing))
	for i, f := range missing {
		// Every catalogue field has a label (TestConnectorCatalog_ReadsEveryConnectorAndItsFields).
		title := f.Label
		in := huh.NewInput().Title(title).Description(f.Help).Value(&answers[i]).
			Validate(func(s string) error {
				if strings.TrimSpace(s) == "" {
					return fmt.Errorf("%s is required", title)
				}
				return nil
			})
		if f.Secret {
			in = in.EchoMode(huh.EchoModePassword)
		}
		inputs[i] = in
	}
	if err := runHuhForm(huh.NewGroup(inputs...).Title("Connect " + meta.Name)); err != nil {
		return formError(err)
	}
	for i, f := range missing {
		values[f.Key] = strings.TrimSpace(answers[i])
	}
	return nil
}

func init() {
	connectorConnectCmd.Flags().StringArrayVar(&connectorConnectFields, "field", nil,
		"A field that is not secret, as key=value (repeatable)")
	connectorConnectCmd.Flags().StringArrayVar(&connectorConnectFromEnv, "from-env", nil,
		"Read a field from an environment variable, as key=VAR (repeatable)")
	connectorConnectCmd.Flags().BoolVar(&connectorConnectSecretStdin, "secret-stdin", false,
		"Read the secret field from stdin (with several secret fields, one key=value per line)")
	connectorCmd.AddCommand(connectorConnectCmd)
}
