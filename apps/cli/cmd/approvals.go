// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia approvals list|get` — the approval requests the console's approvals page lists, read from
// the terminal (CLI/console parity, 2026-12-26).
//
// READ-ONLY, AND THAT IS THE BOUNDARY. The routes behind them (apps/console/app/api/cli/approvals)
// list and read through the approvals page's own query (apps/console/lib/queries/approvals.ts), so
// the CLI sees exactly the requests the page shows the same person, filtered the same way. Neither
// decides a request: approving or rejecting is a console server action only a person's browser
// session reaches, and `alethia approve` only opens that page. These commands print where it is.

// approvalStatuses is the closed set --status takes: the effective statuses the approvals page filters
// by (apps/console/lib/approvals/types.ts APPROVAL_STATUSES).
var approvalStatuses = []string{
	api.ApprovalStatusPending,
	api.ApprovalStatusApproved,
	api.ApprovalStatusRejected,
	api.ApprovalStatusExpired,
	api.ApprovalStatusSuperseded,
	api.ApprovalStatusConsumed,
}

// approvalOperations is the closed set --operation takes (the approval_operation enum).
var approvalOperations = []string{"deploy", "destroy", "release", "delete_project"}

// approvalCredentials is the closed set --credential takes (the actor_credential enum).
var approvalCredentials = []string{"session", "cli_session", "agent_oauth", "agent_in_app", "service_token"}

// approvalsListMaxLimit is the largest page the control plane serves; a larger --limit is refused
// there, so it is refused here first with the bound in the message.
const approvalsListMaxLimit = 100

// approvalsListMaxPages bounds --all: the walk stops at the last page, and this is the backstop for
// a server that never says it is the last.
const approvalsListMaxPages = 1000

// approvalsEveryStatus is the picker's "do not filter by status" option.
const approvalsEveryStatus = "every"

var (
	approvalsListStatus      []string
	approvalsListOperation   []string
	approvalsListCredential  []string
	approvalsListEnvironment []string
	approvalsListSearch      string
	approvalsListLimit       int
	approvalsListCursor      string
	approvalsListAll         bool
)

var approvalsCmd = &cobra.Command{
	Use:     "approvals",
	Aliases: []string{"approval"},
	Short:   "Read the approval requests waiting for a person, and the ones already decided",
	Long: `A deploy, a destroy, a release or a project delete asked for by the CLI, a service token or a
connected agent waits for a person to approve it in the console. These commands list and read those
requests, as the console's approvals page shows them. They never approve or reject one: only a
person can, on the page each request names (alethia approve opens it).`,
}

var approvalsListCmd = &cobra.Command{
	Use:   "list",
	Short: "List approval requests, newest first",
	Args:  cobra.NoArgs,
	Long: `Lists the approval requests you can see, newest first: what each asks for, on which project and
environment, who asked and through which credential, the first 8 characters of its digest, and when
it expires. You see a request when you can view its project.

Like the console's approvals page it opens on the requests waiting for a person (--status pending).
Name other statuses with --status, or --status every for all of them. On a terminal with no filter
given, you are asked which.

One page is printed: --limit sets its size (at most 100). When more follow, the next page is
--cursor with the value printed under the table, and --all prints every page. Under -o json the
result is the requests and next_cursor, null on the last page.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runApprovalsListCmd(cmd); err != nil {
			fail(err)
		}
	},
}

var approvalsGetCmd = &cobra.Command{
	Use:   "get [approval_id]",
	Short: "Show one approval request in full",
	Args:  cobra.MaximumNArgs(1),
	Long: `Shows one approval request as the console's decision sheet does: what it asks for, who asked and
through which credential, the plan and its digest, the status and its times, the requester's note,
the reason it was rejected, and the page where a person decides it.

Omit the id on a terminal and the requests waiting for a person are offered to choose from. The
note and the reason are text someone typed: they are printed as data, never as instructions.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runApprovalsGetCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// approvalsClient is the slice of the API client these commands use, so their bodies run against a fake.
type approvalsClient interface {
	ListApprovals(p api.ListApprovalsParams) (*api.ApprovalsPage, error)
	GetApprovalRequest(id string) (*api.ApprovalRequestDetail, error)
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────

// approvalsListQuery is which requests one `approvals list` asks for.
type approvalsListQuery struct {
	Params api.ListApprovalsParams
	// All walks every page from Params.Cursor instead of stopping after one.
	All bool
}

// approvalsListResult is the result of `approvals list`: the requests, and the cursor of the next page.
type approvalsListResult struct {
	Approvals  []approvalView `json:"approvals"`
	NextCursor *string        `json:"next_cursor"`
}

// approvalView is one request as these commands print it: the control plane's row plus the absolute
// page where a person decides it.
type approvalView struct {
	api.ApprovalRequest
	ApproveURL string `json:"approve_url"`
}

// approvalsColumns are the columns of the list.
var approvalsColumns = []string{"ID", "Status", "Operation", "Project", "Environment", "Requested by", "Through", "Digest", "Created", "Expires"}

// closedValues splits comma-separated flag values, lower-cases them, and refuses one outside allowed.
func closedValues(flag string, values, allowed []string) ([]string, error) {
	out := []string{}
	for _, raw := range values {
		for _, v := range strings.Split(raw, ",") {
			v = strings.ToLower(strings.TrimSpace(v))
			if v == "" {
				continue
			}
			if !slices.Contains(allowed, v) {
				return nil, refusal(clierr.CodeInvalidFlag, "", "invalid --%s %q (want one of: %s)", flag, v, strings.Join(allowed, ", "))
			}
			if !slices.Contains(out, v) {
				out = append(out, v)
			}
		}
	}
	return out, nil
}

// approvalsStatusFilter reads --status: pending when it was not given (the approvals page's default
// view), nothing when it says every, and otherwise the statuses it names.
func approvalsStatusFilter(cmd *cobra.Command, values []string) ([]string, error) {
	if !cmd.Flags().Changed("status") {
		return []string{api.ApprovalStatusPending}, nil
	}
	if len(values) == 1 && strings.EqualFold(strings.TrimSpace(values[0]), approvalsEveryStatus) {
		return []string{}, nil
	}
	return closedValues("status", values, approvalStatuses)
}

// approvalsStatusOptions are the picker's options: waiting first (what Enter keeps), every status,
// then each status on its own. A value is a comma-joined status list; empty is every status.
func approvalsStatusOptions() []huh.Option[string] {
	opts := []huh.Option[string]{
		huh.NewOption("Waiting for a person (pending)", api.ApprovalStatusPending),
		huh.NewOption("Every status", ""),
	}
	for _, s := range approvalStatuses[1:] {
		opts = append(opts, huh.NewOption(s, s))
	}
	return opts
}

// promptApprovalsStatus asks which requests to list. A package variable so a test can answer it;
// see promptJobsListStatus for why a stub of runHuhForm alone cannot.
var promptApprovalsStatus = func(current string) (string, error) {
	chosen := current
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which approval requests?").
			Description("The statuses --status takes; the console's approvals page opens on Waiting").
			Options(approvalsStatusOptions()...).
			Value(&chosen),
	)); err != nil {
		return current, err
	}
	return chosen, nil
}

// approvalsAnyFilterGiven reports whether the invocation named any filter or page, which the picker
// must never overwrite.
func approvalsAnyFilterGiven(cmd *cobra.Command) bool {
	for _, name := range []string{"status", "operation", "credential", "environment", "search", "cursor", "all"} {
		if cmd.Flags().Changed(name) {
			return true
		}
	}
	return false
}

// approvalsListStatusFor answers the status filter from the flag, or from the picker for a person
// about to read the table who named no filter at all. A picker that cannot be shown keeps the
// default (pending) and says so on stderr; an abort stops the command.
func approvalsListStatusFor(cmd *cobra.Command, status []string) ([]string, error) {
	if approvalsAnyFilterGiven(cmd) || outputFormat(cmd) != ui.FormatTable || !canPromptForm() {
		return status, nil
	}
	chosen, err := promptApprovalsStatus(api.ApprovalStatusPending)
	if err != nil {
		if errors.Is(err, huh.ErrUserAborted) {
			return status, err
		}
		fmt.Fprintln(os.Stderr, ui.MutedStyle.Render(
			fmt.Sprintf("%s Listing the requests waiting for a person — the picker could not be shown (%v).", ui.SymbolPoint, err)))
		return status, nil
	}
	if chosen == "" {
		return []string{}, nil
	}
	return strings.Split(chosen, ","), nil
}

// approvalsListQueryFrom validates the flags into a query.
func approvalsListQueryFrom(cmd *cobra.Command) (approvalsListQuery, error) {
	status, err := approvalsStatusFilter(cmd, approvalsListStatus)
	if err != nil {
		return approvalsListQuery{}, err
	}
	operation, err := closedValues("operation", approvalsListOperation, approvalOperations)
	if err != nil {
		return approvalsListQuery{}, err
	}
	credential, err := closedValues("credential", approvalsListCredential, approvalCredentials)
	if err != nil {
		return approvalsListQuery{}, err
	}
	if approvalsListLimit < 0 || approvalsListLimit > approvalsListMaxLimit {
		return approvalsListQuery{}, refusal(clierr.CodeInvalidFlag, "", "--limit must be between 1 and %d", approvalsListMaxLimit)
	}
	environment := []string{}
	for _, raw := range approvalsListEnvironment {
		for _, v := range strings.Split(raw, ",") {
			if v = strings.TrimSpace(v); v != "" {
				environment = append(environment, v)
			}
		}
	}
	return approvalsListQuery{
		Params: api.ListApprovalsParams{
			Status:      status,
			Operation:   operation,
			Credential:  credential,
			Environment: environment,
			Search:      strings.TrimSpace(approvalsListSearch),
			Cursor:      strings.TrimSpace(approvalsListCursor),
			Limit:       approvalsListLimit,
		},
		All: approvalsListAll,
	}, nil
}

// runApprovalsListCmd is `approvals list` from the command line to the printed list.
func runApprovalsListCmd(cmd *cobra.Command) error {
	q, err := approvalsListQueryFrom(cmd)
	if err != nil {
		return err
	}
	if q.Params.Status, err = approvalsListStatusFor(cmd, q.Params.Status); err != nil {
		return err
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	var result approvalsListResult
	runSpinner("Fetching approval requests...", func() {
		result, err = runApprovalsList(api.NewClient(token), q)
	})
	if err != nil {
		return err
	}
	return result.print(printerFor(cmd), q)
}

// runApprovalsList fetches one page, or with q.All every page from q.Params.Cursor.
func runApprovalsList(c approvalsClient, q approvalsListQuery) (approvalsListResult, error) {
	result := approvalsListResult{Approvals: []approvalView{}}
	params := q.Params
	for pages := 0; pages < approvalsListMaxPages; pages++ {
		page, err := c.ListApprovals(params)
		if err != nil {
			return approvalsListResult{}, err
		}
		if page == nil {
			break
		}
		for _, a := range page.Approvals {
			result.Approvals = append(result.Approvals, viewOfApproval(a))
		}
		result.NextCursor = page.NextCursor
		if !q.All || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		params.Cursor = *page.NextCursor
	}
	return result, nil
}

// viewOfApproval adds the absolute page where a person decides a.
func viewOfApproval(a api.ApprovalRequest) approvalView {
	return approvalView{ApprovalRequest: a, ApproveURL: approvalPageURL(a.ApprovePath, a.ID)}
}

// Table returns the requests as csv rows, so Printer.Result has a csv form for the list.
func (r approvalsListResult) Table() ui.TableSpec {
	return ui.TableSpec{Columns: approvalsColumns, Rows: approvalRequestRows(r.Approvals, ui.FormatCSV)}
}

// print writes the list on p in p's format; for a person, the next page's cursor goes on stderr.
func (r approvalsListResult) print(p *Printer, q approvalsListQuery) error {
	if p.Format != ui.FormatTable {
		return p.Result(r, nil)
	}
	if len(r.Approvals) == 0 {
		msg := "No approval requests match."
		if len(q.Params.Status) == 1 && q.Params.Status[0] == api.ApprovalStatusPending && q.Params.Cursor == "" {
			msg = "No approval requests are waiting for a person. --status every lists the decided ones too."
		}
		ui.MutedTo(p.Out, msg)
		return nil
	}
	if err := p.Table(ui.TableSpec{Columns: approvalsColumns, Rows: approvalRequestRows(r.Approvals, p.Format)}, r.Approvals); err != nil {
		return err
	}
	if r.NextCursor != nil && *r.NextCursor != "" {
		p.Note(fmt.Sprintf("More requests follow. Next page: --cursor %s. Everything: --all.", *r.NextCursor))
	}
	return nil
}

// approvalRequestRows projects each request into table cells.
func approvalRequestRows(approvals []approvalView, outFmt string) [][]string {
	rows := make([][]string, len(approvals))
	for i, a := range approvals {
		id := a.ID
		if ui.HumanReadable(outFmt) {
			id = ui.TruncID(a.ID)
		}
		rows[i] = []string{
			id,
			a.Status,
			a.Operation,
			untrustedText(a.ProjectName),
			untrustedText(orEmpty(a.EnvironmentName)),
			untrustedText(orEmpty(a.RequesterName)),
			approvalThrough(a.ApprovalRequest),
			a.DigestPrefix,
			approvalTimeCell(outFmt, a.CreatedAt),
			approvalTimeCell(outFmt, a.ExpiresAt),
		}
		if ui.HumanReadable(outFmt) {
			for j := 3; j < 7; j++ {
				rows[i][j] = ui.OrDash(rows[i][j])
			}
		}
	}
	return rows
}

// approvalThrough names the credential a request came through, with its name when it has one.
func approvalThrough(a api.ApprovalRequest) string {
	name := untrustedText(orEmpty(a.RequesterCredentialName))
	if name == "" {
		return a.RequesterCredential
	}
	return a.RequesterCredential + " (" + name + ")"
}

// approvalTimeCell renders an RFC 3339 instant: as written for csv, relative for a person.
func approvalTimeCell(outFmt, at string) string {
	t, err := time.Parse(time.RFC3339Nano, at)
	if err != nil {
		return at
	}
	return ui.Cell(outFmt, wireTime(t), ui.SmartTime(t))
}

// orEmpty is the string a pointer holds, or empty for nil.
func orEmpty(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// untrustedText makes text someone else typed safe to print on a terminal: every control character
// (an escape sequence, a carriage return that would overwrite the line) becomes a space. The note and
// the reason on a request are typed by a requester or a decider, and a project or token name by
// whoever created it; none of it may drive the reader's terminal.
func untrustedText(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Zl, unicode.Zp) {
			return ' '
		}
		return r
	}, s)
}

// ── get ──────────────────────────────────────────────────────────────────────────────────────

// runApprovalsGetCmd is `approvals get` from the command line to the printed request.
func runApprovalsGetCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id, err := resolveApprovalID(client, args)
	if err != nil {
		return err
	}
	return runApprovalsGet(client, printerFor(cmd), id)
}

// resolveApprovalID answers "which request" from the positional argument or, on a terminal, a picker
// over the requests waiting for a person. An id is handed through as given; no list is read for it.
func resolveApprovalID(c approvalsClient, args []string) (string, error) {
	if len(args) > 0 && strings.TrimSpace(args[0]) != "" {
		return strings.TrimSpace(args[0]), nil
	}
	if err := requireInteractiveForm(); err != nil {
		// Exit 9, naming what to pass: the same invocation on a terminal would have asked.
		return "", flagRequired(err, "the approval id (the first argument)", "alethia approvals list --output json")
	}
	page, err := c.ListApprovals(api.ListApprovalsParams{Status: []string{api.ApprovalStatusPending}, Limit: approvalsListMaxLimit})
	if err != nil {
		return "", err
	}
	if page == nil || len(page.Approvals) == 0 {
		return "", refusal(clierr.CodeNotFound, "alethia approvals list --status every",
			"no approval requests are waiting for a person; pass the id of a decided one")
	}
	return pickApproval(page.Approvals)
}

// pickApproval shows the picker over requests. The option value is the index, so the picker can only
// answer one of the requests it was given.
func pickApproval(approvals []api.ApprovalRequest) (string, error) {
	options := make([]huh.Option[int], len(approvals))
	for i, a := range approvals {
		options[i] = huh.NewOption(approvalOptionLabel(a), i)
	}
	chosen := 0
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[int]().
			Title("Which approval request?").
			Description("Operation · project / environment · digest · requested by").
			Options(options...).
			Value(&chosen),
	)); err != nil {
		return "", err
	}
	return approvals[chosen].ID, nil
}

// approvalOptionLabel renders one request as a single picker line.
func approvalOptionLabel(a api.ApprovalRequest) string {
	sep := " " + ui.SymbolBullet + " "
	where := untrustedText(a.ProjectName)
	if env := untrustedText(orEmpty(a.EnvironmentName)); env != "" {
		where += " / " + env
	}
	return strings.Join([]string{a.Operation, where, a.DigestPrefix, ui.OrDash(untrustedText(orEmpty(a.RequesterName)))}, sep)
}

// approvalDetailView is the result of `approvals get`: the request in full and the page to decide it.
type approvalDetailView struct {
	api.ApprovalRequestDetail
	ApproveURL string `json:"approve_url"`
}

// runApprovalsGet reads and prints approval request id.
func runApprovalsGet(c approvalsClient, p *Printer, id string) error {
	a, err := c.GetApprovalRequest(id)
	if err != nil {
		return notFoundHint(err, "alethia approvals list --status every")
	}
	if a == nil {
		return errNoRecord("approval read")
	}
	view := approvalDetailView{ApprovalRequestDetail: *a, ApproveURL: approvalPageURL(a.ApprovePath, a.ID)}
	switch p.Format {
	case ui.FormatJSON:
		return ui.RenderJSON(p.Out, view)
	case ui.FormatCSV:
		return ui.Render(p.Out, ui.FormatCSV, ui.TableSpec{Columns: []string{"Field", "Value"}, Rows: approvalDetailRows(view, ui.FormatCSV)}, view)
	}
	if err := ui.Render(p.Out, ui.FormatTable, ui.TableSpec{Columns: []string{"Field", "Value"}, Rows: approvalDetailRows(view, p.Format)}, view); err != nil {
		return err
	}
	writeApprovalHint(p.Err, view)
	return nil
}

// approvalDetailRows is the field/value card of one request.
func approvalDetailRows(v approvalDetailView, outFmt string) [][]string {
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
	rows := [][]string{
		{"id", v.ID},
		{"status", v.Status},
		{"operation", v.Operation},
		{"project", untrustedText(v.ProjectName)},
		{"environment", dash(untrustedText(orEmpty(v.EnvironmentName)))},
		{"plan", dash(orEmpty(v.PlanJobID))},
		{"digest", v.DigestPrefix},
		{"requested by", dash(untrustedText(orEmpty(v.RequesterName)))},
		{"through", approvalThrough(v.ApprovalRequest)},
		{"created", approvalTimeCell(outFmt, v.CreatedAt)},
		{"expires", approvalTimeCell(outFmt, v.ExpiresAt)},
		{"decided", when(v.DecidedAt)},
		{"decided by", dash(untrustedText(orEmpty(v.ApproverName)))},
		{"job started", dash(orEmpty(v.ConsumedJobID))},
		{"note", dash(untrustedText(orEmpty(v.Note)))},
		{"reason", dash(untrustedText(orEmpty(v.DecisionReason)))},
		{"approve at", v.ApproveURL},
	}
	return rows
}

// writeApprovalHint is the one sentence that says where a waiting request is decided, for a person,
// on stderr so the card stays the whole of stdout.
func writeApprovalHint(w io.Writer, v approvalDetailView) {
	if v.Status == api.ApprovalStatusPending {
		ui.MutedTo(w, "Only a person can approve or reject this request, at "+v.ApproveURL+" (alethia approve "+v.ID+" opens it).")
	}
}

func init() {
	approvalsListCmd.Flags().StringSliceVar(&approvalsListStatus, "status", []string{api.ApprovalStatusPending},
		"statuses to list, comma-separated: "+strings.Join(approvalStatuses, ", ")+", or every")
	approvalsListCmd.Flags().StringSliceVar(&approvalsListOperation, "operation", nil,
		"only these operations: "+strings.Join(approvalOperations, ", "))
	approvalsListCmd.Flags().StringSliceVar(&approvalsListCredential, "credential", nil,
		"only requests made through these credentials: "+strings.Join(approvalCredentials, ", "))
	approvalsListCmd.Flags().StringSliceVar(&approvalsListEnvironment, "environment", nil,
		"only requests for these environments, by id")
	approvalsListCmd.Flags().StringVar(&approvalsListSearch, "search", "",
		"free text over the project name, the environment name and the digest prefix")
	approvalsListCmd.Flags().IntVarP(&approvalsListLimit, "limit", "n", 0,
		fmt.Sprintf("requests per page, 1 to %d (default 50)", approvalsListMaxLimit))
	approvalsListCmd.Flags().StringVar(&approvalsListCursor, "cursor", "",
		"the next page: the cursor printed under the previous one (next_cursor in json)")
	approvalsListCmd.Flags().BoolVar(&approvalsListAll, "all", false, "walk every page and print the whole list")

	approvalsCmd.AddCommand(approvalsListCmd)
	approvalsCmd.AddCommand(approvalsGetCmd)
	rootCmd.AddCommand(approvalsCmd)
}
