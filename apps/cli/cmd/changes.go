// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/spf13/cobra"
)

// `alethia changes open-pr` — a git-managed project's staged changes, proposed as a pull request
// (#8481).
//
// The route behind it runs the board's own writer (apps/console/lib/git/change-pr, through
// request.ts → startChangePullRequest), behind the PDP's project `edit`: the same staged rows become
// the same pull request whether a person clicks "Open pull request" on the board, an agent calls the
// MCP tool `open_change_pull_request`, or this runs. So a refusal printed here — nothing staged, the
// project never synced, a component conflict — is the board's refusal, in the board's words, with the
// control plane's own next step as the hint.
//
// The request carries the CLI's marker (`openedVia: "cli"`), the seam agent labelling (#8482) reads.

// changesKindPullRequest is the `kind` of an open-pr result.
const changesKindPullRequest = "change_pull_request"

var changesCmd = &cobra.Command{
	Use:   "changes",
	Short: "Propose a git-managed project's staged changes as a pull request",
	Long: `In a git-managed project the design lives in a repository, in alethia.yaml. Changes staged on
the board are not applied there: they are proposed as a pull request against that file, and the
sync after a person merges it records them.`,
}

var changesOpenPRCmd = &cobra.Command{
	Use:   "open-pr",
	Short: "Open a pull request from a project's staged changes",
	Args:  cobra.NoArgs,
	Long: `Renders every change staged in a git-managed project into its design file and opens a pull
request against it, or updates the change pull request already open. It applies nothing and changes
no component: you review and merge the pull request, and the sync after the merge records it.

The file is rendered by a job. The first run reports the job and the branch; the pull request opens
when the job ends. Run the command again with nothing staged since and it prints the pull request.

It is refused, with the reason and the next step, when the project is not git-managed, has not
synced its file yet, has nothing staged, or when the open pull request conflicts with the file.

Name the project with --project; omit it on a terminal and you are asked which. With nobody to
ask, it is required (exit 9). --dry-run names the project and sends nothing.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runChangesOpenPRCmd(cmd); err != nil {
			fail(err)
		}
	},
}

// changePullRequestOpener is the one call `changes open-pr` makes, so the command body runs against
// a fake.
type changePullRequestOpener interface {
	OpenChangePullRequest(project string) (*api.ChangePullRequest, error)
}

// runChangesOpenPRCmd is `changes open-pr` from the command line to the printed result.
func runChangesOpenPRCmd(cmd *cobra.Command) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	p := resultPrinter(cmd)
	project, err := byoProject(cmd, token, interactiveTable(cmd))
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	if cmdmeta.DryRunRequested(cmd) {
		return runChangesOpenPR(client, p, project, true)
	}
	var runErr error
	runSpinner("Opening the change pull request...", func() {
		runErr = runChangesOpenPR(client, p, project, false)
	})
	return runErr
}

// changePullRequestRequest is the request open-pr sends, as a dry run reports it.
type changePullRequestRequest struct {
	Project string `json:"project"`
}

// runChangesOpenPR opens (or brings up to date) the change pull request of project, or with dryRun
// reports that it would.
func runChangesOpenPR(c changePullRequestOpener, p *Printer, project string, dryRun bool) error {
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: project, Kind: changesKindPullRequest, Action: ResultQueued,
			Object: plannedRequest{Request: changePullRequestRequest{Project: project}},
		}, "Would open a pull request from the staged changes of project "+project)
	}
	got, err := c.OpenChangePullRequest(project)
	if err != nil {
		return notFoundHint(err, "alethia project list")
	}
	if got == nil {
		return errNoRecord("change pull request")
	}
	result := changePullRequestResult(got)
	return p.Result(result, func(w io.Writer) { renderChangePullRequest(w, got) })
}

// changePullRequestResult is the mutation result of an answered open-pr: the render job it queued
// (or answered with), queued when this call created it and unchanged when it did not.
func changePullRequestResult(got *api.ChangePullRequest) MutationResult {
	action := ResultUnchanged
	if got.Created {
		action = ResultQueued
	}
	return MutationResult{
		ID: got.ProjectID, Kind: changesKindPullRequest, Action: action,
		Job:    &JobRef{ID: got.JobID, Type: string(types.JobTypeDesignFile)},
		Object: got,
	}
}

// renderChangePullRequest is the person's reading of an answered open-pr.
func renderChangePullRequest(w io.Writer, got *api.ChangePullRequest) {
	if got.State == api.ChangePullRequestOpened && got.PullRequest != nil {
		fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Change pull request #%d is open: %s", got.PullRequest.Number, got.PullRequest.URL)))
		if got.PullRequest.Conflict != "" && got.PullRequest.Conflict != "none" {
			fmt.Fprintln(w, ui.MutedStyle.Render("It needs attention ("+got.PullRequest.Conflict+"); the pull request says why."))
		}
		return
	}
	if got.Created {
		fmt.Fprintln(w, ui.FormatSuccess("Rendering the staged changes into the design file (job "+got.JobID+")"))
	} else {
		fmt.Fprintln(w, ui.FormatSuccess("The staged changes are already rendering (job "+got.JobID+")"))
	}
	fmt.Fprintln(w, ui.MutedStyle.Render("The pull request opens from branch "+got.Branch+" when the job ends. "+
		"Follow it with `alethia jobs get "+got.JobID+"`, then run `alethia changes open-pr` again to see it."))
}

func init() {
	changesCmd.PersistentFlags().StringP("project", "p", "",
		"The project, by name or id; omit it on a terminal and you are asked")
	changesOpenPRCmd.Flags().Bool(cmdmeta.DryRunFlag, false,
		"Name the project whose staged changes would be proposed, and send nothing")
	changesCmd.AddCommand(changesOpenPRCmd)
	rootCmd.AddCommand(changesCmd)
}
