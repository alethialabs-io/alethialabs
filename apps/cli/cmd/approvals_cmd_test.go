// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// `alethia approvals list|get` end to end: the real cobra tree, the real API client, a fake control
// plane — plus the picker and every branch the fake-client tests above do not reach.

// approvalWire is one approval request as GET /api/cli/approvals answers it.
func approvalWire(id string) map[string]any {
	return map[string]any{
		"id": id, "status": "pending", "operation": "deploy", "project_id": "p-1", "project_name": "web",
		"environment_id": "e-1", "environment_name": "production", "plan_job_id": "j-1", "digest_prefix": "a1b2c3d4",
		"requester_user_id": "u-1", "requester_name": "Ada", "requester_credential": "service_token",
		"requester_credential_name": "ci", "created_at": "2026-12-26T10:00:00.000Z", "expires_at": "2026-12-26T11:00:00.000Z",
		"decided_at": nil, "approver_user_id": nil, "approver_name": nil, "consumed_job_id": nil,
		"approve_path": "/acme/~/approvals?selected=" + id,
	}
}

// approvalsEnv is a signed-in CLI pointed at a fake control plane serving the approval reads. status
// is what every response answers with (200 serves the fixtures); queries records each list query.
type approvalsEnv struct {
	t       *testing.T
	status  int
	queries []url.Values
	gets    []string
}

// newApprovalsEnv signs the CLI in against a fresh fake control plane.
func newApprovalsEnv(t *testing.T) *approvalsEnv {
	t.Helper()
	e := &approvalsEnv{t: t, status: http.StatusOK}
	credsPath := isolatedHome(t)
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: makeToken(t, time.Now().Add(time.Hour)), RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e.status != http.StatusOK {
			w.WriteHeader(e.status)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "Approval not found", "code": "not_found"})
			return
		}
		switch {
		case r.URL.Path == "/api/cli/approvals":
			e.queries = append(e.queries, r.URL.Query())
			_ = json.NewEncoder(w).Encode(map[string]any{
				"approvals": []any{approvalWire("6b21d8f4-0c5e-4a93-9f27-3d81b6e5c704")}, "next_cursor": "c-2",
			})
		case strings.HasPrefix(r.URL.Path, "/api/cli/approvals/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/cli/approvals/")
			e.gets = append(e.gets, id)
			a := approvalWire(id)
			a["note"] = "ship it"
			a["decision_reason"] = nil
			_ = json.NewEncoder(w).Encode(map[string]any{"approval": a, "approve_path": "/acme/~/approvals?selected=" + id})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	return e
}

// run executes the real cobra tree and returns stdout, stderr and the exit code a refusal asked for.
func (e *approvalsEnv) run(args ...string) (stdout, stderr string, code int) {
	e.t.Helper()
	resetAllFlags()
	e.t.Cleanup(resetAllFlags)
	prevExit, prevFormat := exitFunc, errorFormat
	exitFunc = func(c int) { panic(miscExit{c}) }
	defer func() { exitFunc, errorFormat = prevExit, prevFormat }()
	stdout, stderr = captureStreams(e.t, func() {
		defer func() {
			if r := recover(); r != nil {
				exit, ok := r.(miscExit)
				if !ok {
					panic(r)
				}
				code = exit.code
			}
		}()
		execRootArgs(args)
		if err := rootCmd.Execute(); err != nil {
			code = -1
		}
	})
	return stdout, stderr, code
}

func TestApprovalsCmd_ListSendsEveryFilterAndPrintsJSON(t *testing.T) {
	e := newApprovalsEnv(t)
	out, errOut, code := e.run("approvals", "list", "--no-input", "-o", "json", "--status", "every", "--operation", "deploy,destroy",
		"--credential", "service_token", "--environment", "e-1,e-2", "--search", " web ", "-n", "5", "--cursor", "c-1")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, errOut)
	}
	if len(e.queries) != 1 {
		t.Fatalf("%d list calls, want 1", len(e.queries))
	}
	q := e.queries[0]
	if q.Has("status") || strings.Join(q["operation"], ",") != "deploy,destroy" || q.Get("credential") != "service_token" ||
		strings.Join(q["environment"], ",") != "e-1,e-2" || q.Get("search") != "web" || q.Get("limit") != "5" || q.Get("cursor") != "c-1" {
		t.Errorf("query = %v", q)
	}
	var doc struct {
		Approvals []map[string]any `json:"approvals"`
		Next      *string          `json:"next_cursor"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("json: %v\n%s", err, out)
	}
	if len(doc.Approvals) != 1 || doc.Next == nil || *doc.Next != "c-2" {
		t.Errorf("json = %s", out)
	}
}

func TestApprovalsCmd_ListTableAndCSV(t *testing.T) {
	e := newApprovalsEnv(t)
	out, errOut, code := e.run("approvals", "list", "--no-input", "-o", "table")
	if code != 0 || !strings.Contains(out, "a1b2c3d4") || !strings.Contains(errOut, "--cursor c-2") {
		t.Fatalf("table: exit %d\nstdout %s\nstderr %s", code, out, errOut)
	}
	if got := e.queries[0]["status"]; strings.Join(got, ",") != "pending" {
		t.Errorf("no --status asked for %v, want pending", got)
	}
	out, errOut, code = e.run("approvals", "list", "--no-input", "-o", "csv")
	if code != 0 || !strings.HasPrefix(out, "ID,Status,Operation") || !strings.Contains(out, "6b21d8f4-0c5e-4a93-9f27-3d81b6e5c704") ||
		!strings.Contains(out, "2026-12-26T10:00:00") {
		t.Fatalf("csv: exit %d\nstdout %s\nstderr %s", code, out, errOut)
	}
}

func TestApprovalsCmd_ListRefusesBadFlagsBeforeAnyCall(t *testing.T) {
	e := newApprovalsEnv(t)
	for _, args := range [][]string{
		{"--limit", "101"},
		{"--status", "waiting"},
		{"--operation", "approve"},
		{"--credential", "password"},
	} {
		_, errOut, code := e.run(append([]string{"approvals", "list", "--no-input"}, args...)...)
		if code == 0 || code == -1 {
			t.Errorf("%v: exit %d, want a refusal\n%s", args, code, errOut)
		}
	}
	if len(e.queries) != 0 {
		t.Errorf("a refused flag still reached the control plane %d times", len(e.queries))
	}
}

func TestApprovalsCmd_ControlPlaneErrorsAreReported(t *testing.T) {
	e := newApprovalsEnv(t)
	e.status = http.StatusInternalServerError
	if _, errOut, code := e.run("approvals", "list", "--no-input"); code == 0 {
		t.Errorf("a 500 on list exited 0\n%s", errOut)
	}
	e.status = http.StatusNotFound
	_, errOut, code := e.run("approvals", "get", "6b21d8f4-0c5e-4a93-9f27-3d81b6e5c704", "--no-input")
	if code == 0 || !strings.Contains(errOut, "approvals list") {
		t.Errorf("a 404 on get: exit %d\n%s", code, errOut)
	}
}

func TestApprovalsCmd_SignedOutIsRefused(t *testing.T) {
	isolatedHome(t)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	e := &approvalsEnv{t: t}
	if _, _, code := e.run("approvals", "list", "--no-input"); code == 0 {
		t.Error("a signed-out list exited 0")
	}
	if _, _, code := e.run("approvals", "get", "a-1", "--no-input"); code == 0 {
		t.Error("a signed-out get exited 0")
	}
}

func TestApprovalsCmd_GetJSONCSVAndTable(t *testing.T) {
	e := newApprovalsEnv(t)
	const id = "6b21d8f4-0c5e-4a93-9f27-3d81b6e5c704"
	out, errOut, code := e.run("approvals", "get", id, "--no-input", "-o", "json")
	if code != 0 || !strings.Contains(out, `"note": "ship it"`) || !strings.Contains(out, `"approve_url"`) {
		t.Fatalf("json: exit %d\n%s\n%s", code, out, errOut)
	}
	out, _, code = e.run("approvals", "get", id, "--no-input", "-o", "csv")
	if code != 0 || !strings.HasPrefix(out, "Field,Value") || !strings.Contains(out, "approve at") {
		t.Fatalf("csv: exit %d\n%s", code, out)
	}
	out, errOut, code = e.run("approvals", "get", id, "--no-input", "-o", "table")
	if code != 0 || !strings.Contains(out, "ship it") || !strings.Contains(errOut, "Only a person can approve") {
		t.Fatalf("table: exit %d\n%s\n%s", code, out, errOut)
	}
	if len(e.gets) != 3 || e.gets[0] != id {
		t.Errorf("gets = %v", e.gets)
	}
}

func TestApprovalsCmd_GetWithoutAnIDAndNobodyToAskExits9(t *testing.T) {
	e := newApprovalsEnv(t)
	_, errOut, code := e.run("approvals", "get", "--no-input")
	if code != clierr.ExitInputRequired || !strings.Contains(errOut, "approval id") {
		t.Errorf("exit %d, want %d\n%s", code, clierr.ExitInputRequired, errOut)
	}
	if len(e.queries) != 0 || len(e.gets) != 0 {
		t.Errorf("nobody to ask, yet the control plane was called: %v %v", e.queries, e.gets)
	}
}

// ── The status picker ───────────────────────────────────────────────────────────────────────

// approvalsStubPrompt replaces the status picker with one that answers answer and err.
func approvalsStubPrompt(t *testing.T, answer string, err error) *int {
	t.Helper()
	asked := new(int)
	prev := promptApprovalsStatus
	promptApprovalsStatus = func(current string) (string, error) {
		*asked++
		if current != api.ApprovalStatusPending {
			t.Errorf("the picker was seeded with %q, want pending", current)
		}
		return answer, err
	}
	t.Cleanup(func() { promptApprovalsStatus = prev })
	return asked
}

func TestApprovalsListStatusFor_AsksOnlyAPersonWhoNamedNoFilter(t *testing.T) {
	jobsListForceTerminal(t)
	// A stand-in command: the real one's --output is inherited from the root and is only merged
	// into its flag set by an Execute, which a unit test does not run.
	cmd := testCmd("table", false)
	cmd.Flags().String("search", "", "")
	pending := []string{api.ApprovalStatusPending}

	asked := approvalsStubPrompt(t, "", nil)
	if got, err := approvalsListStatusFor(cmd, pending); err != nil || len(got) != 0 || *asked != 1 {
		t.Errorf("Every status: %v, %v, asked %d", got, err, *asked)
	}
	approvalsStubPrompt(t, "approved", nil)
	if got, err := approvalsListStatusFor(cmd, pending); err != nil || strings.Join(got, ",") != "approved" {
		t.Errorf("approved: %v, %v", got, err)
	}
	approvalsStubPrompt(t, "", huh.ErrUserAborted)
	if _, err := approvalsListStatusFor(cmd, pending); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("an abort stops the command: %v", err)
	}
	approvalsStubPrompt(t, "", errBoom)
	if got, err := approvalsListStatusFor(cmd, pending); err != nil || strings.Join(got, ",") != "pending" {
		t.Errorf("a picker that cannot be shown keeps pending: %v, %v", got, err)
	}

	asked = approvalsStubPrompt(t, "consumed", nil)
	if err := cmd.Flags().Set("search", "web"); err != nil {
		t.Fatal(err)
	}
	if got, _ := approvalsListStatusFor(cmd, pending); strings.Join(got, ",") != "pending" || *asked != 0 {
		t.Errorf("a named filter is never re-asked: %v, asked %d", got, *asked)
	}
}

func TestPromptApprovalsStatus_KeepsTheSeedOrReturnsTheFormsError(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	if got, err := promptApprovalsStatus("pending"); err != nil || got != "pending" {
		t.Errorf("an untouched form: %q, %v", got, err)
	}
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if got, err := promptApprovalsStatus("pending"); !errors.Is(err, errBoom) || got != "pending" {
		t.Errorf("a dismissed form: %q, %v", got, err)
	}
	opts := approvalsStatusOptions()
	if len(opts) != len(approvalStatuses)+1 || opts[0].Value != "pending" || opts[1].Value != "" {
		t.Errorf("options = %+v", opts)
	}
}

// ── The request picker ──────────────────────────────────────────────────────────────────────

func TestResolveApprovalID_OnATerminalOffersTheWaitingRequests(t *testing.T) {
	jobsListForceTerminal(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }

	a := approvalRequest("a-1")
	a.EnvironmentName = nil
	f := &fakeApprovals{pages: []*api.ApprovalsPage{{Approvals: []api.ApprovalRequest{approvalRequest("a-0"), a}}}}
	id, err := resolveApprovalID(f, nil)
	if err != nil || id != "a-0" {
		t.Errorf("picked %q, %v", id, err)
	}
	if len(f.asked) != 1 || strings.Join(f.asked[0].Status, ",") != "pending" || f.asked[0].Limit != approvalsListMaxLimit {
		t.Errorf("the picker listed %+v", f.asked)
	}
	if got := approvalOptionLabel(a); !strings.Contains(got, "deploy") || strings.Contains(got, "/") {
		t.Errorf("a request with no environment reads %q", got)
	}

	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, err := resolveApprovalID(&fakeApprovals{pages: f.pages}, nil); !errors.Is(err, errBoom) {
		t.Errorf("a dismissed picker: %v", err)
	}
	if _, err := resolveApprovalID(&fakeApprovals{}, nil); clierr.From(err) == nil || clierr.From(err).Code != clierr.CodeNotFound {
		t.Errorf("nothing waiting: %v", err)
	}
	if _, err := resolveApprovalID(&fakeApprovals{listErr: errBoom}, nil); !errors.Is(err, errBoom) {
		t.Errorf("a failed list: %v", err)
	}
}

// ── Edges ───────────────────────────────────────────────────────────────────────────────────

func TestApprovals_Edges(t *testing.T) {
	if got := approvalTimeCell("table", "not a time"); got != "not a time" {
		t.Errorf("an unparsable time prints as sent, got %q", got)
	}
	if err := runApprovalsGet(&fakeApprovals{}, testPrinter(&bytes.Buffer{}, "table"), "a-1"); err == nil {
		t.Error("an empty answer from the control plane is an error")
	}
	if _, err := runApprovalsList(&fakeApprovals{listErr: errBoom}, approvalsListQuery{}); !errors.Is(err, errBoom) {
		t.Errorf("a failed list: %v", err)
	}

	decided := approvalRequest("a-1")
	decided.Status = api.ApprovalStatusRejected
	decided.DecidedAt = strPtr("2026-12-26T10:30:00.000Z")
	decided.ApproverName = strPtr("Grace")
	detail := &api.ApprovalRequestDetail{ApprovalRequest: decided, DecisionReason: strPtr("wrong window")}
	p, out, errOut := splitPrinter("table")
	if err := runApprovalsGet(&fakeApprovals{detail: detail}, p, "a-1"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Grace") || !strings.Contains(out.String(), "wrong window") || errOut.Len() != 0 {
		t.Errorf("a decided request: stdout %q, stderr %q (no where-to-approve hint)", out.String(), errOut.String())
	}

	// A page the control plane answered with nothing ends the walk with what was read so far.
	if r, err := runApprovalsList(&fakeApprovals{pages: []*api.ApprovalsPage{nil}}, approvalsListQuery{All: true}); err != nil || len(r.Approvals) != 0 {
		t.Errorf("a nil page: %+v, %v", r, err)
	}
	// A table that could not be written is an error, not a silent success.
	broken := &Printer{Out: failingWriter{}, Err: &bytes.Buffer{}, Format: "table"}
	if err := runApprovalsGet(&fakeApprovals{detail: detail}, broken, "a-1"); !errors.Is(err, errBoom) {
		t.Errorf("a failed write of the card: %v", err)
	}
	one := approvalsListResult{Approvals: []approvalView{viewOfApproval(approvalRequest("a-1"))}}
	if err := one.print(broken, approvalsListQuery{}); !errors.Is(err, errBoom) {
		t.Errorf("a failed write of the list: %v", err)
	}

	var buf bytes.Buffer
	q := approvalsListQuery{Params: api.ListApprovalsParams{Status: []string{"approved"}}}
	if err := (approvalsListResult{Approvals: []approvalView{}}).print(testPrinter(&buf, "table"), q); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "No approval requests match.") {
		t.Errorf("empty, filtered: %q", buf.String())
	}
}
