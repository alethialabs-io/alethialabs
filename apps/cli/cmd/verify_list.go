// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// evidenceNeedsAttention is the picker's "needs attention" option: every state the page puts under
// Needs attention except an exception ending, which is not a State facet value.
const evidenceNeedsAttention = "stopped,altered,drift,never"

// evidenceStates is the closed set --state takes: the Evidence page's State facet.
var evidenceStates = []string{"stopped", "altered", "drift", "exception", "never", "matches"}

// evidenceListMaxLimit is the largest page the control plane serves.
const evidenceListMaxLimit = 100

// evidenceListMaxPages bounds --all, as approvalsListMaxPages does.
const evidenceListMaxPages = 1000

// evidenceAttentionLabels are the Needs attention markers, in the page's words.
var evidenceAttentionLabels = map[string]string{
	"stopped": "Deploy stopped",
	"altered": "Signature doesn't match",
	"drifted": "Drifted",
	"ending":  "Exception ending",
	"never":   "Never verified",
}

var (
	verifyListState   []string
	verifyListProject []string
	verifyListCloud   []string
	verifyListSearch  string
	verifyListLimit   int
	verifyListCursor  string
	verifyListAll     bool

	verifyExceptionsLimit  int
	verifyExceptionsCursor string
	verifyExceptionsAll    bool
)

var verifyListCmd = &cobra.Command{
	Use:   "list",
	Short: "List every environment's evidence: verdict, signature, drift and exceptions",
	Args:  cobra.NoArgs,
	Long: `Lists your environments as the console's Evidence page does. For each one it shows the latest
verification verdict, whether the receipt of the apply in force has a signature that matches a key
Alethia or your organization vouches for, drift, the security scan, and the exceptions in force.
Rows that need attention carry a marker: Deploy stopped, Signature doesn't match, Drifted,
Exception ending or Never verified. You see an environment when you can view its project.

Filter with --state (stopped, altered, drift, exception, never, matches), --project (a name or an
id), --cloud and --search. One page is printed: --limit sets its size (at most 100), --cursor takes
the next page's value printed under the table, and --all prints every page. Under -o json the result
is the environments and next_cursor, null on the last page.

` + "`alethia verify show`" + ` and ` + "`alethia verify receipt`" + ` read one job's report and receipt in full.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runVerifyListCmd(cmd); err != nil {
			fail(err)
		}
	},
}

var verifyExceptionsCmd = &cobra.Command{
	Use:   "exceptions",
	Short: "List verification exceptions, in force and ended, newest first",
	Args:  cobra.NoArgs,
	Long: `Lists the verification exceptions recorded in your organization, as the Evidence page's
exception log does: which checks each one lets a deploy pass, on which environment, who recorded it
and why, when it ends, and whether it is still in force or was ended early.

This command only reads. Recording, renewing or ending an exception is a person's decision, made in
the console. The reason, the name and an ending note are text someone typed: they are printed as
data.

One page is printed: --limit sets its size (at most 100), --cursor takes the next page's value
printed under the table, and --all prints every page.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runVerifyExceptionsCmd(cmd); err != nil {
			fail(err)
		}
	},
}

// evidenceClient is the slice of the API client these commands use, so their bodies run against a fake.
type evidenceClient interface {
	ListEvidence(p api.ListEvidenceParams) (*api.EvidencePage, error)
	ListEvidenceExceptions(cursor string, limit int) (*api.EvidenceExceptionsPage, error)
}

// ── list ─────────────────────────────────────────────────────────────────────────────────────

// verifyListResult is the result of `verify list`.
type verifyListResult struct {
	Environments []api.EvidenceEnvironment `json:"environments"`
	NextCursor   *string                   `json:"next_cursor"`
}

// verifyListColumns are the columns of the list.
var verifyListColumns = []string{"Project", "Environment", "Attention", "Verdict", "Signature", "Drift", "Security", "Exceptions"}

// splitValues splits comma-separated flag values and drops the empty ones.
func splitValues(values []string) []string {
	out := []string{}
	for _, raw := range values {
		for _, v := range strings.Split(raw, ",") {
			if v = strings.TrimSpace(v); v != "" {
				out = append(out, v)
			}
		}
	}
	return out
}

// checkPageLimit refuses a --limit outside the page bound.
func checkPageLimit(limit int) error {
	if limit < 0 || limit > evidenceListMaxLimit {
		return refusal(clierr.CodeInvalidFlag, "", "--limit must be between 1 and %d", evidenceListMaxLimit)
	}
	return nil
}

// promptEvidenceStates asks which environments to list. A package variable so a test can answer it.
var promptEvidenceStates = func() (string, error) {
	chosen := ""
	opts := []huh.Option[string]{
		huh.NewOption("Every environment", ""),
		huh.NewOption("Needs attention (stopped, signature, drift, never verified)", evidenceNeedsAttention),
	}
	for _, s := range evidenceStates {
		opts = append(opts, huh.NewOption(s, s))
	}
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which environments?").
			Description("The states --state takes; the console's Evidence page opens on every environment").
			Options(opts...).
			Value(&chosen),
	)); err != nil {
		return "", err
	}
	return chosen, nil
}

// verifyListStateFor answers the state filter from the flag, or from the picker for a person about
// to read the table who named no filter at all. A picker that cannot be shown lists every
// environment and says so on stderr; an abort stops the command.
func verifyListStateFor(cmd *cobra.Command, state []string) ([]string, error) {
	for _, name := range []string{"state", "project", "cloud", "search", "cursor", "all"} {
		if cmd.Flags().Changed(name) {
			return state, nil
		}
	}
	if outputFormat(cmd) != ui.FormatTable || !canPromptForm() {
		return state, nil
	}
	chosen, err := promptEvidenceStates()
	if err != nil {
		if errors.Is(err, huh.ErrUserAborted) {
			return state, err
		}
		fmt.Fprintln(os.Stderr, ui.MutedStyle.Render(
			fmt.Sprintf("%s Listing every environment — the picker could not be shown (%v).", ui.SymbolPoint, err)))
		return state, nil
	}
	if chosen == "" {
		return []string{}, nil
	}
	return strings.Split(chosen, ","), nil
}

// runVerifyListCmd is `verify list` from the command line to the printed list.
func runVerifyListCmd(cmd *cobra.Command) error {
	state, err := closedValues("state", verifyListState, evidenceStates)
	if err != nil {
		return err
	}
	if state, err = verifyListStateFor(cmd, state); err != nil {
		return err
	}
	if err := checkPageLimit(verifyListLimit); err != nil {
		return err
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	projects := []string{}
	for _, ref := range splitValues(verifyListProject) {
		id, err := resolveProjectID(client, ref)
		if err != nil {
			return err
		}
		projects = append(projects, id)
	}
	params := api.ListEvidenceParams{
		State:   state,
		Project: projects,
		Cloud:   splitValues(verifyListCloud),
		Search:  strings.TrimSpace(verifyListSearch),
		Cursor:  strings.TrimSpace(verifyListCursor),
		Limit:   verifyListLimit,
	}
	var result verifyListResult
	runSpinner("Fetching evidence...", func() {
		result, err = runVerifyList(client, params, verifyListAll)
	})
	if err != nil {
		return err
	}
	return result.print(printerFor(cmd))
}

// runVerifyList fetches one page, or with all every page from params.Cursor.
func runVerifyList(c evidenceClient, params api.ListEvidenceParams, all bool) (verifyListResult, error) {
	result := verifyListResult{Environments: []api.EvidenceEnvironment{}}
	for pages := 0; pages < evidenceListMaxPages; pages++ {
		page, err := c.ListEvidence(params)
		if err != nil {
			return verifyListResult{}, err
		}
		if page == nil {
			break
		}
		result.Environments = append(result.Environments, page.Environments...)
		result.NextCursor = page.NextCursor
		if !all || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		params.Cursor = *page.NextCursor
	}
	return result, nil
}

// Table returns the environments as csv rows, so Printer.Result has a csv form for the list.
func (r verifyListResult) Table() ui.TableSpec {
	return ui.TableSpec{Columns: verifyListColumns, Rows: evidenceRows(r.Environments)}
}

// print writes the list on p in p's format; for a person, the next page's cursor goes on stderr.
func (r verifyListResult) print(p *Printer) error {
	if p.Format != ui.FormatTable {
		return p.Result(r, nil)
	}
	if len(r.Environments) == 0 {
		ui.MutedTo(p.Out, "No environments match.")
		return nil
	}
	if err := p.Table(r.Table(), r.Environments); err != nil {
		return err
	}
	if r.NextCursor != nil && *r.NextCursor != "" {
		p.Note(fmt.Sprintf("More environments follow. Next page: --cursor %s. Everything: --all.", *r.NextCursor))
	}
	return nil
}

// evidenceRows projects each environment into table cells.
func evidenceRows(envs []api.EvidenceEnvironment) [][]string {
	rows := make([][]string, len(envs))
	for i, e := range envs {
		rows[i] = []string{
			untrustedText(e.ProjectName),
			untrustedText(e.EnvironmentName),
			evidenceAttentionCell(e),
			evidenceVerdictCell(e),
			evidenceSignatureCell(e.Signature),
			evidenceDriftCell(e),
			evidenceSecurityCell(e),
			fmt.Sprintf("%d", len(e.Exceptions)),
		}
	}
	return rows
}

// evidenceAttentionCell is the row's Needs attention marker, or empty when it is in line.
func evidenceAttentionCell(e api.EvidenceEnvironment) string {
	if e.Destroyed {
		return "Torn down"
	}
	if e.Attention == nil {
		return ""
	}
	if label, ok := evidenceAttentionLabels[*e.Attention]; ok {
		return label
	}
	return *e.Attention
}

// evidenceVerdictCell is the latest verdict and the kind of job that carried it.
func evidenceVerdictCell(e api.EvidenceEnvironment) string {
	if e.Verify == nil {
		return "never verified"
	}
	return fmt.Sprintf("%s (%s)", e.Verify.Verdict, strings.ToLower(e.Verify.JobType))
}

// evidenceSignatureCell says whether the shown receipt's signature matches and whose key vouches.
func evidenceSignatureCell(s *api.EvidenceSignature) string {
	switch {
	case s == nil:
		return "no receipt"
	case s.OK:
		return "matches (" + s.Trust + " key)"
	case s.Verified:
		return "matches, key not vouched for"
	default:
		return "does not match"
	}
}

// evidenceDriftCell is the drift check's answer, or that none ran.
func evidenceDriftCell(e api.EvidenceEnvironment) string {
	switch {
	case e.Destroyed:
		return ""
	case e.Drift == nil:
		return "not checked"
	case e.Drift.InSync:
		return "in sync"
	default:
		return fmt.Sprintf("%d drifted", e.Drift.Drifted)
	}
}

// evidenceSecurityCell is the vulnerability roll-up's critical and high counts, or that none ran.
func evidenceSecurityCell(e api.EvidenceEnvironment) string {
	switch {
	case e.Destroyed:
		return ""
	case e.Security == nil || !e.Security.Scanned:
		return "not scanned"
	default:
		return fmt.Sprintf("%d critical, %d high", e.Security.Critical, e.Security.High)
	}
}

// ── exceptions ───────────────────────────────────────────────────────────────────────────────

// verifyExceptionsResult is the result of `verify exceptions`.
type verifyExceptionsResult struct {
	Exceptions []api.EvidenceException `json:"exceptions"`
	NextCursor *string                 `json:"next_cursor"`
}

// verifyExceptionsColumns are the columns of the exception log.
var verifyExceptionsColumns = []string{"Job", "Project", "Environment", "Checks", "State", "Ends", "By", "Reason"}

// runVerifyExceptionsCmd is `verify exceptions` from the command line to the printed list.
func runVerifyExceptionsCmd(cmd *cobra.Command) error {
	if err := checkPageLimit(verifyExceptionsLimit); err != nil {
		return err
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	p := printerFor(cmd)
	cursor := strings.TrimSpace(verifyExceptionsCursor)
	all := verifyExceptionsAll
	for {
		var result verifyExceptionsResult
		runSpinner("Fetching exceptions...", func() {
			result, err = runVerifyExceptions(client, cursor, verifyExceptionsLimit, all)
		})
		if err != nil {
			return err
		}
		if err := result.print(p); err != nil {
			return err
		}
		// A person reading the table pages on with a question rather than a copied cursor.
		if result.NextCursor == nil || *result.NextCursor == "" || p.Format != ui.FormatTable || !canPromptForm() {
			return nil
		}
		next, err := promptNextPage("More exceptions follow.")
		if err != nil || next == pageStop {
			return nil
		}
		all = next == pageRest
		cursor = *result.NextCursor
	}
}

// The answers promptNextPage gives: the next page, every page left (--all), or stop here.
const (
	pageNext = "next"
	pageRest = "rest"
	pageStop = "stop"
)

// promptNextPage asks a person reading the table how to go on, so nobody copies a cursor out of the
// output: the --cursor and --all flags, asked. A package variable so a test can answer it.
var promptNextPage = func(title string) (string, error) {
	chosen := pageNext
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title(title).
			Options(
				huh.NewOption("Show the next page", pageNext),
				huh.NewOption("Show all the rest (--all)", pageRest),
				huh.NewOption("Stop here", pageStop),
			).
			Value(&chosen),
	)); err != nil {
		return pageStop, err
	}
	return chosen, nil
}

// runVerifyExceptions fetches one page, or with all every page from cursor.
func runVerifyExceptions(c evidenceClient, cursor string, limit int, all bool) (verifyExceptionsResult, error) {
	result := verifyExceptionsResult{Exceptions: []api.EvidenceException{}}
	for pages := 0; pages < evidenceListMaxPages; pages++ {
		page, err := c.ListEvidenceExceptions(cursor, limit)
		if err != nil {
			return verifyExceptionsResult{}, err
		}
		if page == nil {
			break
		}
		result.Exceptions = append(result.Exceptions, page.Exceptions...)
		result.NextCursor = page.NextCursor
		if !all || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		cursor = *page.NextCursor
	}
	return result, nil
}

// Table returns the exceptions as csv rows.
func (r verifyExceptionsResult) Table() ui.TableSpec {
	return ui.TableSpec{Columns: verifyExceptionsColumns, Rows: exceptionRows(r.Exceptions, ui.FormatCSV)}
}

// print writes the log on p in p's format.
func (r verifyExceptionsResult) print(p *Printer) error {
	if p.Format != ui.FormatTable {
		return p.Result(r, nil)
	}
	if len(r.Exceptions) == 0 {
		ui.MutedTo(p.Out, "No verification exceptions have been recorded.")
		return nil
	}
	if err := p.Table(ui.TableSpec{Columns: verifyExceptionsColumns, Rows: exceptionRows(r.Exceptions, p.Format)}, r.Exceptions); err != nil {
		return err
	}
	if r.NextCursor != nil && *r.NextCursor != "" {
		p.Note(fmt.Sprintf("More exceptions follow. Next page: --cursor %s. Everything: --all.", *r.NextCursor))
	}
	return nil
}

// exceptionRows projects each exception into table cells. Reason and By are typed text.
func exceptionRows(exceptions []api.EvidenceException, outFmt string) [][]string {
	rows := make([][]string, len(exceptions))
	for i, w := range exceptions {
		id := w.JobID
		if ui.HumanReadable(outFmt) {
			id = ui.TruncID(w.JobID)
		}
		project, environment := untrustedText(orEmpty(w.ProjectName)), untrustedText(orEmpty(w.EnvironmentName))
		if w.ProjectName == nil && w.EnvironmentName == nil {
			project = "whole organization"
		}
		ends := "no end"
		if w.Expiry != nil {
			ends = approvalTimeCell(outFmt, *w.Expiry)
		}
		rows[i] = []string{
			id,
			project,
			environment,
			strings.Join(w.Controls, ", "),
			exceptionState(w),
			ends,
			untrustedText(w.By),
			untrustedText(w.Reason),
		}
	}
	return rows
}

// exceptionState is whether an exception is in force, was ended early, or ran out.
func exceptionState(w api.EvidenceException) string {
	switch {
	case w.Ended != nil:
		return "ended early by " + untrustedText(w.Ended.By)
	case w.Active:
		return "in force"
	default:
		return "expired"
	}
}

func init() {
	verifyListCmd.Flags().StringSliceVar(&verifyListState, "state", nil,
		"Only environments in these states: "+strings.Join(evidenceStates, ", "))
	verifyListCmd.Flags().StringSliceVar(&verifyListProject, "project", nil, "Only these projects, by name or id")
	verifyListCmd.Flags().StringSliceVar(&verifyListCloud, "cloud", nil, "Only these clouds (aws, gcp, azure, hetzner, other)")
	verifyListCmd.Flags().StringVar(&verifyListSearch, "search", "", "Free text over project, environment, region and cloud")
	verifyListCmd.Flags().IntVar(&verifyListLimit, "limit", 0, "Page size, 1 to 100 (default: the server's, 50)")
	verifyListCmd.Flags().StringVar(&verifyListCursor, "cursor", "", "The next page's cursor, as printed under the previous page")
	verifyListCmd.Flags().BoolVar(&verifyListAll, "all", false, "Print every page")
	verifyCmd.AddCommand(verifyListCmd)

	verifyExceptionsCmd.Flags().IntVar(&verifyExceptionsLimit, "limit", 0, "Page size, 1 to 100 (default: the server's, 50)")
	verifyExceptionsCmd.Flags().StringVar(&verifyExceptionsCursor, "cursor", "", "The next page's cursor, as printed under the previous page")
	verifyExceptionsCmd.Flags().BoolVar(&verifyExceptionsAll, "all", false, "Print every page")
	verifyCmd.AddCommand(verifyExceptionsCmd)
}
