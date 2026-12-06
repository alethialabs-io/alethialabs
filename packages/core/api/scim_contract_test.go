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
	"testing"
)

// The SCIM fixtures (#8659), generated from apps/console/lib/validations/cli-scim.ts, strict-decoded
// into the Go types the CLI uses, so a field added, removed or renamed on either side fails here.

// TestContract_Scim decodes each fixture into the type that reads it.
func TestContract_Scim(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"scim_status.json", &struct {
			Scim ScimStatus `json:"scim"`
		}{}},
		{"scim_connections.json", &struct {
			Connections []ScimConnection `json:"connections"`
		}{}},
		{"scim_events.json", &struct {
			Events []ScimConnectionEvent `json:"events"`
		}{}},
		{"scim_credential_issued.json", &struct {
			Credential ScimIssuedCredential `json:"credential"`
		}{}},
		{"scim_credential_revoked.json", &struct {
			Revoked bool `json:"revoked"`
		}{}},
		{"scim_connection_decommissioned.json", &struct {
			Decommissioned bool `json:"decommissioned"`
		}{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestScim_ClientCallsTheRoutes holds each client method to its route, method and body.
func TestScim_ClientCallsTheRoutes(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/scim":                                  "scim_status.json",
		"GET /api/cli/scim/connections":                      "scim_connections.json",
		"POST /api/cli/scim/connections":                     "scim_credential_issued.json",
		"GET /api/cli/scim/connections/c1/events":            "scim_events.json",
		"POST /api/cli/scim/connections/c1/credentials":      "scim_credential_issued.json",
		"DELETE /api/cli/scim/connections/c1/credentials/k1": "scim_credential_revoked.json",
		"DELETE /api/cli/scim/connections/c1":                "scim_connection_decommissioned.json",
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
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	if _, err := c.GetScimStatus(); err != nil {
		t.Fatalf("GetScimStatus: %v", err)
	}
	if _, err := c.ListScimConnections(); err != nil {
		t.Fatalf("ListScimConnections: %v", err)
	}
	issued, err := c.CreateScimConnection(ScimConnectRequest{Name: "Okta"})
	if err != nil || issued == nil || issued.Token == "" {
		t.Fatalf("CreateScimConnection = %+v, %v; want the issued credential with its token", issued, err)
	}
	if _, err := c.ListScimConnectionEvents("c1"); err != nil {
		t.Fatalf("ListScimConnectionEvents: %v", err)
	}
	if _, err := c.IssueScimCredential("c1", ScimCredentialRequest{ExpiresInDays: 90, Scopes: []string{"scim.users.read"}}); err != nil {
		t.Fatalf("IssueScimCredential: %v", err)
	}
	if err := c.RevokeScimCredential("c1", "k1"); err != nil {
		t.Fatalf("RevokeScimCredential: %v", err)
	}
	if err := c.DecommissionScimConnection("c1"); err != nil {
		t.Fatalf("DecommissionScimConnection: %v", err)
	}

	want := []call{
		{"GET", "/api/cli/scim", ""},
		{"GET", "/api/cli/scim/connections", ""},
		// The defaults are left to the control plane: only the required name is sent.
		{"POST", "/api/cli/scim/connections", `{"name":"Okta"}`},
		{"GET", "/api/cli/scim/connections/c1/events", ""},
		{"POST", "/api/cli/scim/connections/c1/credentials", `{"expires_in_days":90,"scopes":["scim.users.read"]}`},
		{"DELETE", "/api/cli/scim/connections/c1/credentials/k1", ""},
		{"DELETE", "/api/cli/scim/connections/c1", ""},
	}
	if len(got) != len(want) {
		t.Fatalf("calls = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("call %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

// TestScim_ClientWrapsEveryRefusal holds each method to returning the control plane's refusal, named
// for what failed, and no record.
func TestScim_ClientWrapsEveryRefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"sign_in_policy"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	errs := map[string]error{}
	_, errs["status"] = c.GetScimStatus()
	_, errs["list"] = c.ListScimConnections()
	_, errs["events"] = c.ListScimConnectionEvents("c1")
	_, errs["connect"] = c.CreateScimConnection(ScimConnectRequest{Name: "Okta"})
	_, errs["rotate"] = c.IssueScimCredential("c1", ScimCredentialRequest{})
	errs["revoke"] = c.RevokeScimCredential("c1", "k1")
	errs["disconnect"] = c.DecommissionScimConnection("c1")
	for name, err := range errs {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Code != "sign_in_policy" {
			t.Errorf("%s: err = %v, want the refusal with its code", name, err)
		}
	}
}
