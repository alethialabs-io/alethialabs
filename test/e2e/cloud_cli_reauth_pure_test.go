// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The late re-sign-in before a T2 CLI call (cloud_cli_reauth.go): a token minted NOW for the right
// audience reaches the CLI, the refresher file is the azure fallback, and every path that cannot
// apply is a silent no-op rather than a failure.
//
// UNTAGGED: an httptest server stands in for the Actions token endpoint and the CLI is a recorder.
package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// reauthFixture is a fake Actions token endpoint, a fake environment and a CLI recorder.
type reauthFixture struct {
	env       map[string]string
	set       map[string]string
	calls     [][]string
	audiences []string
	mintFails bool
	runFails  bool
	awsOut    string
}

// newReauthFixture starts the fake token endpoint and returns the fixture and a cloudCLIReauth
// wired to it.
func newReauthFixture(t *testing.T) (*reauthFixture, cloudCLIReauth) {
	t.Helper()
	f := &reauthFixture{env: map[string]string{}, set: map[string]string{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "bearer req-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		aud := req.URL.Query().Get("audience")
		f.audiences = append(f.audiences, aud)
		if f.mintFails {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"value": "fresh-" + aud})
	}))
	t.Cleanup(srv.Close)
	f.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = srv.URL + "/token?api-version=2.0"
	f.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "req-token"
	r := cloudCLIReauth{
		getenv:     func(k string) string { return f.env[k] },
		setenv:     func(k, v string) error { f.set[k] = v; return nil },
		httpClient: srv.Client(),
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			f.calls = append(f.calls, append([]string{name}, args...))
			if f.runFails {
				return nil, errors.New(name + " failed")
			}
			if name == "aws" {
				return []byte(f.awsOut), nil
			}
			return nil, nil
		},
	}
	return f, r
}

// argAfter returns the argument that follows flag in call, or "".
func argAfter(call []string, flag string) string {
	for i := 0; i+1 < len(call); i++ {
		if call[i] == flag {
			return call[i+1]
		}
	}
	return ""
}

// TestRefreshAzureSignsInWithAFreshToken pins run 50857767023's fix: the az CLI is signed in with a
// token minted for the AzureADTokenExchange audience at the moment of the call, not the file's.
func TestRefreshAzureSignsInWithAFreshToken(t *testing.T) {
	f, r := newReauthFixture(t)
	file := filepath.Join(t.TempDir(), "fed")
	if err := os.WriteFile(file, []byte("file-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.env["AZURE_CLIENT_ID"], f.env["AZURE_TENANT_ID"], f.env["ARM_SUBSCRIPTION_ID"] = "cid", "tid", "sub"
	f.env["AZURE_FEDERATED_TOKEN_FILE"] = file

	did, err := r.refresh(context.Background(), "azure")
	if err != nil || did == "" {
		t.Fatalf("refresh = (%q, %v), want a re-login", did, err)
	}
	if len(f.audiences) != 1 || f.audiences[0] != azureFederatedAudience {
		t.Fatalf("minted for %v, want [%s]", f.audiences, azureFederatedAudience)
	}
	if len(f.calls) != 2 {
		t.Fatalf("calls = %v, want az login then az account set", f.calls)
	}
	login := f.calls[0]
	if login[0] != "az" || login[1] != "login" || argAfter(login, "--federated-token") != "fresh-"+azureFederatedAudience ||
		argAfter(login, "--username") != "cid" || argAfter(login, "--tenant") != "tid" {
		t.Fatalf("az login argv = %v", login)
	}
	if strings.Join(f.calls[1], " ") != "az account set --subscription sub" {
		t.Fatalf("second call = %v", f.calls[1])
	}
}

// TestRefreshAzureFallsBackToTheRefresherFile: a failed mint still signs in, from the file the
// nightly's refresher keeps fresh.
func TestRefreshAzureFallsBackToTheRefresherFile(t *testing.T) {
	f, r := newReauthFixture(t)
	f.mintFails = true
	file := filepath.Join(t.TempDir(), "fed")
	if err := os.WriteFile(file, []byte("file-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.env["AZURE_CLIENT_ID"], f.env["AZURE_TENANT_ID"] = "cid", "tid"
	f.env["AZURE_FEDERATED_TOKEN_FILE"] = file

	if _, err := r.refresh(context.Background(), "azure"); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if len(f.calls) != 1 || argAfter(f.calls[0], "--federated-token") != "file-token" {
		t.Fatalf("calls = %v, want one az login with the file token", f.calls)
	}
}

// TestRefreshAzureFailureIsReportedWithoutTheToken: a failed az login is an error, and the error
// must not carry the assertion.
func TestRefreshAzureFailureIsReportedWithoutTheToken(t *testing.T) {
	f, r := newReauthFixture(t)
	f.runFails = true
	f.env["AZURE_CLIENT_ID"], f.env["AZURE_TENANT_ID"] = "cid", "tid"
	_, err := r.refresh(context.Background(), "azure")
	if err == nil {
		t.Fatal("a failed az login returned no error")
	}
	if strings.Contains(err.Error(), "fresh-") {
		t.Fatalf("error carries the token: %v", err)
	}
}

// TestRefreshAWSExportsTheNewSession: the role is re-assumed with a token minted for
// sts.amazonaws.com, and the three keys land in the environment later CLI calls inherit.
func TestRefreshAWSExportsTheNewSession(t *testing.T) {
	f, r := newReauthFixture(t)
	f.env[envAWSReassumeRoleARN] = "arn:aws:iam::123456789012:role/e2e"
	f.env["GITHUB_RUN_ID"] = "42"
	f.awsOut = `{"Credentials":{"AccessKeyId":"AKNEW","SecretAccessKey":"SKNEW","SessionToken":"STNEW"}}`

	did, err := r.refresh(context.Background(), "aws")
	if err != nil || did == "" {
		t.Fatalf("refresh = (%q, %v)", did, err)
	}
	if len(f.audiences) != 1 || f.audiences[0] != awsWebIdentityAudience {
		t.Fatalf("minted for %v, want [%s]", f.audiences, awsWebIdentityAudience)
	}
	call := f.calls[0]
	if argAfter(call, "--role-arn") != "arn:aws:iam::123456789012:role/e2e" ||
		argAfter(call, "--web-identity-token") != "fresh-"+awsWebIdentityAudience ||
		argAfter(call, "--role-session-name") != "e2e-42-reauth" {
		t.Fatalf("aws argv = %v", call)
	}
	want := map[string]string{"AWS_ACCESS_KEY_ID": "AKNEW", "AWS_SECRET_ACCESS_KEY": "SKNEW", "AWS_SESSION_TOKEN": "STNEW"}
	for k, v := range want {
		if f.set[k] != v {
			t.Fatalf("%s = %q, want %q (all set: %v)", k, f.set[k], v, f.set)
		}
	}
}

// TestRefreshAWSRefusesAnEmptySession: a response with no keys is an error, and nothing is set.
func TestRefreshAWSRefusesAnEmptySession(t *testing.T) {
	f, r := newReauthFixture(t)
	f.env[envAWSReassumeRoleARN] = "arn:aws:iam::123456789012:role/e2e"
	f.awsOut = `{"Credentials":{}}`
	if _, err := r.refresh(context.Background(), "aws"); err == nil {
		t.Fatal("an empty session was accepted")
	}
	if len(f.set) != 0 {
		t.Fatalf("set %v on a failed re-assume", f.set)
	}
}

// TestRefreshIsANoOpWhereItDoesNotApply: no opt-in, no Actions token endpoint, or a cloud whose CLI
// refreshes itself — no CLI call, no error.
func TestRefreshIsANoOpWhereItDoesNotApply(t *testing.T) {
	cases := []struct {
		name     string
		provider string
		prep     func(f *reauthFixture)
	}{
		{"azure without client/tenant", "azure", func(*reauthFixture) {}},
		{"aws without the opt-in role var", "aws", func(*reauthFixture) {}},
		{"aws outside Actions", "aws", func(f *reauthFixture) {
			f.env[envAWSReassumeRoleARN] = "arn:aws:iam::123456789012:role/e2e"
			delete(f.env, "ACTIONS_ID_TOKEN_REQUEST_URL")
		}},
		{"azure outside Actions with no file", "azure", func(f *reauthFixture) {
			f.env["AZURE_CLIENT_ID"], f.env["AZURE_TENANT_ID"] = "cid", "tid"
			delete(f.env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")
		}},
		{"gcp refreshes itself", "gcp", func(*reauthFixture) {}},
		{"hetzner", "hetzner", func(*reauthFixture) {}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, r := newReauthFixture(t)
			tc.prep(f)
			did, err := r.refresh(context.Background(), tc.provider)
			if err != nil || did != "" || len(f.calls) != 0 || len(f.set) != 0 {
				t.Fatalf("refresh = (%q, %v), calls %v, set %v — want a silent no-op", did, err, f.calls, f.set)
			}
		})
	}
}
