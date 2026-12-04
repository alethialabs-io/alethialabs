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

// The enforced SSO policy fixtures (#8657), generated from apps/console/lib/validations/cli-sso-policy.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_SsoPolicy decodes each fixture into the type that reads it.
func TestContract_SsoPolicy(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"sso_policy.json", &struct {
			Policy SsoPolicy `json:"policy"`
		}{}},
		{"sso_policy_updated.json", &SsoPolicyUpdated{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestSsoPolicy_ClientCallsTheRoute holds each client method to its route, method and body.
func TestSsoPolicy_ClientCallsTheRoute(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/sso-policy": "sso_policy.json",
		"PUT /api/cli/sso-policy": "sso_policy_updated.json",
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

	policy, err := c.GetSsoPolicy()
	if err != nil || policy == nil || !policy.OwnerEmailCodeBypass {
		t.Fatalf("GetSsoPolicy = %+v, %v", policy, err)
	}
	updated, err := c.SetSsoEnforcement(true)
	if err != nil || updated == nil {
		t.Fatalf("SetSsoEnforcement = %+v, %v", updated, err)
	}
	if len(got) != 2 {
		t.Fatalf("made %d calls, want 2: %v", len(got), got)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(got[1].body), &body); err != nil {
		t.Fatalf("the switch sent a body that is not an object: %s", got[1].body)
	}
	if body["enforced"] != true || body["owner_email_code_bypass"] != true || len(body) != 2 {
		t.Errorf("switch body = %v, want enforced and the owners' email-code entry kept", body)
	}
}

// TestSsoPolicy_ClientReportsARefusal holds every client method to returning the control plane's
// refusal, wrapped with what it was doing, and no record.
func TestSsoPolicy_ClientReportsARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"sign_in_policy"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	calls := map[string]func() error{
		"get": func() error { _, err := c.GetSsoPolicy(); return err },
		"on":  func() error { _, err := c.SetSsoEnforcement(true); return err },
		"off": func() error { _, err := c.SetSsoEnforcement(false); return err },
	}
	for name, call := range calls {
		var apiErr *APIError
		if err := call(); !errors.As(err, &apiErr) || apiErr.Code != "sign_in_policy" {
			t.Errorf("%s: err = %v, want the control plane's refusal", name, err)
		}
	}
}
