// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/format"
	"github.com/spf13/cobra"
)

var jobsGetSelector jobSelector

var jobsGetCmd = &cobra.Command{
	Use:   "get [job_id]",
	Short: "Show one job: its type, status, timings, verdict and warnings",
	Long: `Show one job: type, status, runner, timestamps, the verify verdict and the cost estimate.

Use it to check how a plan, deploy or destroy ended without reading its whole log. A deploy that
finished with warnings — a workload that was skipped, an add-on that did not sync — lists them
after the card, on stderr; ` + "`-o json`" + ` carries the same sentences in a ` + "`warnings`" + ` array. Warnings
do not change the exit status: a job that could be read exits 0.

The id is optional. Without it, ` + "`--latest`" + ` takes the most recent matching job and a
terminal gets a picker — so nothing has to be copied out of another command's output.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}

		apiClient := api.NewClient(token)
		ref, err := resolveJob(apiClient, args, jobsGetSelector)
		if err != nil {
			fail(err)
		}
		// Bound to the Printer once the format is known: --output is validated here, before the
		// request, so a misspelled format costs no round trip.
		p := printerFor(cmd)

		var view *jobView
		runSpinner("Fetching job details...", func() {
			view, err = runJobGet(apiClient, ref.ID)
		})
		if err != nil {
			fail(err)
		}
		if err := view.print(p); err != nil {
			fail(err)
		}
	},
}

// printerFor returns the invocation's Printer with the format this command resolved for itself.
//
// The root builds the Printer from the root flag; outputFormat is what additionally applies agent
// mode's json default and validates the value, so a command reads its format through it and prints
// through the copy this returns. A copy, because the process Printer is shared.
func printerFor(cmd *cobra.Command) *Printer {
	p := *printer
	p.Format = outputFormat(cmd)
	return &p
}

// jobGetter is the one call `jobs get` makes, so the command body runs against a fake.
type jobGetter interface {
	GetJob(jobID string) (*api.ProvisionJob, error)
}

// jobView is the result of `jobs get`: the job as the control plane returned it, plus the
// warnings its deploy recorded.
//
// The job's fields are inlined, so every key `-o json` carried before is still at the top level;
// `warnings` is the one addition, and it is always an array — empty, never absent — so a reader
// can index it without first asking whether it is there.
type jobView struct {
	*api.ProvisionJob
	Warnings []string `json:"warnings"`
	// Related is the job's plan → deploy → drift-check chain, re-run lineage and typical duration;
	// Approval is the approval request it carries. Both are what the console's Details and Approval
	// tabs show, and both are omitted when the control plane could not be asked.
	Related  *api.JobRelated  `json:"related,omitempty"`
	Approval *api.JobApproval `json:"approval,omitempty"`
}

// jobRelatedGetter reads what surrounds a job. A separate interface from jobGetter so a client that
// cannot answer it still shows the job itself.
type jobRelatedGetter interface {
	GetJobRelated(jobID string) (*api.JobConnections, error)
}

// runJobGet fetches one job and returns it with its warnings.
func runJobGet(client jobGetter, jobID string) (*jobView, error) {
	job, err := client.GetJob(jobID)
	if err != nil {
		return nil, jobLookupError(err, jobID)
	}
	view := &jobView{ProvisionJob: job, Warnings: jobWarnings(job)}
	if rc, ok := client.(jobRelatedGetter); ok {
		// The job is the answer; its neighbours are context. A control plane too old to serve them
		// (or a failed read) leaves them out rather than failing a read that otherwise worked.
		if conn, err := rc.GetJobRelated(jobID); err == nil && conn != nil {
			view.Related = &conn.Related
			view.Approval = conn.Approval
		}
	}
	return view, nil
}

// jobLookupError adds the next step to a failed read of one job.
func jobLookupError(err error, jobID string) error {
	e := *clierr.From(fmt.Errorf("failed to fetch job %s: %w", jobID, err))
	if e.Class == clierr.ClassNotFound && e.Hint == "" {
		e.Hint = "alethia jobs list"
	}
	return &e
}

// print writes the job on p.Out in p's format, and its warnings on p.Err.
//
// Under json the warnings are already in the document, so stderr is left alone. The card and the
// csv rows have no cell for a sentence, so for those two the warnings follow on stderr, where a
// person sees them and a parser of stdout never meets them.
func (v *jobView) print(p *Printer) error {
	rows := append(jobFieldRows(v.ProvisionJob), jobRelatedRows(v.Related, v.Approval, v.ID)...)
	if err := ui.RenderCard(p.Out, p.Format, "Job "+v.ID, rows, v); err != nil {
		return err
	}
	if p.Format != ui.FormatJSON {
		writeJobWarnings(p, v.Warnings)
	}
	return nil
}

// jobWarnings returns the sentences a job's deploy recorded as warnings, in the order it wrote
// them: execution_metadata.gitops_status.manifest_warnings, the same list the console's Deploy tab
// shows. It is never nil, so it encodes as [] for a job with none — which is every job that is not
// a deploy, and most that are.
func jobWarnings(job *api.ProvisionJob) []string {
	out := []string{}
	if job == nil || job.ExecutionMetadata == nil {
		return out
	}
	status, ok := (*job.ExecutionMetadata)["gitops_status"].(map[string]interface{})
	if !ok {
		return out
	}
	list, ok := status["manifest_warnings"].([]interface{})
	if !ok {
		return out
	}
	for _, item := range list {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, s)
		}
	}
	return out
}

// writeJobWarnings prints a deploy's warnings on p.Err: a count, then one line each. Nothing is
// written when there are none. The job still succeeded, so this never changes an exit status.
func writeJobWarnings(p *Printer, warnings []string) {
	if len(warnings) == 0 {
		return
	}
	noun := "warnings"
	if len(warnings) == 1 {
		noun = "warning"
	}
	p.Warn(fmt.Sprintf("The deploy finished with %d %s:", len(warnings), noun))
	for _, w := range warnings {
		fmt.Fprintf(p.Err, "  %s %s\n", ui.SymbolPoint, w)
	}
}

// renderJob writes a single job to out: a bordered KV card for the table format,
// the typed object for json, Field/Value rows for csv.
// The format parameter is spelled `outFormat` here and in renderJobs: `format` is now the
// imported shared formatter package, and a parameter of that name would shadow it inside the
// only functions that render a job.
func renderJob(out io.Writer, outFormat string, job *api.ProvisionJob) error {
	return (&jobView{ProvisionJob: job, Warnings: jobWarnings(job)}).print(
		&Printer{Out: out, Err: io.Discard, Format: outFormat})
}

// jobStamp renders one of a job's absolute timestamps.
//
// `packages/core/format` rather than a local layout string: this card printed
// `2026-03-09 15:04:05` while the console printed `9 Mar 2026, 15:04` for the same instant, which
// is the "two implementations of one product" the CLI programme exists to end. The zone is UTC
// and not the host's, so two people reading the same job read the same time.
func jobStamp(t time.Time) string {
	return format.Date(t, format.DateTime, time.UTC)
}

// jobFieldRows returns the present-only key/value fields of a job.
func jobFieldRows(job *api.ProvisionJob) [][]string {
	rows := [][]string{
		{"ID", job.ID},
		{"Type", job.JobType},
		{"Status", job.Status},
		{"Created", jobStamp(job.CreatedAt)},
	}
	if job.Provider != "" {
		rows = append(rows, []string{"Provider", job.Provider})
	}
	if job.StartedAt != nil {
		rows = append(rows, []string{"Started", jobStamp(*job.StartedAt)})
	}
	if job.CompletedAt != nil {
		rows = append(rows, []string{"Completed", jobStamp(*job.CompletedAt)})
	}
	if job.StartedAt != nil {
		rows = append(rows, []string{"Duration", formatDuration(job.StartedAt, job.CompletedAt)})
	}
	if job.ProjectID != "" {
		rows = append(rows, []string{"Project ID", job.ProjectID})
	}
	if job.RunnerID != "" {
		rows = append(rows, []string{"Runner ID", job.RunnerID})
	}
	if job.PlanJobID != "" {
		rows = append(rows, []string{"Plan Job ID", job.PlanJobID})
	}
	if v := verifySummary(job.ExecutionMetadata); v != "" {
		rows = append(rows, []string{"Verify", v})
	}
	if c := jobCostSummary(job.ExecutionMetadata); c != "" {
		rows = append(rows, []string{"Cost estimate", c})
	}
	if job.ErrorMessage != nil && *job.ErrorMessage != "" {
		rows = append(rows, []string{"Error", *job.ErrorMessage})
	}
	return rows
}

// verifySummary renders the elench verify gate result (attached to a job's
// execution_metadata as "verify_result") as a compact "verdict (n fail, n pass…)"
// line. Returns "" when the job carries no verify report.
func verifySummary(meta *map[string]interface{}) string {
	if meta == nil {
		return ""
	}
	raw, ok := (*meta)["verify_result"]
	if !ok {
		return ""
	}
	vr, ok := raw.(map[string]interface{})
	if !ok {
		return ""
	}
	verdict, _ := vr["verdict"].(string)
	if verdict == "" {
		return ""
	}
	var parts []string
	if s, ok := vr["summary"].(map[string]interface{}); ok {
		add := func(label, key string) {
			if n, ok := s[key].(float64); ok && n > 0 {
				parts = append(parts, fmt.Sprintf("%d %s", int(n), label))
			}
		}
		add("fail", "fail")
		add("pass", "pass")
		add("warn", "warn")
		add("n/a", "not_evaluable")
	}
	if len(parts) > 0 {
		return fmt.Sprintf("%s (%s)", verdict, strings.Join(parts, ", "))
	}
	return verdict
}

// jobCostSummary renders the Infracost breakdown a PLAN or DEPLOY job attaches to its
// execution_metadata as "cost_breakdown", as a monthly rate: "$124.56/mo (12 priced, 3 free)".
//
// This is the fix for the one line in the jobs group that was not a render at all. `--wait`
// printed `fmt.Printf("  Cost estimate: %v\n", costBreakdown)` over the decoded `any` — so the
// last thing a successful `project apply --wait` said to an operator was a Go map literal:
//
//	Cost estimate: map[currency:USD projects:[map[breakdown:map[resources:[map[...
//
// The amount comes from summary.total_monthly (a number) in preference to totalMonthlyCost (a
// decimal STRING), because the string is what Infracost printed and the number is what it meant.
// It is rendered through `packages/core/format.MonthlyRate` in Estimate style: this is a
// projection, so a sub-unit total reads `<$1/mo` rather than a rounded `$0.00/mo` that looks free.
//
// A non-object value is returned as-is after trimming. The wire shape is an object today, but a
// scalar is information a person can read, and dropping it would be a worse answer than passing
// it through.
func jobCostSummary(meta *map[string]interface{}) string {
	if meta == nil {
		return ""
	}
	raw, ok := (*meta)["cost_breakdown"]
	if !ok || raw == nil {
		return ""
	}
	cb, ok := raw.(map[string]interface{})
	if !ok {
		if s, ok := raw.(string); ok {
			return strings.TrimSpace(s)
		}
		return ""
	}

	currency, _ := cb["currency"].(string)
	if currency == "" {
		currency = "USD"
	}

	amount, ok := costMonthlyTotal(cb)
	if !ok {
		return ""
	}
	out := format.MonthlyRate(amount, format.Estimate, currency)

	if s, ok := cb["summary"].(map[string]interface{}); ok {
		var parts []string
		if n, ok := s["resources_with_cost"].(float64); ok && n > 0 {
			parts = append(parts, fmt.Sprintf("%d priced", int(n)))
		}
		if n, ok := s["resources_free"].(float64); ok && n > 0 {
			parts = append(parts, fmt.Sprintf("%d free", int(n)))
		}
		if len(parts) > 0 {
			out += " (" + strings.Join(parts, ", ") + ")"
		}
	}
	return out
}

// costMonthlyTotal pulls the monthly total out of a decoded cost_breakdown, preferring the
// numeric summary over the decimal string Infracost renders. Reports false when neither is
// present or parsable, so the caller can say nothing rather than say zero — a breakdown we
// cannot read is not a project that costs nothing.
func costMonthlyTotal(cb map[string]interface{}) (float64, bool) {
	if s, ok := cb["summary"].(map[string]interface{}); ok {
		if v, ok := s["total_monthly"].(float64); ok {
			return v, true
		}
	}
	if s, ok := cb["totalMonthlyCost"].(string); ok {
		if v, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil {
			return v, true
		}
	}
	if v, ok := cb["totalMonthlyCost"].(float64); ok {
		return v, true
	}
	return 0, false
}

func init() {
	addJobSelectorFlags(jobsGetCmd, &jobsGetSelector)
	jobsCmd.AddCommand(jobsGetCmd)
}

// jobRelatedRows are the card rows for what surrounds job self: its approval request, its re-run
// lineage, the chain it belongs to and how long runs like it usually take. Present-only, like the
// rest of the card.
func jobRelatedRows(rel *api.JobRelated, approval *api.JobApproval, self string) [][]string {
	var rows [][]string
	if approval != nil {
		line := fmt.Sprintf("%s %s, %s", approval.Operation, approval.Status, approval.ID)
		if approval.Status == "pending" {
			expires := approval.ExpiresAt
			if t, err := time.Parse(time.RFC3339Nano, expires); err == nil {
				expires = jobStamp(t)
			}
			line += ", expires " + expires
		}
		rows = append(rows, []string{"Approval", line})
	}
	if rel == nil {
		return rows
	}
	if rel.RerunOf != nil {
		rows = append(rows, []string{"Re-run of", *rel.RerunOf})
	}
	if rel.RerunAs != nil {
		rows = append(rows, []string{"Re-run as", *rel.RerunAs})
	}
	if len(rel.Chain) > 1 {
		steps := make([]string, 0, len(rel.Chain))
		for _, j := range rel.Chain {
			label := jobTypeLabels[j.JobType]
			if label == "" {
				label = j.JobType
			}
			step := fmt.Sprintf("%s %s (%s)", label, j.Status, ui.TruncID(j.ID))
			if j.ID == self {
				step = "this job: " + step
			}
			steps = append(steps, step)
		}
		rows = append(rows, []string{"Chain", strings.Join(steps, " -> ")})
	}
	if rel.TypicalSeconds != nil {
		rows = append(rows, []string{"Typical duration", fmt.Sprintf("%s over %d runs", format.Duration(time.Duration(*rel.TypicalSeconds*float64(time.Second))), rel.TypicalRuns)})
	}
	if rel.DesignSince != nil && rel.DesignSince.Writes > 0 {
		rows = append(rows, []string{"Design changed since", fmt.Sprintf("%d writes; a re-plan picks them up", rel.DesignSince.Writes)})
	}
	return rows
}
