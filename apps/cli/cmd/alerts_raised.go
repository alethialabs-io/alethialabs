// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia alerts raised list|get` — the alerts the organization's rules raised, as the console's
// Alerts page lists them (CLI/console parity, Alerts SPEC §8 P1-6). `alethia alerts list` is the
// RULES; an alert is what a rule raised about one condition, and it stays open until the condition
// clears or a person resolves it.
//
// READ-ONLY, AND THAT IS THE BOUNDARY. Acknowledging, snoozing and resolving are console actions a
// person's browser session takes; these commands print where.

// raisedAlertStatuses is the closed set --status takes (the alert_status enum).
var raisedAlertStatuses = []string{
	api.AlertStatusOpen,
	api.AlertStatusAcknowledged,
	api.AlertStatusSnoozed,
	api.AlertStatusResolved,
}

// raisedAlertsActive is what the list shows when no --status is given: every alert not yet resolved,
// as the Alerts page opens.
var raisedAlertsActive = []string{api.AlertStatusOpen, api.AlertStatusAcknowledged, api.AlertStatusSnoozed}

// raisedAlertsActiveValue is the picker's value for raisedAlertsActive.
var raisedAlertsActiveValue = strings.Join(raisedAlertsActive, ",")

var (
	raisedListStatus      []string
	raisedListProject     string
	raisedListEnvironment string
	raisedListLimit       int
	raisedListCursor      string
	raisedListAll         bool
)

var alertsRaisedCmd = &cobra.Command{
	Use:   "raised",
	Short: "Read the alerts your rules raised",
	Long: `An alert rule raises an alert about one condition — a failed deploy on an environment, a
destination that stopped delivering — and the alert stays until the condition clears or a person
resolves it. These commands list and read those alerts, as the console's Alerts page shows them.
They never acknowledge, snooze or resolve one: a person does that in the console, at the page each
alert names.`,
}

var alertsRaisedListCmd = &cobra.Command{
	Use:   "list",
	Short: "List raised alerts, latest activity first",
	Args:  cobra.NoArgs,
	Long: `Lists the alerts your organization's rules raised, latest activity first: what each is about,
how severe it is, where it stands and how many times it fired.

Like the console's Alerts page it opens on the alerts not yet resolved. Name statuses with --status,
or --status every for all of them. On a terminal with no filter given, you are asked which.

One page is printed: --limit sets its size (at most 100). When more follow, the next page is
--cursor with the value printed under the table, and --all prints every page. Under -o json the
result is the alerts and next_cursor, null on the last page.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRaisedListCmd(cmd); err != nil {
			fail(err)
		}
	},
}

var alertsRaisedGetCmd = &cobra.Command{
	Use:   "get [alert_id]",
	Short: "Show one raised alert in full",
	Args:  cobra.MaximumNArgs(1),
	Long: `Shows one alert: what raised it, what it is about, where it stands and when it changed, the
last thing it said, and the console page where a person acknowledges, snoozes or resolves it.

Omit the id on a terminal and the alerts not yet resolved are offered to choose from.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRaisedGetCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// raisedAlertsClient is the slice of the API client these commands use, so their bodies run against a fake.
type raisedAlertsClient interface {
	ListRaisedAlerts(p api.ListRaisedAlertsParams) (*api.RaisedAlertsPage, error)
	GetRaisedAlert(id string) (*api.RaisedAlert, error)
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────

// raisedListQuery is which alerts one `alerts raised list` asks for.
type raisedListQuery struct {
	Params api.ListRaisedAlertsParams
	// All walks every page from Params.Cursor instead of stopping after one.
	All bool
}

// raisedAlertView is one alert as these commands print it: the control plane's row plus the absolute
// console page where a person acts on it.
type raisedAlertView struct {
	api.RaisedAlert
	ConsoleURL string `json:"console_url"`
}

// raisedListResult is the result of `alerts raised list`: the alerts, and the cursor of the next page.
type raisedListResult struct {
	Alerts     []raisedAlertView `json:"alerts"`
	NextCursor *string           `json:"next_cursor"`
}

// raisedColumns are the columns of the list.
var raisedColumns = []string{"ID", "Severity", "Status", "Alert", "Project", "Environment", "Events", "Last"}

// raisedStatusFilter reads --status: the unresolved alerts when it was not given, nothing when it
// says every, and otherwise the statuses it names.
func raisedStatusFilter(cmd *cobra.Command, values []string) ([]string, error) {
	if !cmd.Flags().Changed("status") {
		return slicesClone(raisedAlertsActive), nil
	}
	if len(values) == 1 && strings.EqualFold(strings.TrimSpace(values[0]), approvalsEveryStatus) {
		return []string{}, nil
	}
	return closedValues("status", values, raisedAlertStatuses)
}

// slicesClone is a copy of s, so a caller can never change the package's default.
func slicesClone(s []string) []string {
	return append([]string{}, s...)
}

// raisedStatusOptions are the picker's options: not yet resolved first (what Enter keeps), every
// status, then each status on its own. A value is a comma-joined status list; empty is every status.
func raisedStatusOptions() []huh.Option[string] {
	opts := []huh.Option[string]{
		huh.NewOption("Not yet resolved (open, acknowledged, snoozed)", raisedAlertsActiveValue),
		huh.NewOption("Every status", ""),
	}
	for _, s := range raisedAlertStatuses {
		opts = append(opts, huh.NewOption(s, s))
	}
	return opts
}

// promptRaisedStatus asks which alerts to list. A package variable so a test can answer it.
var promptRaisedStatus = func(current string) (string, error) {
	chosen := current
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which alerts?").
			Description("The statuses --status takes; the console's Alerts page opens on the unresolved ones").
			Options(raisedStatusOptions()...).
			Value(&chosen),
	)); err != nil {
		return current, err
	}
	return chosen, nil
}

// raisedAnyFilterGiven reports whether the invocation named any filter or page, which the picker must
// never overwrite.
func raisedAnyFilterGiven(cmd *cobra.Command) bool {
	for _, name := range []string{"status", "project", "environment", "cursor", "all"} {
		if cmd.Flags().Changed(name) {
			return true
		}
	}
	return false
}

// raisedStatusFor answers the status filter from the flag, or from the picker for a person about to
// read the table who named no filter at all. A picker that cannot be shown keeps the default and says
// so on stderr; an abort stops the command.
func raisedStatusFor(cmd *cobra.Command, status []string) ([]string, error) {
	if raisedAnyFilterGiven(cmd) || outputFormat(cmd) != ui.FormatTable || !canPromptForm() {
		return status, nil
	}
	chosen, err := promptRaisedStatus(raisedAlertsActiveValue)
	if err != nil {
		if errors.Is(err, huh.ErrUserAborted) {
			return status, err
		}
		fmt.Fprintln(os.Stderr, ui.MutedStyle.Render(
			fmt.Sprintf("%s Listing the alerts not yet resolved — the picker could not be shown (%v).", ui.SymbolPoint, err)))
		return status, nil
	}
	if chosen == "" {
		return []string{}, nil
	}
	return strings.Split(chosen, ","), nil
}

// raisedListQueryFrom validates the flags into a query.
func raisedListQueryFrom(cmd *cobra.Command) (raisedListQuery, error) {
	status, err := raisedStatusFilter(cmd, raisedListStatus)
	if err != nil {
		return raisedListQuery{}, err
	}
	if raisedListLimit < 0 || raisedListLimit > approvalsListMaxLimit {
		return raisedListQuery{}, refusal(clierr.CodeInvalidFlag, "", "--limit must be between 1 and %d", approvalsListMaxLimit)
	}
	return raisedListQuery{
		Params: api.ListRaisedAlertsParams{
			Status:        status,
			ProjectID:     strings.TrimSpace(raisedListProject),
			EnvironmentID: strings.TrimSpace(raisedListEnvironment),
			Cursor:        strings.TrimSpace(raisedListCursor),
			Limit:         raisedListLimit,
		},
		All: raisedListAll,
	}, nil
}

// runRaisedListCmd is `alerts raised list` from the command line to the printed list.
func runRaisedListCmd(cmd *cobra.Command) error {
	q, err := raisedListQueryFrom(cmd)
	if err != nil {
		return err
	}
	if q.Params.Status, err = raisedStatusFor(cmd, q.Params.Status); err != nil {
		return err
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	var result raisedListResult
	runSpinner("Fetching alerts...", func() {
		result, err = runRaisedList(api.NewClient(token), q)
	})
	if err != nil {
		return err
	}
	return result.print(printerFor(cmd), q)
}

// runRaisedList fetches one page, or with q.All every page from q.Params.Cursor.
func runRaisedList(c raisedAlertsClient, q raisedListQuery) (raisedListResult, error) {
	result := raisedListResult{Alerts: []raisedAlertView{}}
	params := q.Params
	for pages := 0; pages < approvalsListMaxPages; pages++ {
		page, err := c.ListRaisedAlerts(params)
		if err != nil {
			return raisedListResult{}, err
		}
		if page == nil {
			break
		}
		for _, a := range page.Alerts {
			result.Alerts = append(result.Alerts, viewOfRaisedAlert(a))
		}
		result.NextCursor = page.NextCursor
		if !q.All || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		params.Cursor = *page.NextCursor
	}
	return result, nil
}

// viewOfRaisedAlert adds the absolute console page where a person acts on a.
func viewOfRaisedAlert(a api.RaisedAlert) raisedAlertView {
	path := a.ConsolePath
	if path == "" {
		path = "/alerts?alert=" + a.ID
	}
	return raisedAlertView{RaisedAlert: a, ConsoleURL: approvalPageURL(path, a.ID)}
}

// Table returns the alerts as csv rows, so Printer.Result has a csv form for the list.
func (r raisedListResult) Table() ui.TableSpec {
	return ui.TableSpec{Columns: raisedColumns, Rows: raisedAlertRows(r.Alerts, ui.FormatCSV)}
}

// print writes the list on p in p's format; for a person, the next page's cursor goes on stderr.
func (r raisedListResult) print(p *Printer, q raisedListQuery) error {
	if p.Format != ui.FormatTable {
		return p.Result(r, nil)
	}
	if len(r.Alerts) == 0 {
		msg := "No alerts match."
		if strings.Join(q.Params.Status, ",") == raisedAlertsActiveValue && q.Params.Cursor == "" &&
			q.Params.ProjectID == "" && q.Params.EnvironmentID == "" {
			msg = "No alerts are open. --status every lists the resolved ones too."
		}
		ui.MutedTo(p.Out, msg)
		return nil
	}
	if err := p.Table(ui.TableSpec{Columns: raisedColumns, Rows: raisedAlertRows(r.Alerts, p.Format)}, r.Alerts); err != nil {
		return err
	}
	if r.NextCursor != nil && *r.NextCursor != "" {
		p.Note(fmt.Sprintf("More alerts follow. Next page: --cursor %s. Everything: --all.", *r.NextCursor))
	}
	return nil
}

// raisedAlertRows projects each alert into table cells.
func raisedAlertRows(alerts []raisedAlertView, outFmt string) [][]string {
	rows := make([][]string, len(alerts))
	for i, a := range alerts {
		id := a.ID
		if ui.HumanReadable(outFmt) {
			id = ui.TruncID(a.ID)
		}
		rows[i] = []string{
			id,
			a.Severity,
			a.Status,
			untrustedText(a.Title),
			untrustedText(orEmpty(a.Project)),
			untrustedText(orEmpty(a.Environment)),
			strconv.Itoa(a.Events),
			approvalTimeCell(outFmt, a.LastAt),
		}
		if ui.HumanReadable(outFmt) {
			for j := 4; j < 6; j++ {
				rows[i][j] = ui.OrDash(rows[i][j])
			}
		}
	}
	return rows
}

// ── get ──────────────────────────────────────────────────────────────────────────────────────

// runRaisedGetCmd is `alerts raised get` from the command line to the printed alert.
func runRaisedGetCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id, err := resolveRaisedAlertID(client, args)
	if err != nil {
		return err
	}
	return runRaisedGet(client, printerFor(cmd), id)
}

// resolveRaisedAlertID answers "which alert" from the positional argument or, on a terminal, a picker
// over the alerts not yet resolved. An id is handed through as given; no list is read for it.
func resolveRaisedAlertID(c raisedAlertsClient, args []string) (string, error) {
	if len(args) > 0 && strings.TrimSpace(args[0]) != "" {
		return strings.TrimSpace(args[0]), nil
	}
	if err := requireInteractiveForm(); err != nil {
		// Exit 9, naming what to pass: the same invocation on a terminal would have asked.
		return "", flagRequired(err, "the alert id (the first argument)", "alethia alerts raised list --output json")
	}
	page, err := c.ListRaisedAlerts(api.ListRaisedAlertsParams{Status: slicesClone(raisedAlertsActive), Limit: approvalsListMaxLimit})
	if err != nil {
		return "", err
	}
	if page == nil || len(page.Alerts) == 0 {
		return "", refusal(clierr.CodeNotFound, "alethia alerts raised list --status every",
			"no alerts are open; pass the id of a resolved one")
	}
	return pickRaisedAlert(page.Alerts)
}

// pickRaisedAlert shows the picker over alerts. The option value is the index, so the picker can only
// answer one of the alerts it was given.
func pickRaisedAlert(alerts []api.RaisedAlert) (string, error) {
	options := make([]huh.Option[int], len(alerts))
	for i, a := range alerts {
		options[i] = huh.NewOption(raisedAlertOptionLabel(a), i)
	}
	chosen := 0
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[int]().
			Title("Which alert?").
			Description("Severity · alert · project / environment · status").
			Options(options...).
			Value(&chosen),
	)); err != nil {
		return "", err
	}
	return alerts[chosen].ID, nil
}

// raisedAlertOptionLabel renders one alert as a single picker line.
func raisedAlertOptionLabel(a api.RaisedAlert) string {
	sep := " " + ui.SymbolBullet + " "
	parts := []string{a.Severity, untrustedText(a.Title)}
	where := untrustedText(orEmpty(a.Project))
	if env := untrustedText(orEmpty(a.Environment)); env != "" {
		where = strings.TrimPrefix(where+" / "+env, " / ")
	}
	if where != "" {
		parts = append(parts, where)
	}
	return strings.Join(append(parts, a.Status), sep)
}

// runRaisedGet reads and prints alert id.
func runRaisedGet(c raisedAlertsClient, p *Printer, id string) error {
	a, err := c.GetRaisedAlert(id)
	if err != nil {
		return notFoundHint(err, "alethia alerts raised list --status every")
	}
	if a == nil {
		return errNoRecord("alert read")
	}
	view := viewOfRaisedAlert(*a)
	switch p.Format {
	case ui.FormatJSON:
		return ui.RenderJSON(p.Out, view)
	case ui.FormatCSV:
		return ui.Render(p.Out, ui.FormatCSV, ui.TableSpec{Columns: []string{"Field", "Value"}, Rows: raisedAlertDetailRows(view, ui.FormatCSV)}, view)
	}
	if err := ui.Render(p.Out, ui.FormatTable, ui.TableSpec{Columns: []string{"Field", "Value"}, Rows: raisedAlertDetailRows(view, p.Format)}, view); err != nil {
		return err
	}
	writeRaisedAlertHint(p.Err, view)
	return nil
}

// raisedAlertDetailRows is the field/value card of one alert.
func raisedAlertDetailRows(v raisedAlertView, outFmt string) [][]string {
	dash := func(s string) string {
		if ui.HumanReadable(outFmt) {
			return ui.OrDash(s)
		}
		return s
	}
	when := func(at *string) string {
		if at == nil {
			return dash("")
		}
		return approvalTimeCell(outFmt, *at)
	}
	return [][]string{
		{"id", v.ID},
		{"alert", untrustedText(v.Title)},
		{"signal", v.Signal},
		{"severity", v.Severity},
		{"status", v.Status},
		{"about", v.Subject},
		{"project", dash(untrustedText(orEmpty(v.Project)))},
		{"environment", dash(untrustedText(orEmpty(v.Environment)))},
		{"events", strconv.Itoa(v.Events)},
		{"first", approvalTimeCell(outFmt, v.FirstAt)},
		{"last", approvalTimeCell(outFmt, v.LastAt)},
		{"acknowledged", when(v.AcknowledgedAt)},
		{"snoozed until", when(v.SnoozedUntil)},
		{"resolved", when(v.ResolvedAt)},
		{"resolved because", dash(orEmpty(v.ResolvedReason))},
		{"summary", dash(untrustedText(orEmpty(v.Summary)))},
		{"open at", v.ConsoleURL},
	}
}

// writeRaisedAlertHint is the one sentence that says where an unresolved alert is acted on, for a
// person, on stderr so the card stays the whole of stdout.
func writeRaisedAlertHint(w io.Writer, v raisedAlertView) {
	if v.Status != api.AlertStatusResolved {
		ui.MutedTo(w, "Acknowledge, snooze or resolve it in the console, at "+v.ConsoleURL+".")
	}
}

func init() {
	// No default VALUE: the unresolved ones are applied when --status is not given (raisedStatusFilter),
	// so a value given is never appended to a default.
	alertsRaisedListCmd.Flags().StringSliceVar(&raisedListStatus, "status", nil,
		"statuses to list, comma-separated: "+strings.Join(raisedAlertStatuses, ", ")+", or every (default: "+raisedAlertsActiveValue+")")
	alertsRaisedListCmd.Flags().StringVar(&raisedListProject, "project", "", "only alerts about this project, by id")
	alertsRaisedListCmd.Flags().StringVar(&raisedListEnvironment, "environment", "", "only alerts about this environment, by id")
	alertsRaisedListCmd.Flags().IntVarP(&raisedListLimit, "limit", "n", 0,
		fmt.Sprintf("alerts per page, 1 to %d (default 50)", approvalsListMaxLimit))
	alertsRaisedListCmd.Flags().StringVar(&raisedListCursor, "cursor", "",
		"the next page: the cursor printed under the previous one (next_cursor in json)")
	alertsRaisedListCmd.Flags().BoolVar(&raisedListAll, "all", false, "walk every page and print the whole list")

	alertsRaisedCmd.AddCommand(alertsRaisedListCmd)
	alertsRaisedCmd.AddCommand(alertsRaisedGetCmd)
	alertsCmd.AddCommand(alertsRaisedCmd)
}
