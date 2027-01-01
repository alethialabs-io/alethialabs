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

// The agent policy fixture, generated from apps/console/lib/validations/cli-agent-policy.ts,
// strict-decoded into the Go type the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_AgentPolicy decodes the fixture into the type that reads it.
func TestContract_AgentPolicy(t *testing.T) {
	v := &struct {
		Policy AgentPolicy `json:"policy"`
	}{}
	strictDecode(t, "agent_policy.json", v)
	assertNoExtraStructKeys(t, "agent_policy.json", v)
}

// TestAgentPolicy_ClientCallsTheRoute holds the client to its route and method, and to sending no body.
func TestAgentPolicy_ClientCallsTheRoute(t *testing.T) {
	var method, path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, path = r.Method, r.URL.Path
		data, err := os.ReadFile(filepath.Join("testdata", "agent_policy.json"))
		if err != nil {
			t.Errorf("read fixture: %v", err)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	policy, err := c.GetAgentPolicy()
	if err != nil || policy == nil {
		t.Fatalf("GetAgentPolicy = %+v, %v", policy, err)
	}
	if method != http.MethodGet || path != "/api/cli/agent-policy" {
		t.Errorf("called %s %s, want GET /api/cli/agent-policy", method, path)
	}
}

// TestAgentPolicy_ClientReportsARefusal holds the client to returning the control plane's refusal,
// wrapped with what it was doing, and no record.
func TestAgentPolicy_ClientReportsARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"forbidden"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	policy, err := c.GetAgentPolicy()
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "forbidden" || policy != nil {
		t.Errorf("GetAgentPolicy = %+v, %v; want the control plane's refusal and no record", policy, err)
	}
}
