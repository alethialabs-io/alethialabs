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

// The sign-in policy fixtures (#8661), generated from apps/console/lib/validations/cli-sign-in-policy.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_SignInPolicy decodes each fixture into the type that reads it.
func TestContract_SignInPolicy(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"sign_in_policy.json", &struct {
			Policy SignInPolicy `json:"policy"`
		}{}},
		{"sign_in_policy_updated.json", &SignInPolicyUpdated{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestSignInPolicyChange_BodyNamesOnlyWhatChanges holds the body to the fields a change names, with
// a default lifetime sent as null.
func TestSignInPolicyChange_BodyNamesOnlyWhatChanges(t *testing.T) {
	on, off := true, false
	if got := (SignInPolicyChange{}).Body(); len(got) != 0 {
		t.Errorf("an empty change sent %v", got)
	}
	body := SignInPolicyChange{
		RequireSecondFactor: &on, PhishingResistantOnly: &off, RequireIdpMfa: &on,
		SessionMaxAge: &Lifetime{Minutes: 720}, SessionIdle: &Lifetime{Default: true},
	}.Body()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"require_idp_mfa_claim":true,"require_second_factor":true,"second_factor_phishing_resistant_only":false,"session_idle_minutes":null,"session_max_age_minutes":720}`
	if string(raw) != want {
		t.Errorf("body = %s, want %s", raw, want)
	}
}

// TestSignInPolicy_ClientCallsTheRoute holds each client method to its route, method and body.
func TestSignInPolicy_ClientCallsTheRoute(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/sign-in-policy": "sign_in_policy.json",
		"PUT /api/cli/sign-in-policy": "sign_in_policy_updated.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, call{r.Method, r.URL.RequestURI(), string(b)})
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

	policy, err := c.GetSignInPolicy()
	if err != nil || policy == nil {
		t.Fatalf("GetSignInPolicy = %+v, %v", policy, err)
	}
	proposed, err := c.GetSignInPolicyStepUp(true)
	if err != nil || proposed == nil {
		t.Fatalf("GetSignInPolicyStepUp = %+v, %v", proposed, err)
	}
	on := true
	updated, err := c.UpdateSignInPolicy(SignInPolicyChange{RequireSecondFactor: &on})
	if err != nil || updated == nil {
		t.Fatalf("UpdateSignInPolicy = %+v, %v", updated, err)
	}
	if len(got) != 3 {
		t.Fatalf("made %d calls, want 3: %v", len(got), got)
	}
	if got[1].method != "GET" || got[1].path != "/api/cli/sign-in-policy?proposed_phishing_resistant_only=true" {
		t.Errorf("the step-up read called %s %s", got[1].method, got[1].path)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(got[2].body), &body); err != nil {
		t.Fatalf("the change sent a body that is not an object: %s", got[2].body)
	}
	if body["require_second_factor"] != true || len(body) != 1 {
		t.Errorf("change body = %v, want only require_second_factor", body)
	}
}

// TestSignInPolicy_ClientReportsARefusal holds every client method to returning the control plane's
// refusal, wrapped with what it was doing, and no record.
func TestSignInPolicy_ClientReportsARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"sign_in_policy"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	calls := map[string]func() error{
		"get":     func() error { _, err := c.GetSignInPolicy(); return err },
		"step-up": func() error { _, err := c.GetSignInPolicyStepUp(false); return err },
		"set":     func() error { _, err := c.UpdateSignInPolicy(SignInPolicyChange{}); return err },
	}
	for name, call := range calls {
		var apiErr *APIError
		if err := call(); !errors.As(err, &apiErr) || apiErr.Code != "sign_in_policy" {
			t.Errorf("%s: err = %v, want the control plane's refusal", name, err)
		}
	}
}
