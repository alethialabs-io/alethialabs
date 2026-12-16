// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestRunGitRepoToken_FailsClosed locks the refresher's startup contract: a half-specified invocation
// dies at startup instead of calling the wrong console or patching nothing.
func TestRunGitRepoToken_FailsClosed(t *testing.T) {
	ok := []string{"--binding-id", "b", "--console-url", "https://c.example", "--token-file", "/t", "--secret", "https://github.com/a/b=repo-apps-x"}
	without := func(flag string) []string {
		out := []string{}
		for i := 0; i < len(ok); i += 2 {
			if ok[i] != flag {
				out = append(out, ok[i], ok[i+1])
			}
		}
		return out
	}
	cases := []struct {
		name string
		args []string
		want string
	}{
		{"no binding", without("--binding-id"), "--binding-id is required"},
		{"no console", without("--console-url"), "--console-url must be"},
		{"console not http", append(without("--console-url"), "--console-url", "file:///x"), "--console-url must be"},
		{"no token file", without("--token-file"), "--token-file is required"},
		{"no secret", without("--secret"), "at least one --secret"},
		{"bad secret pair", append(without("--secret"), "--secret", "no-equals"), "<repo URL>=<secret name>"},
		{"bad secret name", append(without("--secret"), "--secret", "https://github.com/a/b=Bad_Name"), "not a Secret name"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := RunGitRepoToken(context.Background(), tc.args)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want one containing %q", err, tc.want)
			}
		})
	}
}

// TestGitRepoSecretFlags_SplitsOnLastEquals: a repo URL may carry '=' (a query string); a Secret
// name never does.
func TestGitRepoSecretFlags_SplitsOnLastEquals(t *testing.T) {
	f := gitRepoSecretFlags{}
	if err := f.Set("https://git.example/a?x=1=repo-apps-abc"); err != nil {
		t.Fatal(err)
	}
	if f["https://git.example/a?x=1"] != "repo-apps-abc" {
		t.Fatalf("parsed %v", f)
	}
}

// TestHTTPGitRepoMinter covers the console call: the ServiceAccount token is read from the file on
// every call and sent as a bearer; a 200 is a mint; a typed refusal keeps its code and retryable flag;
// an untyped 5xx is retryable and an untyped 4xx is not; an unreadable token file is retryable.
func TestHTTPGitRepoMinter(t *testing.T) {
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(tokenFile, []byte("sa-jwt-1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	exp := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	var status int
	var answer string
	var gotAuth, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/gitops/credentials/token" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		var b bytes.Buffer
		_, _ = b.ReadFrom(r.Body)
		gotBody = b.String()
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	}))
	defer srv.Close()
	mint := httpGitRepoMinter(srv.Client(), srv.URL, "binding-1", tokenFile)

	status, answer = 200, `{"token":"ghs_new","username":"x-access-token","expires_at":"`+exp.Format(time.RFC3339)+`"}`
	m, err := mint(context.Background(), "https://github.com/acme/apps")
	if err != nil || m.Token != "ghs_new" || !m.ExpiresAt.Equal(exp) || m.Username != "x-access-token" {
		t.Fatalf("mint = %+v, %v", m, err)
	}
	if gotAuth != "Bearer sa-jwt-1" {
		t.Errorf("Authorization = %q", gotAuth)
	}
	if !strings.Contains(gotBody, `"binding_id":"binding-1"`) || !strings.Contains(gotBody, `"repo":"https://github.com/acme/apps"`) {
		t.Errorf("body = %s", gotBody)
	}

	// The kubelet rotated the file: the next call sends the new token.
	if err := os.WriteFile(tokenFile, []byte("sa-jwt-2"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _ = mint(context.Background(), "r")
	if gotAuth != "Bearer sa-jwt-2" {
		t.Errorf("the token file was not re-read: %q", gotAuth)
	}

	for _, tc := range []struct {
		name      string
		status    int
		answer    string
		code      string
		retryable bool
	}{
		{"typed terminal", 403, `{"code":"repo_not_installed","retryable":false}`, "repo_not_installed", false},
		{"typed retryable", 503, `{"code":"mint_unavailable","retryable":true,"retry_after":60}`, "mint_unavailable", true},
		{"untyped 502", 502, `<html>bad gateway</html>`, "unknown", true},
		{"untyped 404", 404, ``, "unknown", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, answer = tc.status, tc.answer
			_, err := mint(context.Background(), "r")
			var me *gitRepoMintError
			if !errors.As(err, &me) || me.Code != tc.code || me.Retryable != tc.retryable {
				t.Fatalf("err = %#v, want code %q retryable %v", err, tc.code, tc.retryable)
			}
		})
	}

	_ = os.Remove(tokenFile)
	_, err = mint(context.Background(), "r")
	var me *gitRepoMintError
	if !errors.As(err, &me) || !me.Retryable || me.Code != "token_file_unreadable" {
		t.Fatalf("missing token file: err = %v", err)
	}
}

// TestGitRepoBackoff: retryable failures back off exponentially to the cap, with jitter, never sooner
// than a stated Retry-After; terminal ones wait the long backoff.
func TestGitRepoBackoff(t *testing.T) {
	mid := func() float64 { return 0.5 } // no jitter
	retry := &gitRepoMintError{Status: 503, Retryable: true}
	if got := gitRepoBackoff(retry, 0, mid); got != gitRepoRetryBase {
		t.Errorf("attempt 0 = %s", got)
	}
	if got := gitRepoBackoff(retry, 2, mid); got != 4*gitRepoRetryBase {
		t.Errorf("attempt 2 = %s", got)
	}
	if got := gitRepoBackoff(retry, 50, mid); got != gitRepoRetryCap {
		t.Errorf("attempt 50 = %s, want the cap", got)
	}
	if got := gitRepoBackoff(retry, 50, func() float64 { return 1 }); got > gitRepoRetryCap*12/10 {
		t.Errorf("jitter above +20%%: %s", got)
	}
	if got := gitRepoBackoff(&gitRepoMintError{Retryable: true, RetryAfter: 10 * time.Minute}, 0, mid); got != 10*time.Minute {
		t.Errorf("Retry-After ignored: %s", got)
	}
	if got := gitRepoBackoff(&gitRepoMintError{Status: 403}, 0, mid); got != gitRepoTerminalBackoff {
		t.Errorf("terminal = %s", got)
	}
	if got := gitRepoBackoff(errors.New("kubectl patch failed"), 0, mid); got != gitRepoRetryBase {
		t.Errorf("a patch failure is retryable: %s", got)
	}
}

// TestGitRepoNextRenewal: a renewal lands gitRepoRefreshLead before expiry, never sooner than the
// floor (a token that is already nearly expired does not spin the loop).
func TestGitRepoNextRenewal(t *testing.T) {
	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	if got := gitRepoNextRenewal(now.Add(time.Hour), now); !got.Equal(now.Add(40 * time.Minute)) {
		t.Errorf("one-hour token renews at %s", got)
	}
	if got := gitRepoNextRenewal(now.Add(time.Minute), now); !got.Equal(now.Add(tokenRefreshFloor)) {
		t.Errorf("near-expired token renews at %s, want the floor", got)
	}
}

// TestRunGitRepoTokenLoop_Once renews every repo once, patches each Secret with its own token, and
// keeps going past one repo's failure; the minted token never reaches the log.
func TestRunGitRepoTokenLoop_Once(t *testing.T) {
	secrets := map[string]string{
		"https://github.com/acme/apps":   "repo-apps-abc",
		"https://github.com/acme/charts": "repo-byo-def",
		"https://github.com/acme/gone":   "repo-byo-ghi",
	}
	mint := func(_ context.Context, repo string) (gitRepoMint, error) {
		if strings.HasSuffix(repo, "/gone") {
			return gitRepoMint{}, &gitRepoMintError{Status: 403, Code: "repo_not_installed"}
		}
		return gitRepoMint{Token: "ghs_" + repo[len(repo)-4:], Username: "x-access-token", ExpiresAt: time.Now().Add(time.Hour)}, nil
	}
	patched := map[string]string{}
	patch := func(_ context.Context, ns, secret, user, pass string, _ time.Time) error {
		if ns != "argocd" || user != "x-access-token" {
			t.Errorf("patch ns=%q user=%q", ns, user)
		}
		patched[secret] = pass
		return nil
	}
	var log bytes.Buffer
	err := runGitRepoTokenLoop(context.Background(), secrets, "argocd", mint, patch, true, &log)
	if err == nil || !strings.Contains(err.Error(), "repo-byo-ghi") {
		t.Fatalf("err = %v, want the gone repo's refusal", err)
	}
	if patched["repo-apps-abc"] != "ghs_apps" || patched["repo-byo-def"] != "ghs_arts" || len(patched) != 2 {
		t.Fatalf("patched %v", patched)
	}
	if strings.Contains(log.String(), "ghs_") {
		t.Error("a minted token reached the log")
	}
}

// TestRunGitRepoTokenLoop_StopsOnCancel: the long-running loop returns when the context ends.
func TestRunGitRepoTokenLoop_StopsOnCancel(t *testing.T) {
	prev := refreshTimer
	t.Cleanup(func() { refreshTimer = prev })
	ctx, cancel := context.WithCancel(context.Background())
	refreshTimer = func(time.Duration) <-chan time.Time {
		cancel()
		return make(chan time.Time)
	}
	mint := func(context.Context, string) (gitRepoMint, error) {
		return gitRepoMint{Token: "t", Username: "u", ExpiresAt: time.Now().Add(time.Hour)}, nil
	}
	patch := func(context.Context, string, string, string, string, time.Time) error { return nil }
	err := runGitRepoTokenLoop(ctx, map[string]string{"r": "s"}, "argocd", mint, patch, false, &bytes.Buffer{})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

// TestGitRepoPatchJSON: the patch sets the credential and the refreshed-at annotation and nothing
// else — never the Secret's type or url.
func TestGitRepoPatchJSON(t *testing.T) {
	at := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	var p struct {
		Metadata struct {
			Annotations map[string]string `json:"annotations"`
		} `json:"metadata"`
		Data map[string]string `json:"data"`
		Type *string           `json:"type"`
	}
	if err := json.Unmarshal([]byte(gitRepoPatchJSON("x-access-token", "ghs_new", at)), &p); err != nil {
		t.Fatal(err)
	}
	if p.Metadata.Annotations[gitRepoRefreshedAtAnnotation] != "2026-12-16T12:00:00Z" {
		t.Errorf("annotations = %v", p.Metadata.Annotations)
	}
	if len(p.Data) != 2 || p.Data["password"] != base64.StdEncoding.EncodeToString([]byte("ghs_new")) ||
		p.Data["username"] != base64.StdEncoding.EncodeToString([]byte("x-access-token")) {
		t.Errorf("data = %v", p.Data)
	}
	if p.Type != nil {
		t.Error("the patch must not touch the Secret's type")
	}
}

// TestPatchGitRepoSecret_TokenNeverOnArgv runs the real patcher against a stub kubectl: the token
// reaches kubectl only through a --patch-file, never argv.
func TestPatchGitRepoSecret_TokenNeverOnArgv(t *testing.T) {
	dir := t.TempDir()
	argvLog := filepath.Join(dir, "argv")
	stub := "#!/bin/sh\necho \"$@\" >> " + argvLog + "\nexit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "kubectl"), []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := patchGitRepoSecret(context.Background(), "argocd", "repo-apps-abc", "x-access-token", "ghs_secret_value", time.Now()); err != nil {
		t.Fatal(err)
	}
	argv, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(argv), "ghs_secret_value") {
		t.Fatal("the token reached kubectl's argv")
	}
	if !strings.Contains(string(argv), "patch secret repo-apps-abc -n argocd --type merge --patch-file") {
		t.Fatalf("argv = %s", argv)
	}
}
