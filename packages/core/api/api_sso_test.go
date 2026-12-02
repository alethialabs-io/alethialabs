// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// --- SSO provider writes ---

func TestCreateSsoProvider_SendsTheSpecAndReadsTheRecord(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != "POST" || r.URL.Path != "/api/cli/sso" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		want := map[string]string{
			"type": "oidc", "provider_id": "okta", "domain": "acme.com",
			"issuer": "https://acme.okta.com", "client_id": "0oa1", "client_secret": "s3cret",
		}
		if len(body) != len(want) {
			t.Errorf("body carries %d fields, want %d (empty fields must be left out): %+v", len(body), len(want), body)
		}
		for k, v := range want {
			if body[k] != v {
				t.Errorf("body[%q] = %q, want %q", k, body[k], v)
			}
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"sso_provider": map[string]any{
				"id": "s1", "provider_type": "oidc", "domain": "acme.com",
				"issuer": "https://acme.okta.com", "enabled": false,
			},
			"domain_verification": map[string]any{"record": "_alethia-sso-okta", "token": "tok-1"},
		})
	}))
	provider, record, err := client.CreateSsoProvider(SsoProviderSpec{
		Type: "oidc", ProviderID: "okta", Domain: "acme.com", Issuer: "https://acme.okta.com",
		ClientID: "0oa1", ClientSecret: "s3cret",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if provider == nil || provider.ID != "s1" || provider.Enabled {
		t.Errorf("unexpected provider: %+v", provider)
	}
	if record == nil || record.Record != "_alethia-sso-okta" || record.Token != "tok-1" {
		t.Errorf("unexpected record: %+v", record)
	}
}

func TestCreateSsoProvider_WrapsTheRefusal(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "SSO provider with this providerId already exists"})
	}))
	_, _, err := client.CreateSsoProvider(SsoProviderSpec{Type: "saml", ProviderID: "okta"})
	if err == nil {
		t.Fatal("want an error for a 409")
	}
	if !strings.Contains(err.Error(), "failed to register SSO provider") ||
		!strings.Contains(err.Error(), "already exists") {
		t.Errorf("error should name the action and carry the server's sentence: %v", err)
	}
}

func TestUpdateSsoProvider_PatchesOnlyTheFieldsSet(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPatch || r.URL.Path != "/api/cli/sso/s1" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		if len(body) != 2 || body["cert"] != "NEW" || body["mapping_name"] != "cn" {
			t.Errorf("unexpected body: %+v", body)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"sso_provider": map[string]any{
				"id": "s1", "provider_type": "saml", "domain": "acme.com", "issuer": "https://sp", "enabled": true,
			},
		})
	}))
	provider, err := client.UpdateSsoProvider("s1", SsoProviderChange{Cert: "NEW", MappingName: "cn"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if provider == nil || provider.ProviderType != "saml" || !provider.Enabled {
		t.Errorf("unexpected provider: %+v", provider)
	}
}

func TestUpdateSsoProvider_EscapesTheIdAndWrapsTheRefusal(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.EscapedPath() != "/api/cli/sso/a%2Fb" {
			t.Errorf("id not escaped: %s", r.URL.EscapedPath())
		}
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "Provider not found"})
	}))
	_, err := client.UpdateSsoProvider("a/b", SsoProviderChange{Domain: "x.io"})
	if err == nil || !strings.Contains(err.Error(), "failed to update SSO provider") {
		t.Errorf("want a wrapped refusal, got %v", err)
	}
}

func TestDeleteSsoProvider(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != "DELETE" || r.URL.Path != "/api/cli/sso/s1" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	}))
	if err := client.DeleteSsoProvider("s1"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	refusing := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "Single Sign-On requires an Enterprise plan."})
	}))
	err := refusing.DeleteSsoProvider("s1")
	if err == nil || !strings.Contains(err.Error(), "failed to delete SSO provider") {
		t.Errorf("want a wrapped refusal, got %v", err)
	}
}

func TestDoPatch_RefusesWhatItCannotSend(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("nothing should be sent, got %s %s", r.Method, r.URL.Path)
	}))
	if err := client.doPatch(client.baseURL+"/cli/sso/s1", make(chan int), nil); err == nil ||
		!strings.Contains(err.Error(), "marshal") {
		t.Errorf("an unmarshalable payload: err = %v", err)
	}
	if err := client.doPatch("http://bad host\x7f/x", SsoProviderChange{}, nil); err == nil ||
		!strings.Contains(err.Error(), "create request") {
		t.Errorf("a malformed endpoint: err = %v", err)
	}
}

func TestDoPatch_AnswerWithNoResultWanted(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	if err := client.doPatch(client.baseURL+"/cli/sso/s1", SsoProviderChange{Domain: "x.io"}, nil); err != nil {
		t.Errorf("err = %v", err)
	}
}

func TestTeamMembers_WrapTheRefusal(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "Team not found."})
	}))
	if _, err := client.ListTeamMembers("o1", "t1"); err == nil || !strings.Contains(err.Error(), "failed to list team members") {
		t.Errorf("list: err = %v", err)
	}
	if err := client.RemoveTeamMember("o1", "t1", "u1"); err == nil || !strings.Contains(err.Error(), "failed to remove team member") {
		t.Errorf("remove: err = %v", err)
	}
}
