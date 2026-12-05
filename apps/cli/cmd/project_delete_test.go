// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// `alethia project delete` (#8877) over a scripted client. Who waits for a person is the control
// plane's decision; what is pinned here is what the command does with each answer: a blocked delete
// exits 7 with the list and sends nothing, a person's delete is confirmed by the typed org/project and
// sent once, and an approval_required answer exits 9 under --no-wait or agent mode and otherwise waits
// for the decision and sends the SAME delete again.

// scriptedProjectDelete is a projectDeleteClient whose delete answers `answers` in turn.
type scriptedProjectDelete struct {
	previewErr error
	noRef      bool
	answers    []*api.ProjectDeleteResponse
	reads      []string
	previews   int
	deletes    []api.ProjectDeleteRequest
	polls      int
}

func (s *scriptedProjectDelete) RequestApproval(string, string, string) (*api.ApprovalResponse, error) {
	return nil, errors.New("a project delete never requests an approval through the plan flow")
}

func (s *scriptedProjectDelete) GetApproval(string) (*api.ApprovalResponse, error) {
	status := api.ApprovalStatusApproved
	if len(s.reads) > 0 {
		status = s.reads[min(s.polls, len(s.reads)-1)]
	}
	s.polls++
	return &api.ApprovalResponse{Approval: projectDeleteTestApproval(status)}, nil
}

func (s *scriptedProjectDelete) PreviewProjectDelete(string) (*api.ProjectDeletePreview, error) {
	s.previews++
	if s.previewErr != nil {
		return nil, s.previewErr
	}
	ref := "acme/shop"
	if s.noRef {
		ref = ""
	}
	return &api.ProjectDeletePreview{ProjectID: "p1", ProjectName: "shop", Ref: ref}, nil
}

func (s *scriptedProjectDelete) DeleteProject(_ string, body api.ProjectDeleteRequest) (*api.ProjectDeleteResponse, error) {
	s.deletes = append(s.deletes, body)
	return s.answers[min(len(s.deletes)-1, len(s.answers)-1)], nil
}

// projectDeleteTestApproval is a project-delete approval in `status`: it names no environment and no job.
func projectDeleteTestApproval(status string) api.Approval {
	return api.Approval{
		ID: testApprovalID, Status: status, Operation: api.ApprovalOperationDeleteProject, ProjectID: "p1",
		DigestPrefix: "bbbbbbbb", ExpiresAt: "2026-12-05T12:00:00Z",
	}
}

// projectDeleted is the answer of a delete that happened.
func projectDeleted(approvalID *string) *api.ProjectDeleteResponse {
	return &api.ProjectDeleteResponse{Status: api.ProjectDeleteStatusDeleted, ProjectID: "p1", ProjectName: "shop", ApprovalID: approvalID}
}

// projectDeleteWaits is the answer of a delete that waits for a person.
func projectDeleteWaits() *api.ProjectDeleteResponse {
	a := projectDeleteTestApproval(api.ApprovalStatusPending)
	return &api.ProjectDeleteResponse{
		Status: api.ProjectDeleteStatusApprovalRequired, Approval: &a,
		ApprovePath: "/acme/~/approvals?selected=" + testApprovalID,
	}
}

// projectDeleteOpts are the options of a scripted, non-interactive delete.
func projectDeleteOpts() projectDeleteOptions {
	return projectDeleteOptions{Project: "shop", Yes: true}
}

func TestProjectDelete_ABlockedDeleteExitsSevenWithTheListAndSendsNothing(t *testing.T) {
	c := &scriptedProjectDelete{previewErr: blockedProjectDelete()}
	p, _ := approvalTestPrinter(Mode{})

	err := deleteProject(context.Background(), p, c, projectDeleteOpts())
	e := clierr.From(err)
	if e.Code != clierr.CodeDeleteBlocked || e.Exit != 7 {
		t.Fatalf("code %q exit %d (%v), want delete_blocked exit 7", e.Code, e.Exit, err)
	}
	if len(e.Blockers) != 1 || e.Blockers[0].Ref != "shop/prod" {
		t.Errorf("the blocker list was not carried: %+v", e.Blockers)
	}
	if len(c.deletes) != 0 {
		t.Errorf("a blocked delete was sent: %+v", c.deletes)
	}
}

// blockedProjectDelete is the 409 the delete route answers while an environment still runs.
func blockedProjectDelete() *api.APIError {
	str := func(s string) *string { return &s }
	n := 47
	return &api.APIError{
		StatusCode: http.StatusConflict, Code: "delete_blocked",
		Message: "shop/prod blocks deleting this project. Destroy or release it first.",
		Blockers: []api.DeleteBlocker{{
			Kind: "environment", Ref: "shop/prod", ProjectID: str("p1"), ProjectName: str("shop"),
			EnvironmentID: str("e1"), EnvironmentName: str("prod"), Status: str("ACTIVE"), Resources: &n,
			Resolve: []string{"destroy", "release"}, Facts: "47 resources",
			Reason: "This environment is running in your cloud.",
		}},
	}
}

func TestProjectDelete_APersonsDeleteIsSentOnceWithTheTypedReference(t *testing.T) {
	c := &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleted(nil)}}
	p, out := approvalTestPrinter(Mode{})
	o := projectDeleteOpts()
	o.Reason = "  moved to another org  "

	if err := deleteProject(context.Background(), p, c, o); err != nil {
		t.Fatalf("delete: %v", err)
	}
	want := api.ProjectDeleteRequest{Confirm: "acme/shop", Reason: "moved to another org"}
	if len(c.deletes) != 1 || c.deletes[0] != want {
		t.Fatalf("deletes sent = %+v, want exactly %+v", c.deletes, want)
	}
	if !strings.Contains(out.String(), "Deleted acme/shop") {
		t.Errorf("the result does not say what was deleted:\n%s", out)
	}
}

func TestProjectDelete_OnATerminalAsksForTheTypedReference(t *testing.T) {
	clustersSetNoInput(t, false)
	asked := answerLines(t, "acme/shop")
	c := &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleted(nil)}}
	p, _ := approvalTestPrinter(Mode{})
	o := projectDeleteOpts()
	o.Yes = false

	if err := deleteProject(context.Background(), p, c, o); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if len(*asked) != 1 || !strings.Contains((*asked)[0], "acme/shop") || len(c.deletes) != 1 {
		t.Fatalf("asked %v, sent %+v", *asked, c.deletes)
	}
}

func TestProjectDelete_AWrongTypedReferenceDeletesNothing(t *testing.T) {
	clustersSetNoInput(t, false)
	answerLines(t, "shop")
	c := &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleted(nil)}}
	p, out := approvalTestPrinter(Mode{})
	o := projectDeleteOpts()
	o.Yes = false

	if err := deleteProject(context.Background(), p, c, o); err != nil {
		t.Fatalf("a cancelled delete is not an error: %v", err)
	}
	if len(c.deletes) != 0 || !strings.Contains(out.String(), "nothing was deleted") {
		t.Fatalf("sent %d delete(s); output:\n%s", len(c.deletes), out)
	}
}

func TestProjectDelete_WithoutYesAndNoPromptsNothingIsSent(t *testing.T) {
	clustersSetNoInput(t, true)
	c := &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleted(nil)}}
	p, _ := approvalTestPrinter(Mode{NoInput: true})
	o := projectDeleteOpts()
	o.Yes = false

	err := deleteProject(context.Background(), p, c, o)
	if code := clierr.From(err).Code; code != clierr.CodeConfirmationRequired {
		t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeConfirmationRequired)
	}
	if c.previews != 0 || len(c.deletes) != 0 {
		t.Errorf("previewed %d and deleted %d time(s) before refusing", c.previews, len(c.deletes))
	}
}

func TestProjectDelete_ApprovalRequiredExitsNineUnderNoWaitAndAgentMode(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mode   Mode
		noWait bool
	}{
		{"--no-wait", Mode{}, true},
		{"agent mode", Mode{Agent: true, NoInput: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleteWaits()}}
			p, out := approvalTestPrinter(tc.mode)
			o := projectDeleteOpts()
			o.NoWait = tc.noWait

			err := deleteProject(context.Background(), p, c, o)
			e := clierr.From(err)
			if e.Code != clierr.CodeApprovalRequired || e.Exit != 9 {
				t.Fatalf("code %q exit %d (%v), want %q exit 9", e.Code, e.Exit, err, clierr.CodeApprovalRequired)
			}
			if len(c.deletes) != 1 || c.polls != 0 {
				t.Errorf("sent %d delete(s) and polled %d time(s); want one delete and no wait", len(c.deletes), c.polls)
			}
			if !strings.Contains(out.String(), "bbbbbbbb") || !strings.Contains(err.Error(), "nothing was deleted") {
				t.Errorf("the page and the digest prefix must be printed, and the error must say nothing was deleted:\n%s\n%v", out, err)
			}
		})
	}
}

func TestProjectDelete_WaitsForThePersonThenSendsTheSameDeleteAgain(t *testing.T) {
	fastApprovalPolls(t)
	id := testApprovalID
	c := &scriptedProjectDelete{
		answers: []*api.ProjectDeleteResponse{projectDeleteWaits(), projectDeleted(&id)},
		reads:   []string{api.ApprovalStatusPending, api.ApprovalStatusApproved},
	}
	p, out := approvalTestPrinter(Mode{})

	if err := deleteProject(context.Background(), p, c, projectDeleteOpts()); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if len(c.deletes) != 2 || c.deletes[0] != c.deletes[1] {
		t.Fatalf("want the same delete sent twice (before and after the approval), got %+v", c.deletes)
	}
	if c.polls < 2 || !strings.Contains(out.String(), "Deleted acme/shop") {
		t.Errorf("polled %d time(s); output:\n%s", c.polls, out)
	}
}

func TestProjectDelete_ARejectedApprovalDeletesNothing(t *testing.T) {
	fastApprovalPolls(t)
	c := &scriptedProjectDelete{
		answers: []*api.ProjectDeleteResponse{projectDeleteWaits()},
		reads:   []string{api.ApprovalStatusRejected},
	}
	p, _ := approvalTestPrinter(Mode{})

	err := deleteProject(context.Background(), p, c, projectDeleteOpts())
	if code := clierr.From(err).Code; code != clierr.CodeApprovalRejected {
		t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeApprovalRejected)
	}
	if len(c.deletes) != 1 {
		t.Errorf("a rejected approval must not be followed by a second delete; sent %d", len(c.deletes))
	}
}

func TestProjectDelete_AnswersThatCannotBeTrustedAreRefused(t *testing.T) {
	fastApprovalPolls(t)
	for _, tc := range []struct {
		name string
		c    *scriptedProjectDelete
		code string
	}{
		{"a preview with no reference to confirm", &scriptedProjectDelete{noRef: true}, clierr.CodeInternal},
		{"an answer that is neither outcome", &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{{Status: "queued"}}}, clierr.CodeInternal},
		{"approval_required with no approval", &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{{Status: api.ProjectDeleteStatusApprovalRequired}}}, clierr.CodeInternal},
		{"approved, then answered approval_required again", &scriptedProjectDelete{answers: []*api.ProjectDeleteResponse{projectDeleteWaits(), projectDeleteWaits()}}, clierr.CodeApprovalInvalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _ := approvalTestPrinter(Mode{})
			err := deleteProject(context.Background(), p, tc.c, projectDeleteOpts())
			if code := clierr.From(err).Code; code != tc.code {
				t.Fatalf("code = %q (%v), want %q", code, err, tc.code)
			}
		})
	}
}
