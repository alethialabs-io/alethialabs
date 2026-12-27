// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// ListAlertDeliveries sends the filters and the page, and decodes the rows and the next cursor.
func TestListAlertDeliveries(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/alerts/deliveries" {
			t.Errorf("%s %s, want GET /api/cli/alerts/deliveries", r.Method, r.URL.Path)
		}
		q := r.URL.Query()
		if got := q["status"]; len(got) != 2 || got[0] != "failed" || got[1] != "dead" {
			t.Errorf("status = %v", got)
		}
		if q.Get("channel") != "ch1" || q.Get("cursor") != "c1" || q.Get("limit") != "10" {
			t.Errorf("query = %v", q)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"deliveries": []any{map[string]any{
				"id": "d1", "event": "system.deploy.failed", "title": "Deploy failed", "status": "dead",
				"attempts": 5, "last_error": "410 Gone", "created_at": "2026-12-26T09:00:00.000Z",
				"sent_at": nil, "channel_id": "ch1", "channel": "On-call",
			}},
			"next_cursor": "c2",
		})
	}))
	page, err := c.ListAlertDeliveries(ListAlertDeliveriesParams{
		Status: []string{"failed", "dead"}, ChannelID: "ch1", Cursor: "c1", Limit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Deliveries) != 1 || page.NextCursor == nil || *page.NextCursor != "c2" {
		t.Fatalf("decoded %+v", page)
	}
	d := page.Deliveries[0]
	if d.ID != "d1" || d.Attempts != 5 || d.SentAt != nil || d.Channel == nil || *d.Channel != "On-call" ||
		d.LastError == nil || *d.LastError != "410 Gone" {
		t.Errorf("decoded %+v", d)
	}
}

// A bare list sends no query string; an empty page decodes as an empty slice; an older control plane
// is told to upgrade, and any other failure is said as itself.
func TestListAlertDeliveries_BareAndErrors(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("status") {
		case "":
			if r.URL.RawQuery != "" {
				t.Errorf("query = %q, want none", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"deliveries":null,"next_cursor":null}`))
		case "old":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`<html>404</html>`))
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"down"}`))
		}
	}))
	page, err := c.ListAlertDeliveries(ListAlertDeliveriesParams{})
	if err != nil {
		t.Fatal(err)
	}
	if page.Deliveries == nil || len(page.Deliveries) != 0 || page.NextCursor != nil {
		t.Errorf("decoded %+v", page)
	}
	if _, err := c.ListAlertDeliveries(ListAlertDeliveriesParams{Status: []string{"old"}}); err == nil || !strings.Contains(err.Error(), "Upgrade the control plane") {
		t.Errorf("an older control plane: %v", err)
	}
	if _, err := c.ListAlertDeliveries(ListAlertDeliveriesParams{Status: []string{"boom"}}); err == nil || !strings.Contains(err.Error(), "failed to list alert deliveries") {
		t.Errorf("a failing list: %v", err)
	}
}
