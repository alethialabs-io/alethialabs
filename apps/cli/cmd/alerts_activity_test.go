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

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// `alethia alerts activity`: the real cobra tree against a fake control plane, plus the picker and
// the paging a fake client reaches.

// deliveryWire is one delivery as GET /api/cli/alerts/deliveries answers it.
func deliveryWire(id, status string) map[string]any {
	return map[string]any{
		"id": id, "event": "system.deploy.failed", "title": "Deploy failed", "status": status, "attempts": 5,
		"last_error": "410 Gone", "created_at": "2026-12-26T09:00:00.000Z", "sent_at": nil,
		"channel_id": "ch-1", "channel": "On-call",
	}
}

// deliveriesEnv is a signed-in CLI pointed at a fake control plane serving the delivery read.
type deliveriesEnv struct {
	*approvalsEnv
	queries []url.Values
}

// newDeliveriesEnv signs the CLI in against a fresh fake control plane.
func newDeliveriesEnv(t *testing.T) *deliveriesEnv {
	t.Helper()
	e := &deliveriesEnv{approvalsEnv: &approvalsEnv{t: t, status: http.StatusOK}}
	credsPath := isolatedHome(t)
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: makeToken(t, time.Now().Add(time.Hour)), RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e.status != http.StatusOK {
			w.WriteHeader(e.status)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "down"})
			return
		}
		if r.URL.Path != "/api/cli/alerts/deliveries" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		e.queries = append(e.queries, r.URL.Query())
		_ = json.NewEncoder(w).Encode(map[string]any{"deliveries": []any{deliveryWire("d-1", "dead")}, "next_cursor": "c-2"})
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	return e
}

func TestAlertsActivityCmd_SendsTheFiltersAndPrintsJSON(t *testing.T) {
	e := newDeliveriesEnv(t)
	out, errOut, code := e.run("alerts", "activity", "--no-input", "-o", "json", "--status", "failed,Dead",
		"--channel", " ch-1 ", "-n", "5", "--cursor", "c-1")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, errOut)
	}
	q := e.queries[0]
	if strings.Join(q["status"], ",") != "failed,dead" || q.Get("channel") != "ch-1" || q.Get("limit") != "5" || q.Get("cursor") != "c-1" {
		t.Errorf("query = %v", q)
	}
	var doc struct {
		Deliveries []map[string]any `json:"deliveries"`
		Next       *string          `json:"next_cursor"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("json: %v\n%s", err, out)
	}
	if len(doc.Deliveries) != 1 || doc.Next == nil || *doc.Next != "c-2" || doc.Deliveries[0]["channel"] != "On-call" {
		t.Errorf("json = %s", out)
	}
}

func TestAlertsActivityCmd_TableCSVAndEveryStatus(t *testing.T) {
	e := newDeliveriesEnv(t)
	out, errOut, code := e.run("alerts", "activity", "--no-input", "-o", "table")
	if code != 0 || !strings.Contains(out, "On-call") || !strings.Contains(errOut, "--cursor c-2") || !strings.Contains(errOut, "retry it") {
		t.Fatalf("table: exit %d\nstdout %s\nstderr %s", code, out, errOut)
	}
	if e.queries[0].Has("status") {
		t.Errorf("no --status asked for %v, want every status", e.queries[0]["status"])
	}
	out, _, code = e.run("alerts", "activity", "--no-input", "-o", "csv", "--status", "every")
	if code != 0 || !strings.HasPrefix(out, "ID,Status,Event,Destination") || !strings.Contains(out, "d-1") {
		t.Fatalf("csv: exit %d\n%s", code, out)
	}
	if e.queries[1].Has("status") {
		t.Errorf("--status every sent %v", e.queries[1]["status"])
	}
}

func TestAlertsActivityCmd_RefusesBadFlagsBeforeAnyCall(t *testing.T) {
	e := newDeliveriesEnv(t)
	for _, args := range [][]string{{"--limit", "101"}, {"--status", "daed"}} {
		_, errOut, code := e.run(append([]string{"alerts", "activity", "--no-input"}, args...)...)
		if code == 0 || code == -1 {
			t.Errorf("%v: exit %d, want a refusal\n%s", args, code, errOut)
		}
	}
	if len(e.queries) != 0 {
		t.Errorf("a refused flag still reached the control plane %d times", len(e.queries))
	}
	e.status = http.StatusInternalServerError
	if _, errOut, code := e.run("alerts", "activity", "--no-input"); code == 0 {
		t.Errorf("a 500 exited 0\n%s", errOut)
	}
}

// fakeDeliveries serves pages in order.
type fakeDeliveries struct {
	pages []*api.AlertDeliveriesPage
	err   error
	asked []api.ListAlertDeliveriesParams
}

func (f *fakeDeliveries) ListAlertDeliveries(p api.ListAlertDeliveriesParams) (*api.AlertDeliveriesPage, error) {
	f.asked = append(f.asked, p)
	if f.err != nil {
		return nil, f.err
	}
	if len(f.asked) > len(f.pages) {
		return &api.AlertDeliveriesPage{Deliveries: []api.AlertDelivery{}}, nil
	}
	return f.pages[len(f.asked)-1], nil
}

func TestRunActivity_AllWalksEveryPage(t *testing.T) {
	next := "c-2"
	f := &fakeDeliveries{pages: []*api.AlertDeliveriesPage{
		{Deliveries: []api.AlertDelivery{{ID: "d-1", Status: "sent"}}, NextCursor: &next},
		{Deliveries: []api.AlertDelivery{{ID: "d-2", Status: "sent"}}},
	}}
	got, err := runDeliveries(f, deliveriesQuery{All: true})
	if err != nil || len(got.Deliveries) != 2 || got.NextCursor != nil || f.asked[1].Cursor != "c-2" {
		t.Errorf("all pages: %+v, %v, asked %+v", got, err, f.asked)
	}
	if _, err := runDeliveries(&fakeDeliveries{err: errBoom}, deliveriesQuery{}); !errors.Is(err, errBoom) {
		t.Errorf("a failing page: %v", err)
	}
}

func TestActivityPrint_EmptyAndDeletedDestination(t *testing.T) {
	var out, errOut bytes.Buffer
	p := &Printer{Out: &out, Err: &errOut, Format: ui.FormatTable}
	if err := (deliveriesResult{Deliveries: []api.AlertDelivery{}}).print(p, deliveriesQuery{}); err != nil || !strings.Contains(out.String(), "No alert has been sent yet.") {
		t.Errorf("empty: %v %q", err, out.String())
	}
	out.Reset()
	q := deliveriesQuery{Params: api.ListAlertDeliveriesParams{Status: []string{"dead"}}}
	if err := (deliveriesResult{Deliveries: []api.AlertDelivery{}}).print(p, q); err != nil || !strings.Contains(out.String(), "No deliveries match.") {
		t.Errorf("filtered empty: %v %q", err, out.String())
	}
	rows := deliveryRows([]api.AlertDelivery{{ID: "d-1", Status: "sent", CreatedAt: "2026-12-26T09:00:00.000Z"}}, ui.FormatTable)
	if rows[0][3] != "(deleted)" {
		t.Errorf("a deleted destination reads %q", rows[0][3])
	}
}

// deliveryStubPrompt replaces the status picker with one that answers answer and err.
func deliveryStubPrompt(t *testing.T, answer string, err error) *int {
	t.Helper()
	asked := new(int)
	prev := promptDeliveryStatus
	promptDeliveryStatus = func(string) (string, error) {
		*asked++
		return answer, err
	}
	t.Cleanup(func() { promptDeliveryStatus = prev })
	return asked
}

func TestActivityStatusFor_AsksOnlyAPersonWhoNamedNoFilter(t *testing.T) {
	jobsListForceTerminal(t)
	cmd := testCmd("table", false)
	cmd.Flags().String("channel", "", "")

	asked := deliveryStubPrompt(t, deliveriesTroubleValue, nil)
	if got, err := deliveryStatusFor(cmd, []string{}); err != nil || strings.Join(got, ",") != "failed,dead" || *asked != 1 {
		t.Errorf("did not get through: %v, %v, asked %d", got, err, *asked)
	}
	deliveryStubPrompt(t, "", nil)
	if got, err := deliveryStatusFor(cmd, []string{}); err != nil || len(got) != 0 {
		t.Errorf("every: %v, %v", got, err)
	}
	deliveryStubPrompt(t, "", huh.ErrUserAborted)
	if _, err := deliveryStatusFor(cmd, []string{}); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("an abort stops the command: %v", err)
	}
	deliveryStubPrompt(t, "", errBoom)
	if got, err := deliveryStatusFor(cmd, []string{}); err != nil || len(got) != 0 {
		t.Errorf("a picker that cannot be shown keeps every status: %v, %v", got, err)
	}
	asked = deliveryStubPrompt(t, "sent", nil)
	if err := cmd.Flags().Set("channel", "ch-1"); err != nil {
		t.Fatal(err)
	}
	if got, _ := deliveryStatusFor(cmd, []string{}); len(got) != 0 || *asked != 0 {
		t.Errorf("a named filter is never re-asked: %v, asked %d", got, *asked)
	}
}

func TestPromptActivityStatus_KeepsTheSeedOrReturnsTheFormsError(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	if got, err := promptDeliveryStatus(""); err != nil || got != "" {
		t.Errorf("an untouched form: %q, %v", got, err)
	}
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if got, err := promptDeliveryStatus("sent"); !errors.Is(err, errBoom) || got != "sent" {
		t.Errorf("a dismissed form: %q, %v", got, err)
	}
}

func TestAlertsActivityCmd_SignedOutAbortAndAFailingOut(t *testing.T) {
	isolatedHome(t)
	out := &approvalsEnv{t: t}
	if _, _, code := out.run("alerts", "activity", "--no-input"); code == 0 {
		t.Error("a signed-out list exited 0")
	}

	jobsListForceTerminal(t)
	deliveryStubPrompt(t, "", huh.ErrUserAborted)
	if err := runDeliveriesCmd(testCmd("table", false)); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("an aborted picker: %v", err)
	}

	p := &Printer{Out: failWriter{}, Err: &bytes.Buffer{}, Format: ui.FormatTable}
	r := deliveriesResult{Deliveries: []api.AlertDelivery{{ID: "d-1", Status: "sent"}}}
	if err := r.print(p, deliveriesQuery{}); err == nil {
		t.Error("a stdout that refuses the table was not an error")
	}
}
