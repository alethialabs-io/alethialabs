// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// `alethia project delete` (#8877): delete a project record. It destroys nothing in the cloud, so the
// control plane refuses it while anything blocks it (delete_blocked, exit 7, with the blocker list the
// console's dialog shows). When nothing does, the command asks for the project's `org/project` typed
// out, then deletes.
//
// WHO WAITS is the control plane's decision, by the same rules as `project env release`
// (lib/approvals/policy.ts, founder ruling 2026-12-05): a person's own device login deletes at once.
// A service token, or a request `alethia mcp` makes for an agent, is answered `approval_required`
// with a pending approval; the command prints the console page, waits for a person to decide (unless
// --no-wait or agent mode, which exit 9), and sends the same delete again once it is approved.

// projectDeleteLong is the help of `project delete`.
const projectDeleteLong = `Delete a project: its record, its environments and their settings. It destroys nothing in your cloud, and it cannot be undone.

Because nothing is destroyed, a project is deleted only when nothing in it still runs: an
environment that is live, in flight, or failed with resources left in its state blocks it, and so
does a runner it deployed. The command then exits 7 and lists each blocker with what resolves it:
"alethia project destroy" tears an environment down, "alethia project env release" hands it over
and leaves it running.

When nothing blocks it, you type the project's reference (org/project) to confirm; --yes confirms
in a script. Deleting needs the Destroy permission on the project.

Your own login deletes at once. A service token, or an agent working through "alethia mcp", needs a
person's approval: the command prints the console page where a person approves it and waits for the
decision, then deletes. --no-wait (and agent mode) prints the page and exits 9 instead; run the same
command again once it is approved. Omit the project on a terminal and you pick it from a list.`

var (
	projectDeleteReason  string
	projectDeleteYes     bool
	projectDeleteNoWait  bool
	projectDeleteTimeout time.Duration
)

// projectDeleteClient is what `project delete` asks the control plane.
type projectDeleteClient interface {
	approvalClient
	PreviewProjectDelete(project string) (*api.ProjectDeletePreview, error)
	DeleteProject(project string, body api.ProjectDeleteRequest) (*api.ProjectDeleteResponse, error)
}

// projectDeleteOptions are the answers a project delete runs with.
type projectDeleteOptions struct {
	Project string
	Reason  string
	Yes     bool
	NoWait  bool
	Timeout time.Duration
}

var projectDeleteCmd = &cobra.Command{
	Use:   "delete [project]",
	Short: "Delete a project; refused while anything in it still runs",
	Long:  projectDeleteLong,
	Args:  cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProjectDeleteCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// runProjectDeleteCmd resolves the project, asking for it on a terminal, then deletes it.
func runProjectDeleteCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := projectUpdateRef(cmd, args, func() (string, error) { return promptProjectRef(token) })
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	return deleteProject(ctx, printerFor(cmd), api.NewClient(token), projectDeleteOptions{
		Project: project,
		Reason:  projectDeleteReason,
		Yes:     projectDeleteYes,
		NoWait:  projectDeleteNoWait,
		Timeout: projectDeleteTimeout,
	})
}

// deleteProject reads what the delete would confirm (a blocked delete stops here, exit 7), confirms,
// and deletes, waiting for a person's approval when the control plane asks for one.
func deleteProject(ctx context.Context, p *Printer, c projectDeleteClient, o projectDeleteOptions) error {
	// What nobody can be asked for is refused before anything is sent.
	if !o.Yes && !canPromptForm() {
		return errConfirmRequiresYes
	}
	preview, err := c.PreviewProjectDelete(o.Project)
	if err != nil {
		return err
	}
	ref := preview.Ref
	if ref == "" {
		return refusal(clierr.CodeInternal, "", "the control plane did not name the project's org/project reference, so the delete cannot be confirmed")
	}
	if !o.Yes {
		typed, err := askLine("Delete "+ref+"?",
			fmt.Sprintf("Its record, its environments and their settings are deleted. Nothing in your cloud is destroyed, and this cannot be undone.\nType %s to confirm.", ref))
		if err != nil {
			return err
		}
		if strings.TrimSpace(typed) != ref {
			p.Note("Cancelled: the reference was not typed, so nothing was deleted.")
			return nil
		}
	}

	body := api.ProjectDeleteRequest{Confirm: ref, Reason: strings.TrimSpace(o.Reason)}
	resp, err := c.DeleteProject(o.Project, body)
	if err != nil {
		return err
	}
	if resp.Status == api.ProjectDeleteStatusApprovalRequired {
		if resp, err = deleteAfterApproval(ctx, p, c, o, ref, body, resp); err != nil {
			return err
		}
	}
	if resp.Status != api.ProjectDeleteStatusDeleted {
		return refusal(clierr.CodeInternal, "", "the control plane answered the delete with %q", resp.Status)
	}
	return p.Result(MutationResult{ID: preview.ProjectID, Kind: "project", Action: ResultDeleted, Object: resp}, func(w io.Writer) {
		fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Deleted %s.", ref)))
	})
}

// deleteAfterApproval handles an `approval_required` answer: it prints where a person approves the
// delete, and either stops there (exit 9) or waits for the decision and sends the delete again.
func deleteAfterApproval(
	ctx context.Context,
	p *Printer,
	c projectDeleteClient,
	o projectDeleteOptions,
	ref string,
	body api.ProjectDeleteRequest,
	resp *api.ProjectDeleteResponse,
) (*api.ProjectDeleteResponse, error) {
	if resp.Approval == nil {
		return nil, refusal(clierr.CodeInternal, "", "the control plane asked for an approval and named none")
	}
	a := *resp.Approval
	page := approvalPageURL(resp.ApprovePath, a.ID)
	p.Warn(fmt.Sprintf("Deleting %s needs a person's approval. Approve it at %s — the page must show a digest starting %s.",
		ref, page, a.DigestPrefix))
	if o.NoWait || p.Mode.Agent {
		e := clierr.New(clierr.CodeApprovalRequired, fmt.Sprintf(
			"approval %s is waiting for a person to approve it at %s; nothing was deleted", a.ID, page))
		e.Hint = fmt.Sprintf("open %s, check the digest starts %s and approve it, then run %s", page, a.DigestPrefix,
			replayLine("alethia", "project", "delete", o.Project, "--yes"))
		e.Operation = approvalOp(a.ID)
		return nil, e
	}
	if _, err := awaitApprovalDecision(ctx, p, c, a, page, o.Timeout); err != nil {
		return nil, err
	}
	again, err := c.DeleteProject(o.Project, body)
	if err != nil {
		return nil, err
	}
	if again.Status != api.ProjectDeleteStatusDeleted {
		return nil, refusal(clierr.CodeApprovalInvalid, "run the command again to ask for a new approval",
			"approval %s was approved, but the delete was answered %q; nothing was deleted", a.ID, again.Status)
	}
	return again, nil
}

func init() {
	projectDeleteCmd.Flags().String("project", "", "Project to delete, by name or id (the same as the argument; asked for on a terminal when omitted)")
	projectDeleteCmd.Flags().StringVar(&projectDeleteReason, "reason", "", "Why, shown to the person who approves a request that needs approval")
	projectDeleteCmd.Flags().BoolVarP(&projectDeleteYes, "yes", "y", false, "Skip typing org/project to confirm (required with --no-input)")
	projectDeleteCmd.Flags().BoolVar(&projectDeleteNoWait, "no-wait", false, "When a person's approval is needed, print where to give it and exit 9 instead of waiting")
	projectDeleteCmd.Flags().DurationVar(&projectDeleteTimeout, "timeout", 0, "How long to wait for a person's approval (0 waits until it is decided or expires)")
	projectCmd.AddCommand(projectDeleteCmd)
}
