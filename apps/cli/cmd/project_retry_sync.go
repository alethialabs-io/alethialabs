// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"context"
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// projectRetrySyncLong is the help of `project retry-sync`.
const projectRetrySyncLong = `Run a git-managed project's last failed sync again.

After a pull request merges into the design branch, Alethia syncs the merged alethia.yaml into the
project. When that sync fails, the project keeps its last synced design until the sync is run
again. retry-sync runs the sync of the same merge commit again. It does the same for the first
sync of a switch to git (alethia project update --manage-in git).

Nothing is queued when the last merge is already synced. While a retry of that merge is running, a
second one returns the same job instead of queueing another. It needs edit on the project.

--wait follows the sync job to its end. The job plans the merged file; whether the sync then wrote
the project is on the "Alethia sync" check of the merge commit.

Omit the project on a terminal and you pick it from a list. --dry-run checks the input and prints
the request without sending it.`

// projectRetrySyncWait holds --wait and --timeout of `project retry-sync`.
var projectRetrySyncWait waitFlags

// syncJobType is the job type a sync queues: the DESIGN_FILE plan of the merged file.
const syncJobType = "DESIGN_FILE"

var projectRetrySyncCmd = &cobra.Command{
	Use:   "retry-sync [name]",
	Short: "Run a git-managed project's last failed sync again",
	Long:  projectRetrySyncLong,
	Args:  cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProjectRetrySyncCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// runProjectRetrySyncCmd is the command body: resolve the project, then retry its sync.
func runProjectRetrySyncCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := projectUpdateRef(cmd, args, func() (string, error) { return promptProjectRef(token) })
	if err != nil {
		return err
	}
	if err := runProjectRetrySync(context.Background(), api.NewClient(token), printerFor(cmd), project, projectRetrySyncWait, cmdmeta.DryRunRequested(cmd)); err != nil {
		return fmt.Errorf("failed to retry the sync: %w", err)
	}
	return nil
}

// shortSHA is the first seven characters of a commit id, as people read them.
func shortSHA(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

// runProjectRetrySync retries the project's last failed sync and reports the job, following it to
// its end with --wait. On a dry run nothing is sent and the result carries the request.
func runProjectRetrySync(ctx context.Context, c apiClient, p *Printer, project string, wait waitFlags, dryRun bool) error {
	if dryRun {
		return p.Result(MutationResult{
			ID: project, Kind: "project", Action: ResultQueued, DryRun: true,
			Object: map[string]map[string]string{"request": {"project": project}},
		}, func(w io.Writer) {
			fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Would run the last failed sync of %s again. Nothing was sent.", project)))
		})
	}
	retry, err := c.RetryProjectSync(project)
	if err != nil {
		return err
	}
	action := ResultQueued
	if !retry.Created {
		action = ResultUnchanged
	}
	if wait.Wait {
		if _, err := awaitJob(ctx, c, retry.JobID, wait.options(syncJobType, p)); err != nil {
			return err
		}
	}
	return p.Result(MutationResult{
		ID: project, Kind: "project", Action: action,
		Job:    &JobRef{ID: retry.JobID, Type: syncJobType},
		Object: retry,
	}, func(w io.Writer) {
		if retry.Created {
			fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Syncing merge %s (pull request #%d) into %s again: job %s",
				shortSHA(retry.MergeSHA), retry.PullRequestNumber, project, retry.JobID)))
			return
		}
		fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("A sync of merge %s (pull request #%d) is already running for %s: job %s",
			shortSHA(retry.MergeSHA), retry.PullRequestNumber, project, retry.JobID)))
	})
}

func init() {
	addDryRunFlag(projectRetrySyncCmd)
	addWaitFlags(projectRetrySyncCmd, &projectRetrySyncWait, false)
	projectRetrySyncCmd.Flags().String("project", "", "Project whose sync to retry, by name or id (the same as the argument; asked for on a terminal when omitted)")
	projectCmd.AddCommand(projectRetrySyncCmd)
}
