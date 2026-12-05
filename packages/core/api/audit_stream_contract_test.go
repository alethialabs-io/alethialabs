// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The audit-stream fixtures (#8660), generated from apps/console/lib/validations/cli-audit-stream.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_AuditStream decodes each fixture into the type that reads it.
func TestContract_AuditStream(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"audit_stream_status.json", &struct {
			AuditStream AuditStreamStatus `json:"audit_stream"`
		}{}},
		{"audit_stream_destinations.json", &struct {
			Destinations []AuditStreamDestination `json:"destinations"`
		}{}},
		{"audit_stream_destination.json", &struct {
			Destination AuditStreamDestination `json:"destination"`
		}{}},
		{"audit_stream_destination_deleted.json", &struct {
			Deleted bool `json:"deleted"`
		}{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestAuditStream_ClientCallsTheRoutes holds each client method to its route, method and body.
func TestAuditStream_ClientCallsTheRoutes(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/audit-stream":                             "audit_stream_status.json",
		"GET /api/cli/audit-stream/destinations":                "audit_stream_destinations.json",
		"POST /api/cli/audit-stream/destinations":               "audit_stream_destination.json",
		"PATCH /api/cli/audit-stream/destinations/d1":           "audit_stream_destination.json",
		"POST /api/cli/audit-stream/destinations/d1/revalidate": "audit_stream_destination.json",
		"PUT /api/cli/audit-stream/destinations/d1/enabled":     "audit_stream_destination.json",
		"DELETE /api/cli/audit-stream/destinations/d1":          "audit_stream_destination_deleted.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, call{r.Method, r.URL.Path, string(b)})
		name, ok := fixture[r.Method+" "+r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Errorf("read %s: %v", name, err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	if s, err := c.GetAuditStreamStatus(); err != nil || s == nil {
		t.Fatalf("GetAuditStreamStatus = %+v, %v", s, err)
	}
	if ds, err := c.ListAuditStreamDestinations(); err != nil || len(ds) != 1 {
		t.Fatalf("ListAuditStreamDestinations = %+v, %v", ds, err)
	}
	created, err := c.CreateAuditStreamDestination(AuditStreamDestinationRequest{
		Name: "SIEM", Config: &AuditStreamConfig{Kind: "webhook", URL: "https://siem.example/in", Format: "ndjson"}, Secret: "0123456789abcdef",
	})
	if err != nil || created == nil {
		t.Fatalf("CreateAuditStreamDestination = %+v, %v", created, err)
	}
	if _, err := c.UpdateAuditStreamDestination("d1", AuditStreamDestinationRequest{Name: "Renamed"}); err != nil {
		t.Fatalf("UpdateAuditStreamDestination: %v", err)
	}
	if _, err := c.RevalidateAuditStreamDestination("d1"); err != nil {
		t.Fatalf("RevalidateAuditStreamDestination: %v", err)
	}
	if _, err := c.SetAuditStreamDestinationEnabled("d1", false); err != nil {
		t.Fatalf("SetAuditStreamDestinationEnabled: %v", err)
	}
	if err := c.DeleteAuditStreamDestination("d1"); err != nil {
		t.Fatalf("DeleteAuditStreamDestination: %v", err)
	}

	want := []call{
		{"GET", "/api/cli/audit-stream", ""},
		{"GET", "/api/cli/audit-stream/destinations", ""},
		{"POST", "/api/cli/audit-stream/destinations",
			`{"name":"SIEM","config":{"kind":"webhook","url":"https://siem.example/in","format":"ndjson"},"secret":"0123456789abcdef"}`},
		// An edit sends only what changes: no config, and no secret, so the stored one is kept.
		{"PATCH", "/api/cli/audit-stream/destinations/d1", `{"name":"Renamed"}`},
		{"POST", "/api/cli/audit-stream/destinations/d1/revalidate", "{}"},
		{"PUT", "/api/cli/audit-stream/destinations/d1/enabled", `{"enabled":false}`},
		{"DELETE", "/api/cli/audit-stream/destinations/d1", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("calls = %v, want %v", got, want)
	}
	for i := range want {
		if strings.TrimSpace(got[i].body) != want[i].body || got[i].method != want[i].method || got[i].path != want[i].path {
			t.Errorf("call %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// TestAuditStream_ClientWrapsEveryRefusal holds each method to returning the control plane's
// refusal, named for what failed, and no record.
func TestAuditStream_ClientWrapsEveryRefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"sign_in_policy"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	errs := map[string]error{}
	_, errs["status"] = c.GetAuditStreamStatus()
	_, errs["list"] = c.ListAuditStreamDestinations()
	_, errs["create"] = c.CreateAuditStreamDestination(AuditStreamDestinationRequest{})
	_, errs["update"] = c.UpdateAuditStreamDestination("d1", AuditStreamDestinationRequest{})
	_, errs["revalidate"] = c.RevalidateAuditStreamDestination("d1")
	_, errs["pause"] = c.SetAuditStreamDestinationEnabled("d1", false)
	_, errs["resume"] = c.SetAuditStreamDestinationEnabled("d1", true)
	errs["delete"] = c.DeleteAuditStreamDestination("d1")
	for name, err := range errs {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Code != "sign_in_policy" {
			t.Errorf("%s: err = %v, want the refusal with its code", name, err)
		}
		if name == "pause" && !strings.Contains(err.Error(), "pause") || name == "resume" && !strings.Contains(err.Error(), "resume") {
			t.Errorf("%s: err = %v, want it named for what failed", name, err)
		}
	}
}
