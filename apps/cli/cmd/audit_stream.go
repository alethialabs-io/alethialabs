// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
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

// `alethia audit-stream` — audit-log streaming from the CLI (#8660): the status and the published
// egress addresses, the destinations and their delivery state, and creating, editing, re-validating,
// pausing, resuming and deleting a destination (audit_stream_write.go).
//
// The routes behind these (apps/console/app/api/cli/audit-stream/**) run the console's own
// audit-stream reads and server actions as the token's caller, so every permission, the Enterprise
// `auditStream` entitlement, the three-destination limit and the address check are the console's,
// and a refusal printed here is the console's sentence.
//
// THE SECRET. A destination's secret is write-only: the CLI sends it, and nothing answers it back.
// It is read from stdin (--secret-stdin) or typed hidden on a terminal, never taken as a flag value,
// and it is never printed — not in a result, a dry run or an error.

// asKindDestination is the `kind` of the subject every audit-stream write changes.
const asKindDestination = "audit_stream_destination"

// asSignInPolicyCode is the code of a request the organization's sign-in policy refused.
const asSignInPolicyCode = "sign_in_policy"

// asListCommand is the command that lists the destinations, which every "which one?" refusal names.
const asListCommand = "alethia audit-stream list"

// The destination kinds, as the route spells them.
const (
	asKindWebhook = "webhook"
	asKindSplunk  = "splunk_hec"
	asKindDatadog = "datadog"
	asKindS3      = "s3"
)

// asKinds are the destination kinds, in the order a picker offers them.
var asKinds = []string{asKindWebhook, asKindSplunk, asKindDatadog, asKindS3}

var auditStreamCmd = &cobra.Command{
	Use:   "audit-stream",
	Short: "Stream the activity log to your SIEM or a bucket",
	Long: `Stream every activity-log event of the organization, as it is written, to up to three
destinations: a webhook (signed with HMAC), Splunk HEC, Datadog Logs, or Amazon S3 (written with an
IAM role Alethia assumes, so no key is stored).

A destination's secret — the webhook signing key, the HEC token or the Datadog API key — is
write-only. You give it when you create the destination or replace it with ` + "`update --secret-stdin`" + `;
no command, page or API shows it again.

Changes run the same checks as the console's audit-stream settings: you must be an organization
owner or admin, and creating, editing, re-validating and resuming need an Enterprise plan. Pausing
and deleting do not, so an organization whose plan lapsed can still stop a stream.`,
}

// auditStreamError returns err classified for the fatal path, with what to do next. A request the
// organization's sign-in policy refused names the console and `alethia login`.
func auditStreamError(err error) error {
	if err == nil {
		return nil
	}
	e := clierr.From(governanceError(err))
	switch {
	case e.Code == asSignInPolicyCode:
		e.Message = "the organization's sign-in policy refused this request: complete sign-in in the console, " +
			"then run `alethia login` and approve it from that browser session"
		e.Hint = "alethia login"
	case e.HTTPStatus == http.StatusConflict && e.Hint == "":
		e.Hint = "`" + asListCommand + "` shows the organization's destinations"
	}
	return e
}

// auditStreamClientFor returns the control-plane client for the stored credentials.
func auditStreamClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// asWhen is an RFC 3339 instant as a person reads it ("3 Dec 2026 14:05 UTC"), or the text as given
// when it is not one.
func asWhen(instant string) string {
	t, err := time.Parse(time.RFC3339, instant)
	if err != nil {
		return instant
	}
	return t.UTC().Format("2 Jan 2006 15:04 UTC")
}

// asWhenOrNever is asWhen for an instant that may be absent.
func asWhenOrNever(instant *string) string {
	if instant == nil || *instant == "" {
		return "never"
	}
	return asWhen(*instant)
}

// asTarget says where a destination sends events, in one phrase.
func asTarget(c api.AuditStreamConfig) string {
	switch c.Kind {
	case asKindDatadog:
		return "Datadog " + c.Site
	case asKindS3:
		return "s3://" + c.Bucket + "/" + c.Prefix + " (" + c.Region + ")"
	default:
		return c.URL
	}
}

// asStateLabel is a destination's state as a person reads it: paused first, then the delivery state.
func asStateLabel(d api.AuditStreamDestination) string {
	if !d.Enabled {
		return "paused"
	}
	return d.State
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────

var auditStreamStatusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show whether streaming is available, and the egress addresses",
	Long: `Show whether the organization's plan includes audit-log streaming, whether you may change
destinations, how many destinations the organization may have, whether this instance allows
destinations on private addresses, and the addresses deliveries leave from, for a firewall rule.

The egress addresses are published only by the hosted service, once a fixed set exists; until then
they read "not published" (` + "`published: false`" + ` in JSON). A self-managed instance delivers from its own
network and never publishes a set.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := auditStreamClientFor()
		if err != nil {
			fail(err)
		}
		if err := runAuditStreamStatus(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(auditStreamError(err))
		}
	},
}

// runAuditStreamStatus fetches the status and prints it as a card.
func runAuditStreamStatus(c auditStreamClient, out io.Writer, format string) error {
	var status *api.AuditStreamStatus
	var err error
	runSpinner("Fetching audit-stream status...", func() { status, err = c.GetAuditStreamStatus() })
	if err != nil {
		return err
	}
	if status == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "Audit-log streaming", asStatusRows(status, format), status)
}

// asStatusRows are the status's fields as a card's rows.
func asStatusRows(s *api.AuditStreamStatus, outFmt string) [][]string {
	egress := "not published"
	if s.Egress.Published {
		egress = strings.Join(s.Egress.Addresses, ", ")
	}
	return [][]string{
		{"Plan includes it", ui.Cell(outFmt, ui.WireBool(s.Entitled), ui.YesNo(s.Entitled))},
		{"You can change destinations", ui.Cell(outFmt, ui.WireBool(s.CanManage), ui.YesNo(s.CanManage))},
		{"Destinations allowed", strconv.Itoa(s.MaxDestinations)},
		{"Private addresses allowed", ui.Cell(outFmt, ui.WireBool(s.NonPublicAddressesAllowed), ui.YesNo(s.NonPublicAddressesAllowed))},
		{"Egress addresses published", ui.Cell(outFmt, ui.WireBool(s.Egress.Published), ui.YesNo(s.Egress.Published))},
		{"Egress addresses", ui.Cell(outFmt, strings.Join(s.Egress.Addresses, " "), egress)},
	}
}

// ── list ────────────────────────────────────────────────────────────────────────────────────────

var auditStreamListCmd = &cobra.Command{
	Use:   "list",
	Short: "List audit-stream destinations",
	Long: `List the organization's destinations, oldest first: each one's name, kind, where it sends,
its state (active, failing, invalid or paused), its consecutive failures and its last successful
delivery. A destination's secret is never listed. Needs an owner or admin, because a URL can carry
a token.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := auditStreamClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, auditStreamListView, client.ListAuditStreamDestinations); err != nil {
			fail(auditStreamError(err))
		}
	},
}

// auditStreamListView is how `audit-stream list` is drawn.
var auditStreamListView = listView[api.AuditStreamDestination]{
	Spinner: "Fetching audit-stream destinations...",
	Title:   "destinations",
	Empty:   "No audit-stream destinations. Create one with `alethia audit-stream create`.",
	Columns: []string{"Name", "Kind", "Sends to", "State", "Failures", "Last success", "ID"},
	Rows: func(ds []api.AuditStreamDestination, outFmt string) [][]string {
		rows := make([][]string, len(ds))
		for i, d := range ds {
			last := ""
			if d.LastSuccessAt != nil {
				last = *d.LastSuccessAt
			}
			rows[i] = []string{d.Name, d.Kind, asTarget(d.Config),
				ui.Cell(outFmt, d.State, asStateLabel(d)), strconv.Itoa(d.ConsecutiveFailures),
				ui.Cell(outFmt, last, asWhenOrNever(d.LastSuccessAt)), d.ID}
		}
		return rows
	},
}

// ── which destination ───────────────────────────────────────────────────────────────────────────

// asPickSpec is how a command asks which destination.
func asPickSpec(command string) orgPickSpec {
	return orgPickSpec{
		Field:   mustOrgField(command, asKeyDestination),
		Noun:    "audit-stream destination",
		ListCmd: asListCommand,
		Empty:   "this organization has no audit-stream destinations; create one with `alethia audit-stream create`",
	}
}

// asDestinationLabel renders one destination for a picker: its name, kind, target and state.
func asDestinationLabel(d api.AuditStreamDestination) string {
	return strings.Join([]string{d.Name, d.Kind, asTarget(d.Config), asStateLabel(d)}, " "+ui.SymbolBullet+" ")
}

// asDestinationChoices lists the organization's destinations for a picker, each named by its name.
func asDestinationChoices(c auditStreamClient) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		ds, err := c.ListAuditStreamDestinations()
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(ds))
		for i, d := range ds {
			out[i] = orgChoice{ID: d.ID, Label: asDestinationLabel(d), Keys: []string{d.Name}}
		}
		return out, nil
	}
}

// resolveAuditStreamDestination answers "which destination" from the positional — an id, or a name
// looked up — or, with nothing given, the picker.
func resolveAuditStreamDestination(c auditStreamClient, command, arg string) (orgRef, error) {
	spec := asPickSpec(command)
	if strings.TrimSpace(arg) == "" {
		return resolveOrgChoice(spec, "", "", asDestinationChoices(c))
	}
	return resolveByNameOrID(spec, arg, asDestinationChoices(c))
}

// findAuditStreamDestination reads the destination ref names from the organization's list.
func findAuditStreamDestination(c auditStreamClient, ref orgRef) (api.AuditStreamDestination, error) {
	var ds []api.AuditStreamDestination
	var err error
	runSpinner("Fetching audit-stream destination...", func() { ds, err = c.ListAuditStreamDestinations() })
	if err != nil {
		return api.AuditStreamDestination{}, err
	}
	for _, d := range ds {
		if d.ID == ref.ID {
			return d, nil
		}
	}
	return api.AuditStreamDestination{}, refusal(clierr.CodeNotFound, asListCommand,
		"no audit-stream destination %q in this organization", ref.ID)
}

// ── show ────────────────────────────────────────────────────────────────────────────────────────

var auditStreamShowCmd = &cobra.Command{
	Use:   "show [destination]",
	Short: "Show a destination and its delivery state",
	Long: `Show one destination: its settings, whether a secret is stored (never the secret), whether it
is enabled, its state, its consecutive failures, its last error, and when it last tried, last
delivered and tries next. Name it by its name or id, or pick it on a terminal.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := auditStreamClientFor()
		if err != nil {
			fail(err)
		}
		if err := runAuditStreamShow(client, printer.Out, outputFormat(cmd), firstArg(args)); err != nil {
			fail(auditStreamError(err))
		}
	},
}

// runAuditStreamShow resolves the destination and prints it.
func runAuditStreamShow(c auditStreamClient, out io.Writer, format, arg string) error {
	ref, err := resolveAuditStreamDestination(c, asCmdShow, arg)
	if err != nil {
		return err
	}
	d, err := findAuditStreamDestination(c, ref)
	if err != nil {
		return err
	}
	return ui.RenderCard(out, format, "Audit-stream destination", asDetailRows(d, format), d)
}

// asDetailRows are a destination's fields as a card's rows: its identity, its settings, its state.
func asDetailRows(d api.AuditStreamDestination, outFmt string) [][]string {
	lastError := ""
	if d.LastError != nil {
		lastError = *d.LastError
	}
	rows := [][]string{{"ID", d.ID}, {"Name", d.Name}, {"Kind", d.Kind}}
	rows = append(rows, asConfigRows(d.Config)...)
	return append(rows,
		[]string{"Secret stored", ui.Cell(outFmt, ui.WireBool(d.CredentialStored), ui.YesNo(d.CredentialStored))},
		[]string{"Enabled", ui.Cell(outFmt, ui.WireBool(d.Enabled), ui.YesNo(d.Enabled))},
		[]string{"State", d.State},
		[]string{"Consecutive failures", strconv.Itoa(d.ConsecutiveFailures)},
		[]string{"Last error", ui.Cell(outFmt, lastError, ui.OrDash(lastError))},
		[]string{"Last attempt", asWhenOrNever(d.LastAttemptAt)},
		[]string{"Last success", asWhenOrNever(d.LastSuccessAt)},
		[]string{"Next attempt", asWhenOrNever(d.NextAttemptAt)},
		[]string{"Streams events from", asWhen(d.StartsAt)},
		[]string{"Created", asWhen(d.CreatedAt)},
	)
}

// asConfigRows are a destination's settings, the ones its kind has, as a card's rows.
func asConfigRows(c api.AuditStreamConfig) [][]string {
	var rows [][]string
	add := func(label, value string) {
		if value != "" {
			rows = append(rows, []string{label, value})
		}
	}
	add("URL", c.URL)
	add("Format", c.Format)
	add("Splunk index", c.Index)
	add("Splunk sourcetype", c.Sourcetype)
	add("Splunk source", c.Source)
	add("Datadog site", c.Site)
	add("Datadog service", c.Service)
	add("Datadog tags", strings.Join(c.Tags, " "))
	add("S3 bucket", c.Bucket)
	add("S3 region", c.Region)
	add("S3 prefix", c.Prefix)
	add("IAM role ARN", c.RoleARN)
	return rows
}

func init() {
	auditStreamCmd.AddCommand(auditStreamStatusCmd, auditStreamListCmd, auditStreamShowCmd)
	rootCmd.AddCommand(auditStreamCmd)
}
