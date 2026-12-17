// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
)

// bindingAPI is a JobAPI that also registers and deletes GitOps bindings, recording each request.
type bindingAPI struct {
	*mockAPI
	requests  []GitopsBindingRequest
	err       error
	deletes   int
	deleteErr error
}

// DeleteGitopsBinding counts the call and answers the configured error.
func (b *bindingAPI) DeleteGitopsBinding(string) error {
	b.deletes++
	return b.deleteErr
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

	w.completeGitopsBinding("job-1", binding, applied, nil, &stderr)
	if len(api.requests) != 1 || api.requests[0].Issuer != "https://oidc.example" ||
		!strings.Contains(string(api.requests[0].JWKS), `"kty":"RSA"`) || len(api.requests[0].Repos) != 1 {
		t.Fatalf("phase 2 = %+v", api.requests)
	}
	w.completeGitopsBinding("job-1", binding, notApplied, nil, &stderr)
	w.completeGitopsBinding("job-1", binding, none, nil, &stderr)
	w.completeGitopsBinding("job-1", nil, applied, nil, &stderr)
	w.completeGitopsBinding("job-1", binding, t.TempDir(), nil, &stderr) // no result.json
	if len(api.requests) != 1 {
		t.Fatalf("registered keys for a refresher that was not applied: %+v", api.requests)
	}
	api.err = errors.New("boom")
	w.completeGitopsBinding("job-1", binding, applied, nil, &stderr)
	if !strings.Contains(stderr.String(), "keys were not registered") {
		t.Errorf("a failed phase 2 must warn: %q", stderr.String())
	}
}

// writePlanResult writes a result.json carrying planResult into a fresh work dir.
func writePlanResult(t *testing.T, planResult string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "result.json"), []byte(`{"plan_result":`+planResult+`}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// TestCompleteGitopsBinding_RegistersOnlyTheWiredRepos (#9446): the keys are registered with the repos
// the stage wired, so the console mints tokens for no repo the refresher has no Secret for — a chart
// repo a placement registered, or one refused at admission.
func TestCompleteGitopsBinding_RegistersOnlyTheWiredRepos(t *testing.T) {
	binding := &provisioner.GitCredentialRefresher{BindingID: "bind-1", Repos: []string{"https://github.com/acme/apps", "https://github.com/acme/charts"}}
	dir := writePlanResult(t, `{"GitRefresher":{"issuer":"https://oidc.example","jwks":{"keys":[{"kty":"RSA"}]},"applied":true,"repos":["https://github.com/acme/apps"]}}`)
	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, api)
	w.completeGitopsBinding("job-1", binding, dir, nil, &bytes.Buffer{})
	if len(api.requests) != 1 || len(api.requests[0].Repos) != 1 || api.requests[0].Repos[0] != "https://github.com/acme/apps" {
		t.Fatalf("phase 2 = %+v, want only the wired apps repo", api.requests)
	}
}

// TestCompleteGitopsBinding_DeletesTheBindingWhenTheRefresherWasRemoved (#9446): a stage that removed
// the environment's refresher has the binding deleted, with or without one registered this deploy; a
// failed delete warns, and a console without the call is not reported.
func TestCompleteGitopsBinding_DeletesTheBindingWhenTheRefresherWasRemoved(t *testing.T) {
	removed := writePlanResult(t, `{"GitRefresher":{"applied":false,"removed":true}}`)
	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, api)
	var stderr bytes.Buffer

	w.completeGitopsBinding("job-1", nil, removed, nil, &stderr)
	w.completeGitopsBinding("job-1", &provisioner.GitCredentialRefresher{BindingID: "bind-1", Repos: []string{"r"}}, removed, nil, &stderr)
	if api.deletes != 2 || len(api.requests) != 0 {
		t.Fatalf("deletes %d, registrations %+v; want two deletes and no registration", api.deletes, api.requests)
	}
	if stderr.Len() != 0 {
		t.Errorf("a successful delete must say nothing: %q", stderr.String())
	}

	api.deleteErr = errGitopsBindingDeleteUnsupported
	w.completeGitopsBinding("job-1", nil, removed, nil, &stderr)
	if stderr.Len() != 0 {
		t.Errorf("a console without the call must not be reported: %q", stderr.String())
	}
	api.deleteErr = errors.New("409 job_not_running")
	w.completeGitopsBinding("job-1", nil, removed, nil, &stderr)
	if !strings.Contains(stderr.String(), "was not deleted") {
		t.Errorf("a failed delete must warn: %q", stderr.String())
	}

	// A stage that neither applied nor removed (it never reached the wiring) deletes nothing.
	before := api.deletes
	w.completeGitopsBinding("job-1", nil, writePlanResult(t, `{}`), nil, &stderr)
	if api.deletes != before {
		t.Error("deleted a binding the stage did not remove the refresher for")
	}
}

// TestRunnerAPIClient_DeleteGitopsBinding: 200 succeeds, a 404/405 with no typed code is a console
// without the route, and a typed refusal is an error naming its code.
func TestRunnerAPIClient_DeleteGitopsBinding(t *testing.T) {
	status, body := http.StatusOK, `{"deleted":true}`
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete || r.URL.Path != "/api/jobs/job-1/gitops-binding" {
			t.Errorf("got %s %s", r.Method, r.URL.Path)
		}
		rw.WriteHeader(status)
		_, _ = rw.Write([]byte(body))
	}))
	defer server.Close()
	client := NewRunnerAPIClient(server.URL, "w1", "tok1")

	if err := client.DeleteGitopsBinding("job-1"); err != nil {
		t.Fatalf("200: %v", err)
	}
	status, body = http.StatusMethodNotAllowed, ``
	if err := client.DeleteGitopsBinding("job-1"); !errors.Is(err, errGitopsBindingDeleteUnsupported) {
		t.Fatalf("405: %v", err)
	}
	status, body = http.StatusConflict, `{"code":"job_not_running"}`
	if err := client.DeleteGitopsBinding("job-1"); err == nil || !strings.Contains(err.Error(), "job_not_running") {
		t.Fatalf("409: %v", err)
	}
}
