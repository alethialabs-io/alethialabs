// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// `alethia approvals list|get`: the console's approvals list and decision sheet, read from the
// terminal. Read-only — the group has no command that decides a request.

// fakeApprovals answers the approval reads from fixed pages and records what was asked.
type fakeApprovals struct {
	pages   []*api.ApprovalsPage
	listErr error
	asked   []api.ListApprovalsParams
	detail  *api.ApprovalRequestDetail
	getErr  error
	gotID   string
}

func (f *fakeApprovals) ListApprovals(p api.ListApprovalsParams) (*api.ApprovalsPage, error) {
	f.asked = append(f.asked, p)
	if f.listErr != nil {
		return nil, f.listErr
	}
	if len(f.asked) > len(f.pages) {
		return &api.ApprovalsPage{Approvals: []api.ApprovalRequest{}}, nil
	}
	return f.pages[len(f.asked)-1], nil
}

func (f *fakeApprovals) GetApprovalRequest(id string) (*api.ApprovalRequestDetail, error) {
	f.gotID = id
	return f.detail, f.getErr
}

// approvalRequest is one waiting deploy request on web/production.
func approvalRequest(id string) api.ApprovalRequest {
	return api.ApprovalRequest{
		ID: id, Status: api.ApprovalStatusPending, Operation: "deploy", ProjectID: "p-1", ProjectName: "web",
		EnvironmentID: strPtr("e-1"), EnvironmentName: strPtr("production"), PlanJobID: strPtr("j-1"),
		DigestPrefix: "a1b2c3d4", RequesterUserID: "u-1", RequesterName: strPtr("Ada"),
		RequesterCredential: "agent_oauth", RequesterCredentialName: strPtr("Claude Code"),
		CreatedAt: "2026-12-26T10:00:00.000Z", ExpiresAt: "2026-12-26T11:00:00.000Z",
		ApprovePath: "/acme/~/approvals?selected=" + id,
	}
}

func TestApprovals_TheGroupOnlyReads(t *testing.T) {
	var names []string
	for _, c := range approvalsCmd.Commands() {
		names = append(names, c.Name())
	}
	slices.Sort(names)
	if !slices.Equal(names, []string{"get", "list"}) {
		t.Errorf("alethia approvals has %v; it must only list and get — a person decides a request in the console", names)
	}
}

func TestApprovalsGet_TakesAtMostOneID(t *testing.T) {
	for n, want := range map[int]bool{0: true, 1: true, 2: false} {
		args := make([]string, n)
		if err := approvalsGetCmd.Args(approvalsGetCmd, args); (err == nil) != want {
			t.Errorf("%d args: %v", n, err)
		}
	}
	if err := approvalsListCmd.Args(approvalsListCmd, []string{"x"}); err == nil {
		t.Error("approvals list takes no argument")
	}
}

func TestApprovalsList_StatusDefaultsToWaitingAndEveryClearsIt(t *testing.T) {
	resetFlagsAroundTest(t)
	got, err := approvalsStatusFilter(approvalsListCmd, approvalsListStatus)
	if err != nil || !slices.Equal(got, []string{"pending"}) {
		t.Fatalf("no --status: %v, %v; want the page's default view, pending", got, err)
	}
	if err := approvalsListCmd.Flags().Set("status", "every"); err != nil {
		t.Fatal(err)
	}
	if got, err := approvalsStatusFilter(approvalsListCmd, approvalsListStatus); err != nil || len(got) != 0 {
		t.Errorf("--status every: %v, %v; want no status filter", got, err)
	}
	// A string-slice flag APPENDS on a second Set, so start from the pristine tree.
	resetAllFlags()
	if err := approvalsListCmd.Flags().Set("status", "Approved,consumed"); err != nil {
		t.Fatal(err)
	}
	if got, err := approvalsStatusFilter(approvalsListCmd, approvalsListStatus); err != nil || !slices.Equal(got, []string{"approved", "consumed"}) {
		t.Errorf("--status Approved,consumed: %v, %v", got, err)
	}
}

func TestApprovalsList_RefusesAValueOutsideTheClosedSet(t *testing.T) {
	for _, c := range []struct{ flag, value string }{{"status", "pendng"}, {"operation", "approve"}, {"credential", "password"}} {
		allowed := map[string][]string{"status": approvalStatuses, "operation": approvalOperations, "credential": approvalCredentials}[c.flag]
		_, err := closedValues(c.flag, []string{c.value}, allowed)
		if err == nil || clierr.From(err).Code != clierr.CodeInvalidFlag || !strings.Contains(err.Error(), c.flag) {
			t.Errorf("--%s %s: %v; want invalid_flag naming the flag", c.flag, c.value, err)
		}
	}
}

func TestApprovalsList_OnePageThenEveryPageWithAll(t *testing.T) {
	next := "cursor-2"
	f := &fakeApprovals{pages: []*api.ApprovalsPage{
		{Approvals: []api.ApprovalRequest{approvalRequest("a-1")}, NextCursor: &next},
		{Approvals: []api.ApprovalRequest{approvalRequest("a-2")}},
	}}
	q := approvalsListQuery{Params: api.ListApprovalsParams{Status: []string{"pending"}, Limit: 1}}
	one, err := runApprovalsList(f, q)
	if err != nil || len(one.Approvals) != 1 || one.NextCursor == nil || *one.NextCursor != next {
		t.Fatalf("one page: %+v, %v", one, err)
	}
	if !strings.HasSuffix(one.Approvals[0].ApproveURL, "/acme/~/approvals?selected=a-1") {
		t.Errorf("approve_url = %q", one.Approvals[0].ApproveURL)
	}

	f = &fakeApprovals{pages: f.pages}
	q.All = true
	all, err := runApprovalsList(f, q)
	if err != nil || len(all.Approvals) != 2 || all.NextCursor != nil {
		t.Fatalf("--all: %+v, %v", all, err)
	}
	if len(f.asked) != 2 || f.asked[1].Cursor != next || !slices.Equal(f.asked[1].Status, []string{"pending"}) {
		t.Errorf("the walk asked %+v; want the second page by its cursor, with the same filters", f.asked)
	}
}

func TestApprovalsList_PrintsTableJSONAndTheNextCursorOnStderr(t *testing.T) {
	next := "cursor-2"
	r := approvalsListResult{Approvals: []approvalView{viewOfApproval(approvalRequest("a-1"))}, NextCursor: &next}
	p, out, errOut := splitPrinter("table")
	if err := r.print(p, approvalsListQuery{}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "a1b2c3d4") || !strings.Contains(out.String(), "Claude Code") {
		t.Errorf("table:\n%s", out.String())
	}
	if strings.Contains(out.String(), next) || !strings.Contains(errOut.String(), "--cursor "+next) {
		t.Errorf("the next cursor belongs on stderr; stdout %q, stderr %q", out.String(), errOut.String())
	}

	var buf bytes.Buffer
	if err := r.print(testPrinter(&buf, "json"), approvalsListQuery{}); err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Approvals []map[string]any `json:"approvals"`
		Next      *string          `json:"next_cursor"`
	}
	if err := json.Unmarshal(buf.Bytes(), &doc); err != nil {
		t.Fatalf("json: %v\n%s", err, buf.String())
	}
	if len(doc.Approvals) != 1 || doc.Next == nil || doc.Approvals[0]["digest_prefix"] != "a1b2c3d4" || doc.Approvals[0]["approve_url"] == nil {
		t.Errorf("json: %s", buf.String())
	}
}

func TestApprovalsList_EmptyWaitingListSaysHowToSeeTheRest(t *testing.T) {
	var buf bytes.Buffer
	q := approvalsListQuery{Params: api.ListApprovalsParams{Status: []string{"pending"}}}
	if err := (approvalsListResult{Approvals: []approvalView{}}).print(testPrinter(&buf, "table"), q); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "--status every") {
		t.Errorf("empty: %q", buf.String())
	}
}

func TestApprovalsGet_PrintsTheSheetWithTheNoteAsDataAndWhereToApprove(t *testing.T) {
	a := approvalRequest("a-1")
	f := &fakeApprovals{detail: &api.ApprovalRequestDetail{ApprovalRequest: a, Note: strPtr("ship it\x1b[2J now")}}
	p, out, errOut := splitPrinter("table")
	if err := runApprovalsGet(f, p, "a-1"); err != nil {
		t.Fatal(err)
	}
	if f.gotID != "a-1" {
		t.Errorf("read %q", f.gotID)
	}
	if strings.Contains(out.String(), "\x1b[2J") || !strings.Contains(out.String(), "ship it") {
		t.Errorf("the note must print without its escape sequence:\n%q", out.String())
	}
	if !strings.Contains(errOut.String(), "Only a person can approve") || !strings.Contains(errOut.String(), "alethia approve a-1") {
		t.Errorf("stderr: %q", errOut.String())
	}

	var buf bytes.Buffer
	if err := runApprovalsGet(f, testPrinter(&buf, "json"), "a-1"); err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(buf.Bytes(), &doc); err != nil {
		t.Fatalf("json: %v", err)
	}
	if doc["note"] != "ship it\x1b[2J now" || doc["approve_url"] == nil || doc["id"] != "a-1" {
		t.Errorf("json keeps the note as sent, for a program: %s", buf.String())
	}
}

func TestApprovalsGet_ANotFoundNamesTheList(t *testing.T) {
	f := &fakeApprovals{getErr: &api.APIError{StatusCode: 404, Message: "Approval not found", Code: "not_found"}}
	err := runApprovalsGet(f, testPrinter(&bytes.Buffer{}, "table"), "a-9")
	var e *clierr.Error
	if !errors.As(err, &e) || e.Class != clierr.ClassNotFound || !strings.Contains(e.Hint, "approvals list") {
		t.Errorf("err = %v", err)
	}
}

func TestApprovalsGet_AnIdIsHandedThroughWithoutAList(t *testing.T) {
	f := &fakeApprovals{}
	id, err := resolveApprovalID(f, []string{"a-1"})
	if err != nil || id != "a-1" || len(f.asked) != 0 {
		t.Errorf("id %q, err %v, lists %d", id, err, len(f.asked))
	}
}

func TestUntrustedText_DrivesNoTerminal(t *testing.T) {
	if got := untrustedText("a\x1b]8;;http://x\x07b\rc\u2028d"); strings.ContainsAny(got, "\x1b\x07\r\u2028") {
		t.Errorf("untrustedText left a control character: %q", got)
	}
}
