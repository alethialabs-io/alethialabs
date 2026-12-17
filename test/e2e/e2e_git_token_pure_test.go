// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// e2eGitToken is the one reader of the nightly's git token, and the reason it exists is that the
// token now expires after an hour: the refresher's file must win over the env value whenever it
// holds a token, and a missing or empty file must fall back rather than serve nothing.
//
// UNTAGGED: env vars and a temp file — no cloud, no cluster, no credentials.
package e2e

import (
	"os"
	"path/filepath"
	"testing"
)

// TestE2EGitTokenPrefersTheRefreshedFile pins the precedence: file (when non-empty) over env.
func TestE2EGitTokenPrefersTheRefreshedFile(t *testing.T) {
	// Outside Actions, so the masker never prints a fake token into this test's own log.
	t.Setenv("GITHUB_ACTIONS", "")
	dir := t.TempDir()
	file := filepath.Join(dir, "e2e-git-token")

	cases := []struct {
		name     string
		env      string
		fileBody *string // nil ⇒ the file does not exist
		fileVar  string
		want     string
	}{
		{name: "no file var ⇒ env", env: "env-token", fileVar: "", want: "env-token"},
		{name: "file wins over env", env: "env-token", fileBody: ptr("file-token\n"), fileVar: file, want: "file-token"},
		{name: "empty file ⇒ env", env: "env-token", fileBody: ptr("  \n"), fileVar: file, want: "env-token"},
		{name: "missing file ⇒ env", env: "env-token", fileVar: filepath.Join(dir, "absent"), want: "env-token"},
		{name: "file alone is enough", env: "", fileBody: ptr("file-token"), fileVar: file, want: "file-token"},
		{name: "nothing ⇒ empty", env: "", fileVar: "", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_ = os.Remove(file)
			if tc.fileBody != nil {
				if err := os.WriteFile(file, []byte(*tc.fileBody), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv(envArgoGitToken, tc.env)
			t.Setenv(envArgoGitTokenFile, tc.fileVar)
			if got := e2eGitToken(); got != tc.want {
				t.Fatalf("e2eGitToken() = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestE2EGitTokenFollowsARefresh pins the property the refresher exists for: a token re-minted
// into the file after the first read is what the NEXT read serves.
func TestE2EGitTokenFollowsARefresh(t *testing.T) {
	t.Setenv("GITHUB_ACTIONS", "")
	file := filepath.Join(t.TempDir(), "e2e-git-token")
	t.Setenv(envArgoGitToken, "minute-0-token")
	t.Setenv(envArgoGitTokenFile, file)
	if err := os.WriteFile(file, []byte("minute-10-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := e2eGitToken(); got != "minute-10-token" {
		t.Fatalf("first read = %q, want minute-10-token", got)
	}
	if err := os.WriteFile(file, []byte("minute-20-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := e2eGitToken(); got != "minute-20-token" {
		t.Fatalf("read after a refresh = %q, want minute-20-token (a cached token would expire mid-run)", got)
	}
}

// TestT2ArgoReposSeesAFileOnlyToken: the A0.6 decision counts the refreshed file as a present token.
func TestT2ArgoReposSeesAFileOnlyToken(t *testing.T) {
	t.Setenv("GITHUB_ACTIONS", "")
	file := filepath.Join(t.TempDir(), "e2e-git-token")
	if err := os.WriteFile(file, []byte("file-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envArgoGitToken, "")
	t.Setenv(envArgoGitTokenFile, file)
	if !t2ArgoReposFromEnv().tokenPresent {
		t.Fatal("a token held only in ALETHIA_E2E_GIT_TOKEN_FILE must count as present")
	}
}
