// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

const (
	refresherAppsRepo  = "https://github.com/acme/apps"
	refresherChartRepo = "https://github.com/acme/charts"
)

// testRefresher is the binding the runner registered for an apps repo and a chart repo.
func testRefresher() *GitCredentialRefresher {
	return &GitCredentialRefresher{
		BindingID:      "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10",
		Audience:       "https://console.example.com/api/gitops",
		ServiceAccount: "alethia-git-repo-token-0123456789ab",
		ConsoleURL:     "https://console.example.com",
		Repos:          []string{refresherAppsRepo, refresherChartRepo},
	}
}

// stubRefresherSeams replaces the cluster read, the apply and the image for one test.
func stubRefresherSeams(t *testing.T, readErr error) *[]string {
	t.Helper()
	prevRead, prevApply, prevImage := readClusterServiceAccountKeys, applyGitRefresherManifest, gitRefresherImage
	t.Cleanup(func() {
		readClusterServiceAccountKeys, applyGitRefresherManifest, gitRefresherImage = prevRead, prevApply, prevImage
	})
	applied := []string{}
	readClusterServiceAccountKeys = func(context.Context) (string, json.RawMessage, error) {
		if readErr != nil {
			return "", nil, readErr
		}
		return "https://oidc.eks.eu-west-1.amazonaws.com/id/X", json.RawMessage(`{"keys":[{"kty":"RSA","kid":"k","n":"n","e":"AQAB"}]}`), nil
	}
	applyGitRefresherManifest = func(m string, _, _ io.Writer) error {
		applied = append(applied, m)
		return nil
	}
	gitRefresherImage = func() string { return "img:1" }
	return &applied
}

// TestRefresherSecrets pairs each registered repo with the Secret the deploy wrote, and leaves out a
// repo it wrote none for — the refresher would otherwise fail every renewal on a missing Secret.
func TestRefresherSecrets(t *testing.T) {
	r := testRefresher()
	got := refresherSecrets(r, refresherAppsRepo, "repo-apps-abc", map[string]bool{refresherChartRepo: true})
	want := []manifests.GitRepoSecret{
		{RepoURL: refresherAppsRepo, SecretName: "repo-apps-abc"},
		{RepoURL: refresherChartRepo, SecretName: argocd.ByoRepoSecretName(refresherChartRepo)},
	}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("got %v, want %v", got, want)
	}
	// No binding registered (most deploys): nothing to pair, and no panic.
	if got := refresherSecrets(nil, refresherAppsRepo, "repo-apps-abc", nil); got != nil {
		t.Fatalf("got %v, want none", got)
	}
	// No apps Secret written (a public apps repo) and no chart credential: nothing to renew.
	if got := refresherSecrets(r, refresherAppsRepo, "", nil); len(got) != 0 {
		t.Fatalf("got %v, want none", got)
	}
}

// TestByoCredentialedRepos: only a git-source chart repo that got its own token counts.
func TestByoCredentialedRepos(t *testing.T) {
	vc := &types.ProjectConfig{AddOns: []types.AddOnInstall{
		{Source: "git", ChartRepo: refresherChartRepo},
		{Source: "git", ChartRepo: "https://github.com/acme/public"},
		{Source: "helm", ChartRepo: "https://charts.example.com"},
	}}
	got := byoCredentialedRepos(vc, map[string]string{refresherChartRepo: "tok", "https://charts.example.com": "tok"})
	if len(got) != 1 || !got[refresherChartRepo] {
		t.Fatalf("got %v, want only the credentialed git chart repo", got)
	}
}

// TestWireGitRepoRefresher_AppliesAndReportsKeys: the refresher is applied for the given Secrets and
// the cluster's issuer and keys come back for the runner to register.
func TestWireGitRepoRefresher_AppliesAndReportsKeys(t *testing.T) {
	applied := stubRefresherSeams(t, nil)
	var stdout, stderr bytes.Buffer
	secrets := refresherSecrets(testRefresher(), refresherAppsRepo, "repo-apps-abc", nil)
	report := wireGitRepoRefresher(context.Background(), testRefresher(), secrets, &stdout, &stderr)
	if report == nil || !report.Applied || report.Issuer == "" || len(report.JWKS) == 0 {
		t.Fatalf("report = %+v, want applied with issuer and keys", report)
	}
	if len(*applied) != 1 || !strings.Contains((*applied)[0], "alethia-git-repo-token-0123456789ab") {
		t.Fatalf("applied %v", *applied)
	}
	if strings.Contains((*applied)[0], refresherChartRepo) {
		t.Error("a repo with no Secret written was wired")
	}
}

// TestWireGitRepoRefresher_NeverFailsTheDeploy: a failed key read is a warning naming the step, and
// nothing is applied; no binding or no Secret means nothing to do at all.
func TestWireGitRepoRefresher_NeverFailsTheDeploy(t *testing.T) {
	applied := stubRefresherSeams(t, errors.New("forbidden"))
	var stdout, stderr bytes.Buffer
	secrets := refresherSecrets(testRefresher(), refresherAppsRepo, "repo-apps-abc", nil)
	report := wireGitRepoRefresher(context.Background(), testRefresher(), secrets, &stdout, &stderr)
	if report == nil || report.Applied || !strings.Contains(report.Warning, "read keys") {
		t.Fatalf("report = %+v, want a read-keys warning", report)
	}
	if len(*applied) != 0 {
		t.Error("applied a refresher whose keys could not be read")
	}
	if wireGitRepoRefresher(context.Background(), nil, secrets, &stdout, &stderr) != nil {
		t.Error("no binding must wire nothing")
	}
	if wireGitRepoRefresher(context.Background(), testRefresher(), nil, &stdout, &stderr) != nil {
		t.Error("no Secret must wire nothing")
	}
}
