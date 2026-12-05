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

// `alethia audit-stream create|update|revalidate|pause|resume|delete` — the writes (#8660).
//
// THE SECRET. A webhook's signing key, a Splunk HEC token and a Datadog API key are write-only. The
// CLI takes one in two ways only: piped on stdin with --secret-stdin, or typed into a hidden field on
// a terminal. There is no flag that takes it as a value, because a flag value lands in the shell
// history and the process list. Once read it goes into the request body and nowhere else: a dry run
// says only that a secret was given, a result carries the destination as the control plane answers
// it (which says only `credential_stored`), and no error quotes it.

// asSecretMin is the shortest secret the console accepts (lib/validations/audit-stream.ts).
const asSecretMin = 16

// The default webhook format and Datadog site, as the console's form defaults them.
const (
	asDefaultFormat = "json_array"
	asDefaultSite   = "datadoghq.com"
)

// The webhook formats and the Datadog sites, as the route spells them.
var (
	asFormats = []string{"json_array", "ndjson"}
	asSites   = []string{"datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com"}
)

// asSettings are the flag values of a destination's settings, as given; an empty value was not given.
type asSettings struct {
	URL, Format, Index, Sourcetype, Source string
	Site, Service                          string
	Tags                                   []string
	Bucket, Region, Prefix, RoleARN        string
}

// asKindFlags are the setting flags each kind takes.
var asKindFlags = map[string][]string{
	asKindWebhook: {"url", "format"},
	asKindSplunk:  {"url", "index", "sourcetype", "source"},
	asKindDatadog: {"site", "service", "tag"},
	asKindS3:      {"bucket", "region", "prefix", "role-arn"},
}

// given is every setting flag that carries a value, by flag name.
func (s asSettings) given() map[string]bool {
	out := map[string]bool{}
	for flag, v := range map[string]string{
		"url": s.URL, "format": s.Format, "index": s.Index, "sourcetype": s.Sourcetype, "source": s.Source,
		"site": s.Site, "service": s.Service, "tag": strings.Join(s.Tags, ","),
		"bucket": s.Bucket, "region": s.Region, "prefix": s.Prefix, "role-arn": s.RoleARN,
	} {
		if strings.TrimSpace(v) != "" {
			out[flag] = true
		}
	}
	return out
}

// fit refuses a setting the kind does not have: `--bucket` on a webhook is a mistake, not a no-op.
func (s asSettings) fit(kind string) error {
	allowed := map[string]bool{}
	for _, f := range asKindFlags[kind] {
		allowed[f] = true
	}
	for _, f := range []string{"url", "format", "index", "sourcetype", "source", "site", "service", "tag", "bucket", "region", "prefix", "role-arn"} {
		if s.given()[f] && !allowed[f] {
			return refusal(clierr.CodeInvalidFlag, "",
				"--%s does not apply to a %s destination, which takes: --%s", f, kind, strings.Join(asKindFlags[kind], ", --"))
		}
	}
	return nil
}

// over returns base with every given setting written over it.
func (s asSettings) over(base api.AuditStreamConfig) api.AuditStreamConfig {
	set := func(dst *string, v string) {
		if v = strings.TrimSpace(v); v != "" {
			*dst = v
		}
	}
	set(&base.URL, s.URL)
	set(&base.Format, s.Format)
	set(&base.Index, s.Index)
	set(&base.Sourcetype, s.Sourcetype)
	set(&base.Source, s.Source)
	set(&base.Site, s.Site)
	set(&base.Service, s.Service)
	set(&base.Bucket, s.Bucket)
	set(&base.Region, s.Region)
	set(&base.Prefix, s.Prefix)
	set(&base.RoleARN, s.RoleARN)
	if tags := asSplitTags(s.Tags); len(tags) > 0 {
		base.Tags = tags
	}
	return base
}

// asSplitTags reads repeated or comma-separated tags, each once, in the order given.
func asSplitTags(raw []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, r := range raw {
		for _, t := range strings.Split(r, ",") {
			if t = strings.TrimSpace(t); t != "" && !seen[t] {
				seen[t] = true
				out = append(out, t)
			}
		}
	}
	return out
}

// asWithDefaults fills the defaults the console's form fills, and checks the closed sets.
func asWithDefaults(c api.AuditStreamConfig) (api.AuditStreamConfig, error) {
	var err error
	switch c.Kind {
	case asKindWebhook:
		if c.Format == "" {
			c.Format = asDefaultFormat
		}
		c.Format, err = canonicalOneOf("format", c.Format, asFormats)
	case asKindDatadog:
		if c.Site == "" {
			c.Site = asDefaultSite
		}
		c.Site, err = canonicalOneOf("site", c.Site, asSites)
	}
	return c, err
}

// asRequiredKeys are the settings a kind cannot do without, as field keys.
func asRequiredKeys(kind string) []string {
	switch kind {
	case asKindWebhook, asKindSplunk:
		return []string{asKeyURL}
	case asKindS3:
		return []string{asKeyBucket, asKeyRegion, asKeyRoleARN}
	}
	return nil
}

// asSettingTarget is the config field a field key writes.
func asSettingTarget(c *api.AuditStreamConfig, key string) *string {
	switch key {
	case asKeyURL:
		return &c.URL
	case asKeyBucket:
		return &c.Bucket
	case asKeyRegion:
		return &c.Region
	default:
		return &c.RoleARN
	}
}

// asCompleteRequired asks, on a terminal, for each setting the kind needs that was not given, or
// refuses by naming the flags that give them.
func asCompleteRequired(c api.AuditStreamConfig) (api.AuditStreamConfig, error) {
	var missing []orgField
	for _, key := range asRequiredKeys(c.Kind) {
		if *asSettingTarget(&c, key) == "" {
			missing = append(missing, mustOrgField(asCmdCreate, key))
		}
	}
	if len(missing) == 0 {
		return c, nil
	}
	if !canPromptForm() {
		return c, refuseNoForm(missing...)
	}
	fields := make([]huh.Field, len(missing))
	for i, f := range missing {
		fields[i] = huh.NewInput().Title(f.Title).Description(f.Description).
			Value(asSettingTarget(&c, f.Key)).Validate(requireNonEmpty(strings.ToLower(f.Title)))
	}
	if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
		return c, err
	}
	return c, nil
}

// asReadSecret reads a secret piped on stdin for --secret-stdin: everything up to the end of input,
// trimmed. An empty stdin is refused, naming the command line that pipes one in.
func asReadSecret(stdin io.Reader, command string) (string, error) {
	raw, err := io.ReadAll(stdin)
	if err != nil {
		return "", invalidInputError("read --secret-stdin from stdin: %v", err)
	}
	secret := strings.TrimSpace(string(raw))
	if secret == "" {
		return "", refusal(clierr.CodeInputRequired, `printf %s "$SECRET" | `+command+" --secret-stdin",
			"--secret-stdin was given and stdin was empty")
	}
	return secret, nil
}

// asCheckSecret refuses a secret shorter than the console accepts, without quoting it.
func asCheckSecret(secret string) error {
	if len(secret) < asSecretMin {
		return refusal(clierr.CodeInvalidFlag, "", "the secret is %d characters; use at least %d", len(secret), asSecretMin)
	}
	return nil
}

// asValidateSecret is the hidden field's check. blankOK lets an edit keep the stored secret.
func asValidateSecret(blankOK bool) func(string) error {
	return func(v string) error {
		v = strings.TrimSpace(v)
		if v == "" && blankOK {
			return nil
		}
		if len(v) < asSecretMin {
			return fmt.Errorf("use at least %d characters", asSecretMin)
		}
		return nil
	}
}

// asPlanned is what a dry run says it would send: everything but the secret, which it only says was
// given.
type asPlanned struct {
	Name        string                 `json:"name,omitempty"`
	Config      *api.AuditStreamConfig `json:"config,omitempty"`
	SecretGiven bool                   `json:"secret_given"`
}

// asPlannedOf is req without its secret.
func asPlannedOf(req api.AuditStreamDestinationRequest) plannedRequest {
	return plannedRequest{Request: asPlanned{Name: req.Name, Config: req.Config, SecretGiven: req.Secret != ""}}
}

// ── create ──────────────────────────────────────────────────────────────────────────────────────

// asCreateDraft is a create being answered: the flag values, and whether a secret is piped in.
type asCreateDraft struct {
	Name, Kind  string
	Settings    asSettings
	SecretStdin bool
}

var asCreateFlags asCreateDraft

var auditStreamCreateCmd = &cobra.Command{
	Use:   "create",
	Short: "Create an audit-stream destination",
	Long: `Create a destination the organization's activity log is streamed to, from now on (there is no
backfill). An organization has at most three.

--kind is webhook, splunk_hec, datadog or s3, and each kind takes its own settings: a webhook --url
and --format; Splunk HEC --url, --index, --sourcetype and --source; Datadog --site, --service and
--tag; S3 --bucket, --region, --prefix and --role-arn. A webhook, Splunk HEC or Datadog destination
needs its secret: pipe it in with --secret-stdin, or type it into the hidden field on a terminal. It
is never taken as a flag value, and never shown again. S3 takes no secret: Alethia assumes the role.

On a terminal, what you leave out is asked for. --dry-run checks the input and sends nothing. Needs
an Enterprise plan.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := auditStreamClientFor()
		if err != nil {
			fail(err)
		}
		if err := runAuditStreamCreate(client, resultPrinter(cmd), asCreateFlags, os.Stdin, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(auditStreamError(err))
		}
	},
}

// asCompleteIdentity asks, on a terminal, for the name and the kind the flags did not give, or
// refuses by naming the flags.
func asCompleteIdentity(d asCreateDraft) (asCreateDraft, error) {
	var missing []orgField
	if strings.TrimSpace(d.Name) == "" {
		missing = append(missing, mustOrgField(asCmdCreate, asKeyName))
	}
	if strings.TrimSpace(d.Kind) == "" {
		missing = append(missing, mustOrgField(asCmdCreate, asKeyKind))
	}
	if len(missing) == 0 {
		return d, nil
	}
	if !canPromptForm() {
		return d, refuseNoForm(missing...)
	}
	var fields []huh.Field
	for _, f := range missing {
		if f.Key == asKeyName {
			fields = append(fields, huh.NewInput().Title(f.Title).Description(f.Description).Value(&d.Name).
				Validate(requireNonEmpty("name")))
			continue
		}
		d.Kind = asKindWebhook
		fields = append(fields, huh.NewSelect[string]().Title(f.Title).Description(f.Description).
			Options(huh.NewOptions(asKinds...)...).Value(&d.Kind))
	}
	return d, runHuhForm(huh.NewGroup(fields...))
}

// asCompleteSecret returns the secret a kind needs: the one piped in, or one typed into a hidden
// field on a terminal. S3 takes none, and one given for it is refused.
func asCompleteSecret(kind, secret, command string) (string, error) {
	if kind == asKindS3 {
		if secret != "" {
			return "", refusal(clierr.CodeInvalidFlag, "", "an S3 destination takes no secret: Alethia assumes its IAM role")
		}
		return "", nil
	}
	if secret == "" {
		if !canPromptForm() {
			return "", refusal(clierr.CodeInputRequired, `printf %s "$SECRET" | `+command+" --secret-stdin",
				"a %s destination needs its secret, and interactive prompts are unavailable: pipe it in with --secret-stdin", kind)
		}
		f := mustOrgField(asCmdCreate, asKeySecret)
		if err := runHuhForm(huh.NewGroup(huh.NewInput().Title(f.Title).Description(f.Description).
			EchoMode(huh.EchoModePassword).Value(&secret).Validate(asValidateSecret(false)))); err != nil {
			return "", err
		}
		secret = strings.TrimSpace(secret)
	}
	return secret, asCheckSecret(secret)
}

// runAuditStreamCreate completes the destination, then creates it (or reports that it would).
func runAuditStreamCreate(c auditStreamClient, p *Printer, d asCreateDraft, stdin io.Reader, dryRun bool) error {
	secret := ""
	var err error
	if d.SecretStdin {
		if secret, err = asReadSecret(stdin, asCmdCreate); err != nil {
			return err
		}
	}
	if d, err = asCompleteIdentity(d); err != nil {
		return err
	}
	kind, err := canonicalOneOf("kind", strings.TrimSpace(d.Kind), asKinds)
	if err != nil {
		return err
	}
	if err := d.Settings.fit(kind); err != nil {
		return err
	}
	config, err := asWithDefaults(d.Settings.over(api.AuditStreamConfig{Kind: kind}))
	if err != nil {
		return err
	}
	if config, err = asCompleteRequired(config); err != nil {
		return err
	}
	if secret, err = asCompleteSecret(kind, secret, asCmdCreate); err != nil {
		return err
	}
	req := api.AuditStreamDestinationRequest{Name: strings.TrimSpace(d.Name), Config: &config, Secret: secret}
	if dryRun {
		return printDryRun(p, MutationResult{Kind: asKindDestination, Action: ResultCreated, Object: asPlannedOf(req)},
			fmt.Sprintf("Would create the %s destination %q, sending to %s", kind, req.Name, asTarget(config)))
	}
	var created *api.AuditStreamDestination
	runSpinner("Creating destination...", func() { created, err = c.CreateAuditStreamDestination(req) })
	if err != nil {
		return err
	}
	if created == nil {
		return errNoRecord("audit-stream destination")
	}
	return printChange(p, MutationResult{ID: created.ID, Kind: asKindDestination, Action: ResultCreated, Object: created},
		fmt.Sprintf("Created audit-stream destination %s (%s); it streams every event written from now on", created.Name, created.Kind))
}

// ── update ──────────────────────────────────────────────────────────────────────────────────────

// asUpdateDraft is an edit being answered: the flag values, and whether a secret is piped in.
type asUpdateDraft struct {
	Name        string
	Settings    asSettings
	SecretStdin bool
}

var asUpdateFlags asUpdateDraft

var auditStreamUpdateCmd = &cobra.Command{
	Use:   "update [destination]",
	Short: "Edit a destination, or replace its secret",
	Long: `Edit a destination: its name (--name), its settings (the flags of its kind, as for
` + "`alethia audit-stream create`" + `) or its secret (--secret-stdin, read from stdin). What you leave out is
kept, the stored secret too. The kind cannot change; create a new destination instead.

An edit re-validates the destination: a failing or invalid one becomes active and is tried at once,
from where it stopped. Name it by its name or id, or pick it on a terminal; with no change given on
a terminal, a form opens with the current settings and a hidden field for a new secret (blank keeps
the stored one). --dry-run checks the input and sends nothing. Needs an Enterprise plan.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := auditStreamClientFor()
		if err != nil {
			fail(err)
		}
		if err := runAuditStreamUpdate(client, resultPrinter(cmd), firstArg(args), asUpdateFlags, os.Stdin, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(auditStreamError(err))
		}
	},
}

// asAskUpdate opens the edit form over current: the name and the kind's settings, filled in, and a
// hidden field for a new secret where the kind has one. It returns what was changed.
func asAskUpdate(current api.AuditStreamDestination) (asUpdateDraft, string, error) {
	cfg := current.Config
	name := current.Name
	tags := strings.Join(cfg.Tags, ",")
	secret := ""
	input := func(key string, v *string) huh.Field {
		f := mustOrgField(asCmdUpdate, key)
		return huh.NewInput().Title(f.Title).Description(f.Description).Value(v)
	}
	choose := func(key string, v *string, options []string) huh.Field {
		f := mustOrgField(asCmdUpdate, key)
		return huh.NewSelect[string]().Title(f.Title).Description(f.Description).Options(huh.NewOptions(options...)...).Value(v)
	}
	fields := []huh.Field{input(asKeyName, &name)}
	switch current.Kind {
	case asKindWebhook:
		fields = append(fields, input(asKeyURL, &cfg.URL), choose(asKeyFormat, &cfg.Format, asFormats))
	case asKindSplunk:
		fields = append(fields, input(asKeyURL, &cfg.URL), input(asKeyIndex, &cfg.Index),
			input(asKeySourcetype, &cfg.Sourcetype), input(asKeySource, &cfg.Source))
	case asKindDatadog:
		fields = append(fields, choose(asKeySite, &cfg.Site, asSites), input(asKeyService, &cfg.Service), input(asKeyTags, &tags))
	default:
		fields = append(fields, input(asKeyBucket, &cfg.Bucket), input(asKeyRegion, &cfg.Region),
			input(asKeyPrefix, &cfg.Prefix), input(asKeyRoleARN, &cfg.RoleARN))
	}
	if current.Kind != asKindS3 {
		f := mustOrgField(asCmdUpdate, asKeySecret)
		fields = append(fields, huh.NewInput().Title("New secret").Description(f.Description).
			EchoMode(huh.EchoModePassword).Value(&secret).Validate(asValidateSecret(true)))
	}
	if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
		return asUpdateDraft{}, "", err
	}
	return asFormChanges(current, name, cfg, tags), strings.TrimSpace(secret), nil
}

// asFormChanges is what the edit form changed: each answer that differs from current, and nothing
// else, so an untouched form sends no edit.
func asFormChanges(current api.AuditStreamDestination, name string, cfg api.AuditStreamConfig, tags string) asUpdateDraft {
	changed := func(now, was string) string {
		if strings.TrimSpace(now) == was {
			return ""
		}
		return now
	}
	was := current.Config
	d := asUpdateDraft{Name: changed(name, current.Name), Settings: asSettings{
		URL: changed(cfg.URL, was.URL), Format: changed(cfg.Format, was.Format),
		Index: changed(cfg.Index, was.Index), Sourcetype: changed(cfg.Sourcetype, was.Sourcetype),
		Source: changed(cfg.Source, was.Source), Site: changed(cfg.Site, was.Site),
		Service: changed(cfg.Service, was.Service), Bucket: changed(cfg.Bucket, was.Bucket),
		Region: changed(cfg.Region, was.Region), Prefix: changed(cfg.Prefix, was.Prefix),
		RoleARN: changed(cfg.RoleARN, was.RoleARN),
	}}
	if t := changed(tags, strings.Join(was.Tags, ",")); t != "" {
		d.Settings.Tags = []string{t}
	}
	return d
}

// asUpdateRequest builds the edit's request over current: the name if given, the whole config with
// the given settings written over it, and the secret if given.
func asUpdateRequest(current api.AuditStreamDestination, d asUpdateDraft, secret string) (api.AuditStreamDestinationRequest, error) {
	var req api.AuditStreamDestinationRequest
	if err := d.Settings.fit(current.Kind); err != nil {
		return req, err
	}
	req.Name = strings.TrimSpace(d.Name)
	if len(d.Settings.given()) > 0 {
		config, err := asWithDefaults(d.Settings.over(current.Config))
		if err != nil {
			return req, err
		}
		req.Config = &config
	}
	if secret != "" {
		if current.Kind == asKindS3 {
			return req, refusal(clierr.CodeInvalidFlag, "", "an S3 destination takes no secret: Alethia assumes its IAM role")
		}
		if err := asCheckSecret(secret); err != nil {
			return req, err
		}
		req.Secret = secret
	}
	return req, nil
}

// runAuditStreamUpdate resolves the destination, works out the edit, and sends it (or reports that it
// would).
func runAuditStreamUpdate(c auditStreamClient, p *Printer, arg string, d asUpdateDraft, stdin io.Reader, dryRun bool) error {
	secret := ""
	var err error
	if d.SecretStdin {
		if secret, err = asReadSecret(stdin, asCmdUpdate); err != nil {
			return err
		}
	}
	ref, err := resolveAuditStreamDestination(c, asCmdUpdate, arg)
	if err != nil {
		return err
	}
	current, err := findAuditStreamDestination(c, ref)
	if err != nil {
		return err
	}
	if strings.TrimSpace(d.Name) == "" && len(d.Settings.given()) == 0 && secret == "" {
		if !canPromptForm() {
			return refusal(clierr.CodeInputRequired, "alethia audit-stream revalidate "+shellQuote(current.ID),
				"nothing to change: pass --name, a setting such as --url, or --secret-stdin "+
					"(`alethia audit-stream revalidate` tries the destination again unchanged)")
		}
		if d, secret, err = asAskUpdate(current); err != nil {
			return err
		}
	}
	req, err := asUpdateRequest(current, d, secret)
	if err != nil {
		return err
	}
	result := MutationResult{ID: current.ID, Kind: asKindDestination, Action: ResultUpdated, Object: asPlannedOf(req)}
	if req.Name == "" && req.Config == nil && req.Secret == "" {
		result.Action, result.Object = ResultUnchanged, current
		return printChange(p, result, "Nothing changed for audit-stream destination "+current.Name)
	}
	if dryRun {
		return printDryRun(p, result, "Would edit audit-stream destination "+current.Name)
	}
	announceResolvedChoice(ref.Summary, "Editing")
	var updated *api.AuditStreamDestination
	runSpinner("Editing destination...", func() { updated, err = c.UpdateAuditStreamDestination(current.ID, req) })
	if err != nil {
		return notFoundHint(err, asListCommand)
	}
	if updated == nil {
		return errNoRecord("audit-stream destination")
	}
	result.Object = updated
	return printChange(p, result, "Updated audit-stream destination "+updated.Name+"; it is tried again at once")
}

// ── revalidate, pause, resume, delete ───────────────────────────────────────────────────────────

// asOp is one of the writes that name a destination and take nothing else.
type asOp struct {
	// Command is the command's path, for its field and its refusals.
	Command string
	// Progress, Would and Done are the verb as it runs, in a dry run, and once done.
	Progress, Would, Done string
	// Action is the result's action.
	Action ResultAction
	// ConfirmTitle and ConfirmBody ask before the write; empty when it needs no confirmation.
	ConfirmTitle, ConfirmBody string
	// Call makes the write and returns the destination it left, or nil.
	Call func(c auditStreamClient, id string) (*api.AuditStreamDestination, error)
}

// The writes, by command.
var (
	asRevalidateOp = asOp{
		Command: asCmdRevalidate, Progress: "Re-validating", Would: "Would re-validate", Done: "Re-validated",
		Action: ResultUpdated,
		Call: func(c auditStreamClient, id string) (*api.AuditStreamDestination, error) {
			return c.RevalidateAuditStreamDestination(id)
		},
	}
	asPauseOp = asOp{
		Command: asCmdPause, Progress: "Pausing", Would: "Would pause", Done: "Paused", Action: ResultUpdated,
		ConfirmTitle: "Pause this destination?",
		ConfirmBody:  "Nothing is sent to it until it is resumed. Events written meanwhile are sent then, while the activity log keeps them.",
		Call: func(c auditStreamClient, id string) (*api.AuditStreamDestination, error) {
			return c.SetAuditStreamDestinationEnabled(id, false)
		},
	}
	asResumeOp = asOp{
		Command: asCmdResume, Progress: "Resuming", Would: "Would resume", Done: "Resumed", Action: ResultUpdated,
		Call: func(c auditStreamClient, id string) (*api.AuditStreamDestination, error) {
			return c.SetAuditStreamDestinationEnabled(id, true)
		},
	}
	asDeleteOp = asOp{
		Command: asCmdDelete, Progress: "Deleting", Would: "Would delete", Done: "Deleted", Action: ResultDeleted,
		ConfirmTitle: "Delete this destination?",
		ConfirmBody:  "Nothing more is sent to it, and its stored secret is removed. This cannot be undone.",
		Call: func(c auditStreamClient, id string) (*api.AuditStreamDestination, error) {
			return nil, c.DeleteAuditStreamDestination(id)
		},
	}
)

// runAuditStreamOp resolves the destination, asks when the write needs it, and makes the write (or
// reports that it would).
func runAuditStreamOp(c auditStreamClient, p *Printer, arg string, op asOp, yes, dryRun bool) error {
	ref, err := resolveAuditStreamDestination(c, op.Command, arg)
	if err != nil {
		return err
	}
	label := ref.ID
	if ref.Name != "" {
		label = ref.Name
	}
	result := MutationResult{ID: ref.ID, Kind: asKindDestination, Action: op.Action}
	if op.Action == ResultDeleted {
		result = removalResult(asKindDestination, ref)
	}
	if dryRun {
		return printDryRun(p, result, op.Would+" audit-stream destination "+label)
	}
	announceResolvedChoice(ref.Summary, op.Progress)
	if op.ConfirmTitle != "" {
		ok, err := confirmChange(yes, op.Command+" "+shellQuote(ref.ID), op.ConfirmTitle, op.ConfirmBody)
		if err != nil || !ok {
			return err
		}
	}
	var left *api.AuditStreamDestination
	runSpinner(op.Progress+" destination...", func() { left, err = op.Call(c, ref.ID) })
	if err != nil {
		return notFoundHint(err, asListCommand)
	}
	if left != nil {
		result.Object, label = left, left.Name
	}
	return printChange(p, result, op.Done+" audit-stream destination "+label)
}

// runAuditStreamOpCmd is the body of a command that makes op. yes is its --yes flag, false when it
// asks nothing.
func runAuditStreamOpCmd(cmd *cobra.Command, args []string, op asOp, yes bool) {
	client, err := auditStreamClientFor()
	if err != nil {
		fail(err)
	}
	if err := runAuditStreamOp(client, resultPrinter(cmd), firstArg(args), op, yes, cmdmeta.DryRunRequested(cmd)); err != nil {
		fail(auditStreamError(err))
	}
}

var (
	asPauseYes  bool
	asDeleteYes bool
)

var auditStreamRevalidateCmd = &cobra.Command{
	Use:   "revalidate [destination]",
	Short: "Check a destination again and try it at once",
	Long: `Check a destination's settings again, unchanged, and try it at once — what to do once the
receiving end is fixed. A failing or invalid destination becomes active and continues from where it
stopped. Name it by its name or id, or pick it on a terminal. --dry-run names the destination and
sends nothing. Needs an Enterprise plan.`,
	Args: cobra.MaximumNArgs(1),
	Run:  func(cmd *cobra.Command, args []string) { runAuditStreamOpCmd(cmd, args, asRevalidateOp, false) },
}

var auditStreamPauseCmd = &cobra.Command{
	Use:   "pause [destination]",
	Short: "Pause a destination",
	Long: `Stop sending to a destination. Events written while it is paused are sent when it is resumed,
for as long as the activity log keeps them (365 days). Name it by its name or id, or pick it on a
terminal. You confirm; in a script, pass --yes. --dry-run names the destination and changes
nothing. Works after the plan lapses.`,
	Args: cobra.MaximumNArgs(1),
	Run:  func(cmd *cobra.Command, args []string) { runAuditStreamOpCmd(cmd, args, asPauseOp, asPauseYes) },
}

var auditStreamResumeCmd = &cobra.Command{
	Use:   "resume [destination]",
	Short: "Resume a paused destination",
	Long: `Start sending to a paused destination again, from where it stopped. Name it by its name or id, or
pick it on a terminal. --dry-run names the destination and changes nothing. Needs an Enterprise
plan.`,
	Args: cobra.MaximumNArgs(1),
	Run:  func(cmd *cobra.Command, args []string) { runAuditStreamOpCmd(cmd, args, asResumeOp, false) },
}

var auditStreamDeleteCmd = &cobra.Command{
	Use:   "delete [destination]",
	Short: "Delete a destination",
	Long: `Delete a destination and its stored secret. Nothing more is sent to it. This cannot be undone.
Name it by its name or id, or pick it on a terminal. You confirm; in a script, pass --yes.
--dry-run names the destination and deletes nothing. Works after the plan lapses.`,
	Args: cobra.MaximumNArgs(1),
	Run:  func(cmd *cobra.Command, args []string) { runAuditStreamOpCmd(cmd, args, asDeleteOp, asDeleteYes) },
}

// addAsSettingFlags registers a destination's setting flags and --secret-stdin on cmd.
func addAsSettingFlags(cmd *cobra.Command, s *asSettings, secretStdin *bool) {
	f := cmd.Flags()
	f.StringVar(&s.URL, "url", "", "Webhook and Splunk HEC: the https:// URL events are sent to")
	f.StringVar(&s.Format, "format", "", "Webhook: json_array or ndjson (json_array when left out)")
	f.StringVar(&s.Index, "index", "", "Splunk HEC: the index events are written to")
	f.StringVar(&s.Sourcetype, "sourcetype", "", "Splunk HEC: the sourcetype of each event")
	f.StringVar(&s.Source, "source", "", "Splunk HEC: the source of each event")
	f.StringVar(&s.Site, "site", "", "Datadog: the site, such as datadoghq.eu (datadoghq.com when left out)")
	f.StringVar(&s.Service, "service", "", "Datadog: the service of each log entry")
	f.StringSliceVar(&s.Tags, "tag", nil, "Datadog: a tag, key:value (repeatable)")
	f.StringVar(&s.Bucket, "bucket", "", "S3: the bucket events are written to")
	f.StringVar(&s.Region, "region", "", "S3: the bucket's AWS region, such as eu-central-1")
	f.StringVar(&s.Prefix, "prefix", "", "S3: a key prefix that ends in /")
	f.StringVar(&s.RoleARN, "role-arn", "", "S3: the IAM role Alethia assumes to write to the bucket")
	f.BoolVar(secretStdin, "secret-stdin", false, "Read the destination's secret from stdin (webhook, Splunk HEC, Datadog)")
}

func init() {
	auditStreamCreateCmd.Flags().StringVar(&asCreateFlags.Name, "name", "", "The destination's name")
	auditStreamCreateCmd.Flags().StringVar(&asCreateFlags.Kind, "kind", "", "webhook, splunk_hec, datadog or s3")
	addAsSettingFlags(auditStreamCreateCmd, &asCreateFlags.Settings, &asCreateFlags.SecretStdin)
	auditStreamUpdateCmd.Flags().StringVar(&asUpdateFlags.Name, "name", "", "A new name")
	addAsSettingFlags(auditStreamUpdateCmd, &asUpdateFlags.Settings, &asUpdateFlags.SecretStdin)
	addYesFlag(auditStreamPauseCmd, &asPauseYes)
	addYesFlag(auditStreamDeleteCmd, &asDeleteYes)
	auditStreamCmd.AddCommand(auditStreamCreateCmd, auditStreamUpdateCmd, auditStreamRevalidateCmd,
		auditStreamPauseCmd, auditStreamResumeCmd, auditStreamDeleteCmd)
}
