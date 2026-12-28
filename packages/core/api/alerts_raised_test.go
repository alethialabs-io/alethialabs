// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

// raisedAlertRow is one alert as the route answers it (apps/console/lib/queries/alerts-feed.ts alertWire).
func raisedAlertRow() map[string]any {
	return map[string]any{
		"id": "al1", "signal": "system.deploy.failed", "title": "Deploy failed", "severity": "critical",
		"status": "open", "subject": "env:e1", "events": 3, "project_id": "p1", "project": "web",
		"environment_id": "e1", "environment": "production", "first_at": "2026-12-26T10:00:00.000Z",
		"last_at": "2026-12-26T10:05:00.000Z", "acknowledged_at": nil, "snoozed_until": nil,
		"resolved_at": nil, "resolved_reason": nil, "summary": "The deploy failed at apply.",
		"console_path": "/acme/~/alerts?alert=al1",
	}
}

// ListRaisedAlerts sends the filters and the page, and decodes the rows and the next cursor.
func TestListRaisedAlerts(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/alerts/raised" {
			t.Errorf("%s %s, want GET /api/cli/alerts/raised", r.Method, r.URL.Path)
		}
		q := r.URL.Query()
		if got := q["status"]; len(got) != 2 || got[0] != "open" || got[1] != "snoozed" {
			t.Errorf("status = %v", got)
		}
		if q.Get("project") != "p1" || q.Get("environment") != "e1" || q.Get("cursor") != "c1" || q.Get("limit") != "10" {
			t.Errorf("query = %v", q)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"alerts": []any{raisedAlertRow()}, "next_cursor": "c2"})
	}))
	page, err := c.ListRaisedAlerts(ListRaisedAlertsParams{
		Status: []string{"open", "snoozed"}, ProjectID: "p1", EnvironmentID: "e1", Cursor: "c1", Limit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Alerts) != 1 || page.NextCursor == nil || *page.NextCursor != "c2" {
		t.Fatalf("decoded %+v", page)
	}
	a := page.Alerts[0]
	if a.ID != "al1" || a.Events != 3 || a.Subject != "env:e1" || a.Project == nil || *a.Project != "web" ||
		a.ResolvedAt != nil || a.Summary == nil || a.ConsolePath != "/acme/~/alerts?alert=al1" {
		t.Errorf("decoded %+v", a)
	}
}

// A bare list sends no query string, and an empty page decodes as an empty slice, not nil.
func TestListRaisedAlerts_Bare(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" {
			t.Errorf("query = %q, want none", r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`{"alerts":null,"next_cursor":null}`))
	}))
	page, err := c.ListRaisedAlerts(ListRaisedAlertsParams{})
	if err != nil {
		t.Fatal(err)
	}
	if page.Alerts == nil || len(page.Alerts) != 0 || page.NextCursor != nil {
		t.Errorf("decoded %+v", page)
	}
}

// A control plane older than the routes answers a plain 404; both reads say to upgrade it. A 404 the
// routes answer (code not_found) is a missing alert, and any other failure is said as itself.
func TestRaisedAlertReads_Errors(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/cli/alerts/raised/gone":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"Alert not found","code":"not_found"}`))
		case r.URL.Query().Get("status") == "boom" || r.URL.Path == "/api/cli/alerts/raised/boom":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"down"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`<html>404</html>`))
		}
	}))
	var apiErr *APIError
	if _, err := c.ListRaisedAlerts(ListRaisedAlertsParams{}); err == nil || !strings.Contains(err.Error(), "Upgrade the control plane") || !errors.As(err, &apiErr) {
		t.Errorf("list against an older control plane: %v", err)
	}
	if _, err := c.GetRaisedAlert("al1"); err == nil || !strings.Contains(err.Error(), "Upgrade the control plane") {
		t.Errorf("get against an older control plane: %v", err)
	}
	if _, err := c.GetRaisedAlert("gone"); err == nil || strings.Contains(err.Error(), "Upgrade") || !errors.As(err, &apiErr) || apiErr.Code != "not_found" {
		t.Errorf("a missing alert: %v", err)
	}
	if _, err := c.ListRaisedAlerts(ListRaisedAlertsParams{Status: []string{"boom"}}); err == nil || !strings.Contains(err.Error(), "failed to list alerts") {
		t.Errorf("a failing list: %v", err)
	}
	if _, err := c.GetRaisedAlert("boom"); err == nil || !strings.Contains(err.Error(), "failed to read alert boom") {
		t.Errorf("a failing read: %v", err)
	}
}

// GetRaisedAlert decodes the one alert.
func TestGetRaisedAlert(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.URL.Path != "/api/cli/alerts/raised/al1" {
			t.Errorf("path %s", r.URL.Path)
		}
		row := raisedAlertRow()
		row["status"] = "resolved"
		row["resolved_reason"] = "recovered"
		_ = json.NewEncoder(w).Encode(map[string]any{"alert": row})
	}))
	a, err := c.GetRaisedAlert("al1")
	if err != nil {
		t.Fatal(err)
	}
	if a.Status != AlertStatusResolved || a.ResolvedReason == nil || *a.ResolvedReason != "recovered" {
		t.Errorf("decoded %+v", a)
	}
}
