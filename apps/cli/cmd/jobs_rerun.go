// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/spf13/cobra"
)

var jobsRerunSelector jobSelector

var jobsRerunCmd = &cobra.Command{
	Use:   "rerun [job_id]",
	Short: "Run a failed or cancelled job again",
	Long: `Run one job again, as Re-plan on the console's Jobs page does.

A plan is planned again against the same project and environment, with the project's current
design, and the new plan is recorded as a re-run of the old one (` + "`jobs get`" + ` shows it as
"Re-run as"). Planning changes nothing in the cloud.

A deploy is not run again: a deploy applies a current reviewed plan, so the command says to plan
again and exits 7. A destroy is refused the same way; start it from the environment. Nothing here
applies, approves or destroys.

The id is optional, the same as ` + "`jobs get`" + `. Without an explicit ` + "`--status`" + `, ` + "`--latest`" + ` and the
picker consider only failed and cancelled jobs, and the job it resolved is named on stderr before
it is run again. ` + "`--dry-run`" + ` names the job and runs nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		apiClient := api.NewClient(token)
		ref, err := resolveJobIn(apiClient, args, jobsRerunSelector, rerunnableJobScope)
		if err != nil {
			fail(err)
		}
		announceResolvedJob(ref, "Re-running")
		dryRun := cmdmeta.DryRunRequested(cmd)

		var result MutationResult
		runSpinner("Queueing the re-run...", func() {
			result, err = runJobRerun(apiClient, ref.ID, dryRun)
		})
		if err != nil {
			fail(err)
		}
		if err := printerFor(cmd).Result(result, func(w io.Writer) {
			if result.DryRun {
				ui.MutedTo(w, fmt.Sprintf("Dry run: job %s would be run again. Nothing was queued.", ref.ID))
				return
			}
			ui.SuccessTo(w, fmt.Sprintf("Job %s queued to re-run %s", result.ID, ref.ID))
			ui.MutedTo(w, "Follow it with: alethia jobs logs "+result.ID+" --follow")
		}); err != nil {
			fail(err)
		}
	},
}

// rerunnableJobScope is what `--latest` and the picker consider without an explicit `--status`: the
// jobs the Jobs page offers Re-plan on. The server decides what may actually run again; an explicit
// id or `--status` reaches it unchanged.
var rerunnableJobScope = jobScope{
	Field: jobSelectorFieldByFlag("status"),
	Values: []string{
		string(types.JobStatusFailed),
		string(types.JobStatusCancelled),
	},
	Noun: "failed or cancelled job",
}

// jobReRunner is the one call `jobs rerun` makes, so the command body runs against a fake.
type jobReRunner interface {
	RerunJob(jobID string) (*api.JobRerun, error)
}

// runJobRerun runs one job again and returns the mutation result: the NEW job, created. With dryRun
// nothing is sent, and the result names the job that would be run again.
func runJobRerun(client jobReRunner, jobID string, dryRun bool) (MutationResult, error) {
	if dryRun {
		return MutationResult{ID: jobID, Kind: "job", Action: ResultUnchanged, DryRun: true}, nil
	}
	out, err := client.RerunJob(jobID)
	if err != nil {
		return MutationResult{}, jobRerunError(err, jobID)
	}
	return MutationResult{
		ID:     out.ID,
		Kind:   "job",
		Action: ResultCreated,
		Object: map[string]string{"id": out.ID, "rerun_of": jobID},
	}, nil
}

// jobRerunError classifies a refused re-run and names the next step. A deploy or destroy that will
// not run again comes back as a conflict carrying the server's own sentence (plan again, or start
// from the environment); the hint points at the job, which says which it was.
func jobRerunError(err error, jobID string) error {
	e := *clierr.From(fmt.Errorf("failed to re-run job %s: %w", jobID, err))
	switch {
	case e.Class == clierr.ClassConflict && e.Hint == "":
		e.Hint = "alethia jobs get " + jobID
	case e.Class == clierr.ClassNotFound && e.Hint == "":
		e.Hint = "alethia jobs list --status FAILED"
	}
	return &e
}

func init() {
	jobsRerunCmd.Flags().Bool(cmdmeta.DryRunFlag, false,
		"Resolve the job and report which one would be run again, without running it")
	addJobSelectorFlags(jobsRerunCmd, &jobsRerunSelector)
	jobsCmd.AddCommand(jobsRerunCmd)
}
