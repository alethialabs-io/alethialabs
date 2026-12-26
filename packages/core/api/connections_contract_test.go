// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"errors"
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
		{"connections.json", &struct {
			Connections []Connection `json:"connections"`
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
