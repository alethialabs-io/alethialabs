// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The connections fixtures, generated from apps/console/lib/validations/cli-connections.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_Connections decodes each fixture into the type that reads it.
func TestContract_Connections(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"connections.json", &ConnectionList{}},
		{"connection_connected.json", &struct {
			Connected ConnectionConnected `json:"connected"`
		}{}},
		{"connection_renamed.json", &struct {
			Renamed ConnectionRenamed `json:"renamed"`
		}{}},
		{"connection_disconnected.json", &struct {
			Disconnected ConnectionDisconnected `json:"disconnected"`
		}{}},
		{"agent_connections.json", &struct {
			AgentConnections []AgentConnection `json:"agent_connections"`
		}{}},
		{"agent_connection_revoked.json", &struct {
			Revoked struct {
				ID string `json:"id"`
			} `json:"revoked"`
		}{}},
		{"connection.json", &struct {
			Connection Connection `json:"connection"`
		}{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestConnections_ClientCallsTheRoute holds each client method to its route, and a route the control
// plane does not have to a 404 the caller can recognise.
func TestConnections_ClientCallsTheRoute(t *testing.T) {
	var paths []string
	fixture := map[string]string{
		"/api/cli/connections":             "connections.json",
		"/api/cli/connections/link:github": "connection.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.Method+" "+r.URL.EscapedPath())
		name, ok := fixture[r.URL.Path]
		if !ok || r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Errorf("read %s: %v", name, err)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	list, err := c.ListConnections()
	if err != nil || len(list) != 1 || list[0].Kind == "" || list[0].State == "" {
		t.Fatalf("ListConnections = %+v, %v", list, err)
	}
	one, err := c.GetConnection("link:github")
	if err != nil || one == nil || one.ID == "" {
		t.Fatalf("GetConnection = %+v, %v", one, err)
	}
	_, err = c.GetConnection("nope")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusNotFound {
		t.Fatalf("GetConnection(nope) = %v, want a 404 APIError", err)
	}
	if len(paths) != 3 || paths[0] != "GET /api/cli/connections" {
		t.Fatalf("paths = %v", paths)
	}
}

// TestConnections_WritesCallTheirRoutes holds each write to its method, route and body — and the
// connect body to carrying the fields it was given and nothing else.
func TestConnections_WritesCallTheirRoutes(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"POST /api/cli/connections":                 "connection_connected.json",
		"PATCH /api/cli/connections/ci-1":           "connection_renamed.json",
		"DELETE /api/cli/connections/cred-1":        "connection_disconnected.json",
		"GET /api/cli/agent-connections":            "agent_connections.json",
		"DELETE /api/cli/agent-connections/grant-1": "agent_connection_revoked.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, call{r.Method, r.URL.Path, string(b)})
		name, ok := fixture[r.Method+" "+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Errorf("read %s: %v", name, err)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	if res, err := c.ConnectConnector("cloudflare", map[string]string{"api_token": "t0k"}); err != nil || res == nil {
		t.Fatalf("ConnectConnector = %+v, %v", res, err)
	}
	if res, err := c.RenameCloudAccount("ci-1", "prod"); err != nil || res == nil {
		t.Fatalf("RenameCloudAccount = %+v, %v", res, err)
	}
	if res, err := c.DisconnectConnector("cred-1"); err != nil || res == nil {
		t.Fatalf("DisconnectConnector = %+v, %v", res, err)
	}
	if list, err := c.ListAgentConnections(); err != nil || len(list) != 1 {
		t.Fatalf("ListAgentConnections = %+v, %v", list, err)
	}
	if err := c.RevokeAgentConnection("grant-1"); err != nil {
		t.Fatalf("RevokeAgentConnection = %v", err)
	}
	if len(got) != 5 {
		t.Fatalf("made %d calls, want 5: %v", len(got), got)
	}
	var connect map[string]any
	if err := json.Unmarshal([]byte(got[0].body), &connect); err != nil || len(connect) != 2 || connect["slug"] != "cloudflare" {
		t.Errorf("connect body = %s", got[0].body)
	}
	if got[1].body != `{"name":"prod"}` {
		t.Errorf("rename body = %s", got[1].body)
	}
}

// TestConnections_EveryCallReportsAFailure holds each call to returning the control plane's refusal
// rather than an empty answer.
func TestConnections_EveryCallReportsAFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"down"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	calls := map[string]func() error{
		"ListConnections":       func() error { _, err := c.ListConnections(); return err },
		"GetConnection":         func() error { _, err := c.GetConnection("c1"); return err },
		"ConnectConnector":      func() error { _, err := c.ConnectConnector("cloudflare", map[string]string{}); return err },
		"RenameCloudAccount":    func() error { _, err := c.RenameCloudAccount("ci-1", "prod"); return err },
		"DisconnectConnector":   func() error { _, err := c.DisconnectConnector("cred-1"); return err },
		"ListAgentConnections":  func() error { _, err := c.ListAgentConnections(); return err },
		"RevokeAgentConnection": func() error { return c.RevokeAgentConnection("grant-1") },
	}
	for name, call := range calls {
		var apiErr *APIError
		if err := call(); !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusInternalServerError {
			t.Errorf("%s: err = %v, want the 500", name, err)
		}
	}
}
