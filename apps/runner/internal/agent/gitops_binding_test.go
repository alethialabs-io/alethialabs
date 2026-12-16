// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
)

// bindingAPI is a JobAPI that also registers GitOps bindings, recording each request.
type bindingAPI struct {
	*mockAPI
	requests []GitopsBindingRequest
	err      error
}

// RegisterGitopsBinding records the request and answers a fixed binding (or the configured error).
func (b *bindingAPI) RegisterGitopsBinding(_ string, req GitopsBindingRequest) (GitopsBinding, error) {
	b.requests = append(b.requests, req)
	if b.err != nil {
		return GitopsBinding{}, b.err
	}
	return GitopsBinding{BindingID: "bind-1", Audience: "https://c.example/api/gitops", ServiceAccount: "alethia-git-repo-token-abc", Namespace: "argocd"}, nil
}

// TestRegisterGitopsBinding_Phase1 registers the repos and hands the stage what it renders with; no
// repos, a refusing console or an API without the call registers nothing and never fails.
func TestRegisterGitopsBinding_Phase1(t *testing.T) {
	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example/"}, api)
	var stderr bytes.Buffer
	repos := []string{"https://github.com/acme/apps"}

	got := w.registerGitopsBinding("job-1", repos, &stderr)
	if got == nil || got.BindingID != "bind-1" || got.ServiceAccount != "alethia-git-repo-token-abc" ||
		got.ConsoleURL != "https://c.example" || len(got.Repos) != 1 {
		t.Fatalf("binding = %+v", got)
	}
	if len(api.requests) != 1 || api.requests[0].Issuer != "" || len(api.requests[0].JWKS) != 0 {
		t.Fatalf("phase 1 must send repos only: %+v", api.requests)
	}

	if w.registerGitopsBinding("job-1", nil, &stderr) != nil {
		t.Error("no repos must register nothing")
	}
	api.err = errors.New("409 console_url_unset")
	if w.registerGitopsBinding("job-1", repos, &stderr) != nil || !strings.Contains(stderr.String(), "not registered") {
		t.Errorf("a refusal must be a warning and no binding: %q", stderr.String())
	}
	plain := NewWithAPI(Config{AlethiaURL: "https://c.example"}, &mockAPI{})
	if plain.registerGitopsBinding("job-1", repos, &stderr) != nil {
		t.Error("an API without the call must register nothing")
	}
}

// TestRefresherConsoleURL: the refresher calls the console's public origin (from the audience), not
// the URL the runner happens to use.
func TestRefresherConsoleURL(t *testing.T) {
	if got := refresherConsoleURL("https://console.example/api/gitops", "http://console.internal:3000/"); got != "https://console.example" {
		t.Errorf("got %q", got)
	}
	if got := refresherConsoleURL("weird", "http://console.internal:3000/"); got != "http://console.internal:3000" {
		t.Errorf("fallback got %q", got)
	}
}

// TestCompleteGitopsBinding_Phase2 registers the cluster's issuer and keys only when the stage applied
// the refresher.
func TestCompleteGitopsBinding_Phase2(t *testing.T) {
	binding := &provisioner.GitCredentialRefresher{BindingID: "bind-1", Repos: []string{"https://github.com/acme/apps"}}
	write := func(t *testing.T, planResult string) string {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"plan_result":`+planResult+`}`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	applied := write(t, `{"GitRefresher":{"issuer":"https://oidc.example","jwks":{"keys":[{"kty":"RSA"}]},"applied":true}}`)
	notApplied := write(t, `{"GitRefresher":{"applied":false,"warning":"read keys"}}`)
	none := write(t, `{}`)

	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, api)
	var stderr bytes.Buffer

	w.completeGitopsBinding("job-1", binding, applied, &stderr)
	if len(api.requests) != 1 || api.requests[0].Issuer != "https://oidc.example" ||
		!strings.Contains(string(api.requests[0].JWKS), `"kty":"RSA"`) || len(api.requests[0].Repos) != 1 {
		t.Fatalf("phase 2 = %+v", api.requests)
	}
	w.completeGitopsBinding("job-1", binding, notApplied, &stderr)
	w.completeGitopsBinding("job-1", binding, none, &stderr)
	w.completeGitopsBinding("job-1", nil, applied, &stderr)
	w.completeGitopsBinding("job-1", binding, t.TempDir(), &stderr) // no result.json
	if len(api.requests) != 1 {
		t.Fatalf("registered keys for a refresher that was not applied: %+v", api.requests)
	}
	api.err = errors.New("boom")
	w.completeGitopsBinding("job-1", binding, applied, &stderr)
	if !strings.Contains(stderr.String(), "keys were not registered") {
		t.Errorf("a failed phase 2 must warn: %q", stderr.String())
	}
}
