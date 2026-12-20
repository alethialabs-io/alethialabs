// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The harness's git credential renewal (t2_git_cred_renew.go): which Secrets it touches, what it
// writes, and that an unchanged token is not re-written.
//
// UNTAGGED: injected lister and patcher — no cloud, no cluster, no credentials.
package e2e

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// TestRenewableRepoSecretsPicksOnlyGitTokenSecrets pins the selection: the apps and BYO git
// Secrets, never another repository credential.
func TestRenewableRepoSecretsPicksOnlyGitTokenSecrets(t *testing.T) {
	out := "secret/repo-apps-5021cea95dad\nsecret/helm-oci-ecr\nsecret/repo-byo-22e436f41e68\n\nsecret/repo-other\n"
	got := renewableRepoSecrets(out)
	want := []string{"repo-apps-5021cea95dad", "repo-byo-22e436f41e68"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("renewableRepoSecrets = %v, want %v", got, want)
	}
	if got := renewableRepoSecrets(""); len(got) != 0 {
		t.Fatalf("empty listing must select nothing, got %v", got)
	}
}

// TestRepoSecretPasswordPatchShape pins the patch: the password (base64) and the refreshed-at
// annotation, and NOT the username, which names the provider rather than the token.
func TestRepoSecretPasswordPatchShape(t *testing.T) {
	at := time.Date(2026, 12, 20, 18, 0, 0, 0, time.UTC)
	var p struct {
		Metadata struct {
			Annotations map[string]string `json:"annotations"`
		} `json:"metadata"`
		Data map[string]string `json:"data"`
	}
	if err := json.Unmarshal([]byte(repoSecretPasswordPatch("tok-1", at)), &p); err != nil {
		t.Fatalf("patch is not JSON: %v", err)
	}
	if got := p.Data["password"]; got != base64.StdEncoding.EncodeToString([]byte("tok-1")) {
		t.Fatalf("password = %q, want the base64 of the token", got)
	}
	if _, ok := p.Data["username"]; ok {
		t.Fatal("the patch must leave the username as the runner wrote it")
	}
	if got := p.Metadata.Annotations[argocd.RefreshedAtAnnotation]; got != "2026-12-20T18:00:00Z" {
		t.Fatalf("refreshed-at = %q", got)
	}
}

// TestGitCredRenewerWritesOnlyANewToken drives renewOnce across token changes and failures.
func TestGitCredRenewerWritesOnlyANewToken(t *testing.T) {
	token := "tok-1"
	var patched []string
	failPatch := false
	r := &gitCredRenewer{
		token: func() string { return token },
		list: func(context.Context) (string, error) {
			return "secret/repo-apps-a\nsecret/repo-byo-b\nsecret/unrelated\n", nil
		},
		patch: func(_ context.Context, name, patch string) error {
			if failPatch {
				return errors.New("forbidden")
			}
			if !strings.Contains(patch, base64.StdEncoding.EncodeToString([]byte(token))) {
				t.Errorf("patch for %s does not carry the current token", name)
			}
			patched = append(patched, name)
			return nil
		},
		now: func() time.Time { return time.Unix(0, 0) },
	}
	ctx := context.Background()

	if n, err := r.renewOnce(ctx); err != nil || n != 2 {
		t.Fatalf("first pass: n=%d err=%v, want 2 Secrets patched", n, err)
	}
	if !reflect.DeepEqual(patched, []string{"repo-apps-a", "repo-byo-b"}) {
		t.Fatalf("patched %v", patched)
	}
	if n, err := r.renewOnce(ctx); err != nil || n != 0 {
		t.Fatalf("unchanged token: n=%d err=%v, want nothing written", n, err)
	}

	// A failed write must be retried on the next pass, not remembered as done.
	token, failPatch = "tok-2", true
	if _, err := r.renewOnce(ctx); err == nil || !strings.Contains(err.Error(), "repo-apps-a") {
		t.Fatalf("a failed patch must surface naming the Secret, got %v", err)
	}
	if strings.Contains(r.last, "tok-2") {
		t.Fatal("a failed pass must not record the token as written")
	}
	failPatch = false
	if n, err := r.renewOnce(ctx); err != nil || n != 2 {
		t.Fatalf("retry after failure: n=%d err=%v, want 2", n, err)
	}

	// No token at all: nothing to write, and no listing either.
	token = ""
	r.list = func(context.Context) (string, error) { t.Fatal("must not list without a token"); return "", nil }
	if n, err := r.renewOnce(ctx); err != nil || n != 0 {
		t.Fatalf("empty token: n=%d err=%v", n, err)
	}
}

// TestStartArgoRepoCredRenewalIsOffWithoutATokenFile: a fixed token has nothing fresher to write,
// so without the refresher's file the renewal starts nothing (and stop is safe to call).
func TestStartArgoRepoCredRenewalIsOffWithoutATokenFile(t *testing.T) {
	t.Setenv(envArgoGitTokenFile, "")
	stop := startArgoRepoCredRenewal(context.Background(), "/nonexistent", func(string, ...any) {
		t.Fatal("nothing should be logged when renewal is off")
	})
	stop()
}
