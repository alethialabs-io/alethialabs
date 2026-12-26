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

// `alethia alerts raised list|get`: the real cobra tree against a fake control plane, plus the
// pickers and the edges a fake client reaches.

// fakeRaisedAlerts serves pages in order and one alert.
type fakeRaisedAlerts struct {
	pages   []*api.RaisedAlertsPage
	listErr error
	asked   []api.ListRaisedAlertsParams
	alert   *api.RaisedAlert
	getErr  error
}

func (f *fakeRaisedAlerts) ListRaisedAlerts(p api.ListRaisedAlertsParams) (*api.RaisedAlertsPage, error) {
	f.asked = append(f.asked, p)
	if f.listErr != nil {
		return nil, f.listErr
	}
	if len(f.asked) > len(f.pages) {
		return &api.RaisedAlertsPage{Alerts: []api.RaisedAlert{}}, nil
	}
	return f.pages[len(f.asked)-1], nil
}

func (f *fakeRaisedAlerts) GetRaisedAlert(string) (*api.RaisedAlert, error) {
	return f.alert, f.getErr
}

// raisedAlert is one open critical alert on web/production.
func raisedAlert(id string) api.RaisedAlert {
	return api.RaisedAlert{
		ID: id, Signal: "system.deploy.failed", Title: "Deploy failed", Severity: "critical", Status: api.AlertStatusOpen,
		Subject: "env:e-1", Events: 3, ProjectID: strPtr("p-1"), Project: strPtr("web"), EnvironmentID: strPtr("e-1"),
		Environment: strPtr("production"), FirstAt: "2026-12-26T10:00:00.000Z", LastAt: "2026-12-26T10:05:00.000Z",
		Summary: strPtr("The deploy failed at apply."), ConsolePath: "/acme/~/alerts?alert=" + id,
	}
}

// raisedWire is one alert as GET /api/cli/alerts/raised answers it.
func raisedWire(id string) map[string]any {
	return map[string]any{
		"id": id, "signal": "system.deploy.failed", "title": "Deploy failed", "severity": "critical", "status": "open",
		"subject": "env:e-1", "events": 3, "project_id": "p-1", "project": "web", "environment_id": "e-1",
		"environment": "production", "first_at": "2026-12-26T10:00:00.000Z", "last_at": "2026-12-26T10:05:00.000Z",
		"acknowledged_at": nil, "snoozed_until": nil, "resolved_at": nil, "resolved_reason": nil,
		"summary": "The deploy failed at apply.", "console_path": "/acme/~/alerts?alert=" + id,
	}
}

// raisedEnv is a signed-in CLI pointed at a fake control plane serving the raised-alert reads.
type raisedEnv struct {
	*approvalsEnv
	queries []url.Values
	gets    []string
}

// newRaisedEnv signs the CLI in against a fresh fake control plane.
func newRaisedEnv(t *testing.T) *raisedEnv {
	t.Helper()
	e := &raisedEnv{approvalsEnv: &approvalsEnv{t: t, status: http.StatusOK}}
	credsPath := isolatedHome(t)
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: makeToken(t, time.Now().Add(time.Hour)), RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e.status != http.StatusOK {
			w.WriteHeader(e.status)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "Alert not found", "code": "not_found"})
			return
		}
		switch {
		case r.URL.Path == "/api/cli/alerts/raised":
			e.queries = append(e.queries, r.URL.Query())
			_ = json.NewEncoder(w).Encode(map[string]any{"alerts": []any{raisedWire("al-1")}, "next_cursor": "c-2"})
		case strings.HasPrefix(r.URL.Path, "/api/cli/alerts/raised/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/cli/alerts/raised/")
			e.gets = append(e.gets, id)
			_ = json.NewEncoder(w).Encode(map[string]any{"alert": raisedWire(id)})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	return e
}

func TestAlertsRaisedCmd_ListSendsTheFiltersAndPrintsJSON(t *testing.T) {
	e := newRaisedEnv(t)
	out, errOut, code := e.run("alerts", "raised", "list", "--no-input", "-o", "json", "--status", "every",
		"--project", " p-1 ", "--environment", "e-1", "-n", "5", "--cursor", "c-1")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, errOut)
	}
	if len(e.queries) != 1 {
		t.Fatalf("%d list calls, want 1", len(e.queries))
	}
	q := e.queries[0]
	if q.Has("status") || q.Get("project") != "p-1" || q.Get("environment") != "e-1" || q.Get("limit") != "5" || q.Get("cursor") != "c-1" {
		t.Errorf("query = %v", q)
	}
	var doc struct {
		Alerts []map[string]any `json:"alerts"`
		Next   *string          `json:"next_cursor"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("json: %v\n%s", err, out)
	}
	if len(doc.Alerts) != 1 || doc.Next == nil || *doc.Next != "c-2" || !strings.HasSuffix(doc.Alerts[0]["console_url"].(string), "/acme/~/alerts?alert=al-1") {
		t.Errorf("json = %s", out)
	}
}

func TestAlertsRaisedCmd_ListTableAndCSV(t *testing.T) {
	e := newRaisedEnv(t)
	out, errOut, code := e.run("alerts", "raised", "list", "--no-input", "-o", "table")
	if code != 0 || !strings.Contains(out, "Deploy failed") || !strings.Contains(errOut, "--cursor c-2") {
		t.Fatalf("table: exit %d\nstdout %s\nstderr %s", code, out, errOut)
	}
	if got := strings.Join(e.queries[0]["status"], ","); got != "open,acknowledged,snoozed" {
		t.Errorf("no --status asked for %v, want the unresolved ones", got)
	}
	out, errOut, code = e.run("alerts", "raised", "list", "--no-input", "-o", "csv", "--status", "Resolved")
	if code != 0 || !strings.HasPrefix(out, "ID,Severity,Status") || !strings.Contains(out, "al-1") || !strings.Contains(out, "2026-12-26T10:05:00") {
		t.Fatalf("csv: exit %d\nstdout %s\nstderr %s", code, out, errOut)
	}
	if got := e.queries[1].Get("status"); got != "resolved" {
		t.Errorf("--status Resolved sent %q", got)
	}
}

func TestAlertsRaisedCmd_RefusesBadFlagsBeforeAnyCall(t *testing.T) {
	e := newRaisedEnv(t)
	for _, args := range [][]string{{"--limit", "101"}, {"--status", "opne"}} {
		_, errOut, code := e.run(append([]string{"alerts", "raised", "list", "--no-input"}, args...)...)
		if code == 0 || code == -1 {
			t.Errorf("%v: exit %d, want a refusal\n%s", args, code, errOut)
		}
	}
	if len(e.queries) != 0 {
		t.Errorf("a refused flag still reached the control plane %d times", len(e.queries))
	}
}

func TestAlertsRaisedCmd_ErrorsAndSignedOut(t *testing.T) {
	e := newRaisedEnv(t)
	e.status = http.StatusInternalServerError
	if _, errOut, code := e.run("alerts", "raised", "list", "--no-input"); code == 0 {
		t.Errorf("a 500 on list exited 0\n%s", errOut)
	}
	e.status = http.StatusNotFound
	_, errOut, code := e.run("alerts", "raised", "get", "al-1", "--no-input")
	if code == 0 || !strings.Contains(errOut, "alerts raised list") {
		t.Errorf("a 404 on get: exit %d\n%s", code, errOut)
	}

	isolatedHome(t)
	out := &approvalsEnv{t: t}
	if _, _, code := out.run("alerts", "raised", "list", "--no-input"); code == 0 {
		t.Error("a signed-out list exited 0")
	}
	if _, _, code := out.run("alerts", "raised", "get", "al-1", "--no-input"); code == 0 {
		t.Error("a signed-out get exited 0")
	}
}

func TestAlertsRaisedCmd_GetJSONCSVAndTable(t *testing.T) {
	e := newRaisedEnv(t)
	out, errOut, code := e.run("alerts", "raised", "get", "al-1", "--no-input", "-o", "json")
	if code != 0 || !strings.Contains(out, `"summary": "The deploy failed at apply."`) || !strings.Contains(out, `"console_url"`) {
		t.Fatalf("json: exit %d\n%s\n%s", code, out, errOut)
	}
	out, _, code = e.run("alerts", "raised", "get", "al-1", "--no-input", "-o", "csv")
	if code != 0 || !strings.HasPrefix(out, "Field,Value") || !strings.Contains(out, "open at") {
		t.Fatalf("csv: exit %d\n%s", code, out)
	}
	out, errOut, code = e.run("alerts", "raised", "get", "al-1", "--no-input", "-o", "table")
	if code != 0 || !strings.Contains(out, "env:e-1") || !strings.Contains(errOut, "Acknowledge, snooze or resolve") {
		t.Fatalf("table: exit %d\n%s\n%s", code, out, errOut)
	}
	if len(e.gets) != 3 || e.gets[0] != "al-1" {
		t.Errorf("gets = %v", e.gets)
	}
}

func TestAlertsRaisedCmd_GetWithoutAnIDAndNobodyToAskExits9(t *testing.T) {
	e := newRaisedEnv(t)
	_, errOut, code := e.run("alerts", "raised", "get", "--no-input")
	if code != clierr.ExitInputRequired || !strings.Contains(errOut, "alert id") {
		t.Errorf("exit %d, want %d\n%s", code, clierr.ExitInputRequired, errOut)
	}
	if len(e.queries) != 0 || len(e.gets) != 0 {
		t.Errorf("nobody to ask, yet the control plane was called: %v %v", e.queries, e.gets)
	}
}

// ── The pickers ─────────────────────────────────────────────────────────────────────────────

// raisedStubPrompt replaces the status picker with one that answers answer and err.
func raisedStubPrompt(t *testing.T, answer string, err error) *int {
	t.Helper()
	asked := new(int)
	prev := promptRaisedStatus
	promptRaisedStatus = func(current string) (string, error) {
		*asked++
		if current != raisedAlertsActiveValue {
			t.Errorf("the picker was seeded with %q", current)
		}
		return answer, err
	}
	t.Cleanup(func() { promptRaisedStatus = prev })
	return asked
}

func TestRaisedStatusFor_AsksOnlyAPersonWhoNamedNoFilter(t *testing.T) {
	jobsListForceTerminal(t)
	cmd := testCmd("table", false)
	cmd.Flags().String("project", "", "")
	active := slicesClone(raisedAlertsActive)

	asked := raisedStubPrompt(t, "", nil)
	if got, err := raisedStatusFor(cmd, active); err != nil || len(got) != 0 || *asked != 1 {
		t.Errorf("Every status: %v, %v, asked %d", got, err, *asked)
	}
	raisedStubPrompt(t, "resolved", nil)
	if got, err := raisedStatusFor(cmd, active); err != nil || strings.Join(got, ",") != "resolved" {
		t.Errorf("resolved: %v, %v", got, err)
	}
	raisedStubPrompt(t, "", huh.ErrUserAborted)
	if _, err := raisedStatusFor(cmd, active); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("an abort stops the command: %v", err)
	}
	raisedStubPrompt(t, "", errBoom)
	if got, err := raisedStatusFor(cmd, active); err != nil || strings.Join(got, ",") != raisedAlertsActiveValue {
		t.Errorf("a picker that cannot be shown keeps the unresolved ones: %v, %v", got, err)
	}

	asked = raisedStubPrompt(t, "resolved", nil)
	if err := cmd.Flags().Set("project", "p-1"); err != nil {
		t.Fatal(err)
	}
	if got, _ := raisedStatusFor(cmd, active); strings.Join(got, ",") != raisedAlertsActiveValue || *asked != 0 {
		t.Errorf("a named filter is never re-asked: %v, asked %d", got, *asked)
	}
}

func TestPromptRaisedStatus_KeepsTheSeedOrReturnsTheFormsError(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	if got, err := promptRaisedStatus(raisedAlertsActiveValue); err != nil || got != raisedAlertsActiveValue {
		t.Errorf("an untouched form: %q, %v", got, err)
	}
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if got, err := promptRaisedStatus("open"); !errors.Is(err, errBoom) || got != "open" {
		t.Errorf("a dismissed form: %q, %v", got, err)
	}
	if opts := raisedStatusOptions(); len(opts) != len(raisedAlertStatuses)+2 || opts[1].Value != "" {
		t.Errorf("options = %+v", opts)
	}
}

func TestResolveRaisedAlertID_OnATerminalOffersTheOpenAlerts(t *testing.T) {
	jobsListForceTerminal(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }

	orgWide := raisedAlert("al-2")
	orgWide.Project, orgWide.Environment = nil, nil
	envOnly := raisedAlert("al-3")
	envOnly.Project = nil
	f := &fakeRaisedAlerts{pages: []*api.RaisedAlertsPage{{Alerts: []api.RaisedAlert{raisedAlert("al-1"), orgWide}}}}
	id, err := resolveRaisedAlertID(f, nil)
	if err != nil || id != "al-1" {
		t.Errorf("picked %q, %v", id, err)
	}
	if len(f.asked) != 1 || strings.Join(f.asked[0].Status, ",") != raisedAlertsActiveValue || f.asked[0].Limit != approvalsListMaxLimit {
		t.Errorf("the picker listed %+v", f.asked)
	}
	if got := raisedAlertOptionLabel(orgWide); strings.Contains(got, "/") || !strings.Contains(got, "Deploy failed") {
		t.Errorf("an org-wide alert reads %q", got)
	}
	if got := raisedAlertOptionLabel(envOnly); !strings.Contains(got, "production") || strings.Contains(got, "/ production") {
		t.Errorf("an alert with only an environment reads %q", got)
	}
	if got := raisedAlertOptionLabel(raisedAlert("al-1")); !strings.Contains(got, "web / production") {
		t.Errorf("a project alert reads %q", got)
	}

	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, err := resolveRaisedAlertID(&fakeRaisedAlerts{pages: f.pages}, nil); !errors.Is(err, errBoom) {
		t.Errorf("a dismissed picker: %v", err)
	}
	if _, err := resolveRaisedAlertID(&fakeRaisedAlerts{}, nil); clierr.From(err) == nil || clierr.From(err).Code != clierr.CodeNotFound {
		t.Errorf("nothing open: %v", err)
	}
	if _, err := resolveRaisedAlertID(&fakeRaisedAlerts{listErr: errBoom}, nil); !errors.Is(err, errBoom) {
		t.Errorf("a failed list: %v", err)
	}
}

// ── Edges ───────────────────────────────────────────────────────────────────────────────────

func TestAlertsRaised_Edges(t *testing.T) {
	if err := runRaisedGet(&fakeRaisedAlerts{}, testPrinter(&bytes.Buffer{}, "table"), "al-1"); err == nil {
		t.Error("an empty answer from the control plane is an error")
	}
	if _, err := runRaisedList(&fakeRaisedAlerts{listErr: errBoom}, raisedListQuery{}); !errors.Is(err, errBoom) {
		t.Errorf("a failed list: %v", err)
	}

	// --all walks to the last page.
	next := "c-2"
	walk := &fakeRaisedAlerts{pages: []*api.RaisedAlertsPage{
		{Alerts: []api.RaisedAlert{raisedAlert("al-1")}, NextCursor: &next},
		{Alerts: []api.RaisedAlert{raisedAlert("al-2")}},
	}}
	if r, err := runRaisedList(walk, raisedListQuery{All: true}); err != nil || len(r.Alerts) != 2 || walk.asked[1].Cursor != "c-2" {
		t.Errorf("--all: %+v, %v, asked %+v", r, err, walk.asked)
	}
	// A page the control plane answered with nothing ends the walk with what was read so far.
	if r, err := runRaisedList(&fakeRaisedAlerts{pages: []*api.RaisedAlertsPage{nil}}, raisedListQuery{All: true}); err != nil || len(r.Alerts) != 0 {
		t.Errorf("a nil page: %+v, %v", r, err)
	}

	resolved := raisedAlert("al-1")
	resolved.Status = api.AlertStatusResolved
	resolved.ResolvedAt = strPtr("2026-12-26T11:00:00.000Z")
	resolved.ResolvedReason = strPtr("recovered")
	resolved.ConsolePath = ""
	p, out, errOut := splitPrinter("table")
	if err := runRaisedGet(&fakeRaisedAlerts{alert: &resolved}, p, "al-1"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "recovered") || !strings.Contains(out.String(), "/alerts?alert=al-1") || errOut.Len() != 0 {
		t.Errorf("a resolved alert: stdout %q, stderr %q (no where-to-act hint)", out.String(), errOut.String())
	}

	broken := &Printer{Out: failingWriter{}, Err: &bytes.Buffer{}, Format: "table"}
	if err := runRaisedGet(&fakeRaisedAlerts{alert: &resolved}, broken, "al-1"); !errors.Is(err, errBoom) {
		t.Errorf("a failed write of the card: %v", err)
	}
	one := raisedListResult{Alerts: []raisedAlertView{viewOfRaisedAlert(raisedAlert("al-1"))}}
	if err := one.print(broken, raisedListQuery{}); !errors.Is(err, errBoom) {
		t.Errorf("a failed write of the list: %v", err)
	}

	for _, c := range []struct {
		q    raisedListQuery
		want string
	}{
		{raisedListQuery{Params: api.ListRaisedAlertsParams{Status: slicesClone(raisedAlertsActive)}}, "No alerts are open."},
		{raisedListQuery{Params: api.ListRaisedAlertsParams{Status: []string{"resolved"}}}, "No alerts match."},
		{raisedListQuery{Params: api.ListRaisedAlertsParams{Status: slicesClone(raisedAlertsActive), ProjectID: "p-1"}}, "No alerts match."},
	} {
		var buf bytes.Buffer
		if err := (raisedListResult{Alerts: []raisedAlertView{}}).print(testPrinter(&buf, "table"), c.q); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(buf.String(), c.want) {
			t.Errorf("%+v: %q, want %q", c.q.Params, buf.String(), c.want)
		}
	}
}

func TestAlertsRaisedCmd_AnAbortedPickerStopsTheList(t *testing.T) {
	e := newRaisedEnv(t)
	jobsListForceTerminal(t)
	raisedStubPrompt(t, "", huh.ErrUserAborted)
	if _, _, code := e.run("alerts", "raised", "list", "-o", "table"); code == 0 {
		t.Error("an aborted picker exited 0")
	}
	if len(e.queries) != 0 {
		t.Errorf("an aborted picker still listed: %v", e.queries)
	}
}
