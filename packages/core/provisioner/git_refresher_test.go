// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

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
	got := refresherSecrets(r, refresherAppsRepo, "repo-apps-abc", []string{refresherChartRepo})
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
	// A chart Secret written for a repo the binding does not hold (a non-App token) is not renewed.
	if got := refresherSecrets(r, refresherAppsRepo, "", []string{"https://gitlab.example/acme/c"}); len(got) != 0 {
		t.Fatalf("got %v, want none", got)
	}
}

// TestGitRefresherServiceAccount pins the vector apps/console/tests/lib/gitops/credential-binding.test.ts
// pins for the console's refresherServiceAccount: the two derivations must agree (#9446).
func TestGitRefresherServiceAccount(t *testing.T) {
	if got := GitRefresherServiceAccount("22222222-2222-2222-2222-222222222222"); got != "alethia-git-repo-token-05d17100b346" {
		t.Fatalf("got %q", got)
	}
}

// stubRefresherDelete captures each refresher delete and answers err.
func stubRefresherDelete(t *testing.T, err error) *[]string {
	t.Helper()
	prev := deleteGitRefresherObjects
	t.Cleanup(func() { deleteGitRefresherObjects = prev })
	deleted := []string{}
	deleteGitRefresherObjects = func(_ context.Context, name string) (string, error) {
		deleted = append(deleted, name)
		return "", err
	}
	return &deleted
}

// renderedRoleSecrets is the resourceNames of the Role, and the --secret args of the Deployment, in an
// applied refresher manifest.
func renderedRoleSecrets(t *testing.T, manifest string) (roleNames, args []string) {
	t.Helper()
	dec := yaml.NewDecoder(strings.NewReader(manifest))
	for {
		var doc struct {
			Kind  string `yaml:"kind"`
			Rules []struct {
				ResourceNames []string `yaml:"resourceNames"`
			} `yaml:"rules"`
			Spec struct {
				Template struct {
					Spec struct {
						Containers []struct {
							Args []string `yaml:"args"`
						} `yaml:"containers"`
					} `yaml:"spec"`
				} `yaml:"template"`
			} `yaml:"spec"`
		}
		if err := dec.Decode(&doc); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			t.Fatalf("the refresher manifest did not parse: %v", err)
		}
		switch doc.Kind {
		case "Role":
			for _, r := range doc.Rules {
				roleNames = append(roleNames, r.ResourceNames...)
			}
		case "Deployment":
			for _, c := range doc.Spec.Template.Spec.Containers {
				for i := 0; i+1 < len(c.Args); i++ {
					if c.Args[i] == "--secret" {
						args = append(args, c.Args[i+1])
					}
				}
			}
		}
	}
	return roleNames, args
}

// TestSyncGitRepoRefresher_PlacementRenewsTheAppsRepoOnly is case 1 of #9446. A placement runs no add-on
// stage, so it writes no BYO chart Secret: a chart repo the runner registered is not in the Role or the
// args, and the report narrows the binding to the apps repo.
func TestSyncGitRepoRefresher_PlacementRenewsTheAppsRepoOnly(t *testing.T) {
	applied := stubRefresherSeams(t, nil)
	deleted := stubRefresherDelete(t, nil)
	r := testRefresher() // registered the apps repo AND a chart repo
	report := syncGitRepoRefresher(context.Background(), r, false, "env-1",
		refresherSecrets(r, refresherAppsRepo, "repo-apps-abc", nil), io.Discard, io.Discard)
	if report == nil || !report.Applied || report.Removed || len(*deleted) != 0 {
		t.Fatalf("report = %+v, deleted %v; want applied, nothing removed", report, *deleted)
	}
	if !reflect.DeepEqual(report.Repos, []string{refresherAppsRepo}) {
		t.Errorf("report repos = %v, want only the apps repo", report.Repos)
	}
	roles, args := renderedRoleSecrets(t, (*applied)[0])
	if !reflect.DeepEqual(roles, []string{"repo-apps-abc"}) || !reflect.DeepEqual(args, []string{refresherAppsRepo + "=repo-apps-abc"}) {
		t.Errorf("Role names %v, args %v; want exactly the apps repo's Secret", roles, args)
	}
}

// TestSyncGitRepoRefresher_NamesExactlyTheWrittenSecrets is case 3 of #9446 at the wiring: a chart repo
// whose Secret the add-on stage wrote is renewed alongside the apps repo, and nothing else is named.
func TestSyncGitRepoRefresher_NamesExactlyTheWrittenSecrets(t *testing.T) {
	applied := stubRefresherSeams(t, nil)
	stubRefresherDelete(t, nil)
	r := testRefresher()
	r.Repos = append(r.Repos, "https://github.com/acme/refused")
	report := syncGitRepoRefresher(context.Background(), r, false, "env-1",
		refresherSecrets(r, refresherAppsRepo, "repo-apps-abc", []string{refresherChartRepo}), io.Discard, io.Discard)
	if report == nil || !report.Applied {
		t.Fatalf("report = %+v", report)
	}
	chartSecret := argocd.ByoRepoSecretName(refresherChartRepo)
	roles, args := renderedRoleSecrets(t, (*applied)[0])
	wantRoles := []string{"repo-apps-abc", chartSecret}
	sort.Strings(wantRoles)
	if !reflect.DeepEqual(roles, wantRoles) {
		t.Errorf("Role names %v, want %v", roles, wantRoles)
	}
	if len(args) != 2 || strings.Contains(strings.Join(args, " "), "refused") {
		t.Errorf("args %v, want the apps and chart repos only", args)
	}
	if !reflect.DeepEqual(report.Repos, []string{refresherAppsRepo, refresherChartRepo}) {
		t.Errorf("report repos = %v", report.Repos)
	}
}

// TestSyncGitRepoRefresher_RemovesWhenNothingIsWired is case 2 of #9446: a deploy that wires no
// refresher removes the environment's one, by the console's name when a binding was registered and by
// the derived name when none was; a failed delete is a warning, and the binding is still revoked.
func TestSyncGitRepoRefresher_RemovesWhenNothingIsWired(t *testing.T) {
	applied := stubRefresherSeams(t, nil)
	deleted := stubRefresherDelete(t, nil)

	// No GitHub App repo left: no binding was registered.
	report := syncGitRepoRefresher(context.Background(), nil, false, "22222222-2222-2222-2222-222222222222", nil, io.Discard, io.Discard)
	if report == nil || !report.Removed || report.Applied || report.Warning != "" {
		t.Fatalf("report = %+v, want removed", report)
	}
	// A binding was registered but no Secret written for any of its repos.
	report = syncGitRepoRefresher(context.Background(), testRefresher(), false, "22222222-2222-2222-2222-222222222222", nil, io.Discard, io.Discard)
	if report == nil || !report.Removed {
		t.Fatalf("report = %+v, want removed", report)
	}
	want := []string{"alethia-git-repo-token-05d17100b346", testRefresher().ServiceAccount}
	if !reflect.DeepEqual(*deleted, want) {
		t.Errorf("deleted %v, want %v", *deleted, want)
	}
	if len(*applied) != 0 {
		t.Error("applied a refresher with nothing to renew")
	}
	// Nothing names the refresher: nothing is done.
	if got := syncGitRepoRefresher(context.Background(), nil, false, "", nil, io.Discard, io.Discard); got != nil {
		t.Errorf("got %+v, want nil", got)
	}

	// The runner's registration FAILED: a failed call is no evidence the refresher is unwanted.
	if got := syncGitRepoRefresher(context.Background(), nil, true, "env-1", nil, io.Discard, io.Discard); got != nil || len(*deleted) != 2 {
		t.Errorf("got %+v, deleted %v; a held refresher must be left alone", got, *deleted)
	}

	stubRefresherDelete(t, errors.New("forbidden"))
	var stderr bytes.Buffer
	report = syncGitRepoRefresher(context.Background(), nil, false, "env-1", nil, io.Discard, &stderr)
	if report == nil || !report.Removed || !strings.Contains(report.Warning, "could not be removed") || !strings.Contains(stderr.String(), "Warning:") {
		t.Fatalf("report = %+v, stderr %q; want removed with a warning", report, stderr.String())
	}
}

// TestDeleteGitRefresherObjects_ScopedByNameAndLabel: the delete names this environment's refresher
// AND the refresher label, in argocd only, so another environment's refresher on a shared ArgoCD and an
// unlabelled object of the same name are never touched.
func TestDeleteGitRefresherObjects_ScopedByNameAndLabel(t *testing.T) {
	argv := filepath.Join(t.TempDir(), "argv")
	provStubTool(t, "kubectl", "#!/bin/sh\nprintf '%s\\n' \"$@\" > '"+argv+"'\nexit 0\n")
	if _, err := deleteGitRefresherObjects(context.Background(), "alethia-git-repo-token-abc"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(argv)
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Fields(string(raw))
	for _, want := range []string{"delete", "deployment,rolebinding,role,serviceaccount", "argocd",
		manifests.GitRepoRefresherLabelKey + "=true", "metadata.name=alethia-git-repo-token-abc", "--ignore-not-found"} {
		if !slices.Contains(got, want) {
			t.Errorf("kubectl args %v lack %q", got, want)
		}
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

// TestConfigureByoCharts_CredentialedReposAreTheSecretsWritten is case 3 of #9446 at its source: the
// repos handed to the refresher are those whose repository Secret the add-on stage WROTE — not every
// chart repo that got a token. A chart refused at admission has no Secret, a repo with no token gets
// none, and a Secret that failed to apply does not exist.
func TestConfigureByoCharts_CredentialedReposAreTheSecretsWritten(t *testing.T) {
	const accepted, refused = "https://github.com/acme/charts.git", "https://github.com/acme/legacy.git"
	tokens := map[string]string{accepted: "tok-a", refused: "tok-b"}

	newByoCluster(t, "")
	got := configureByoCharts(legacyByoConfig("kube-system"), "tok", tokens, nil, io.Discard, io.Discard)
	if len(got.Refused) != 1 || !reflect.DeepEqual(got.CredentialedRepos, []string{accepted}) {
		t.Fatalf("refused %+v, credentialed %v; want only the accepted chart's repo", got.Refused, got.CredentialedRepos)
	}

	newByoCluster(t, "")
	got = configureByoCharts(legacyByoConfig("kube-system"), "tok", map[string]string{refused: "tok-b"}, nil, io.Discard, io.Discard)
	if len(got.CredentialedRepos) != 0 {
		t.Errorf("credentialed %v; a repo with no token has no Secret", got.CredentialedRepos)
	}

	provStubTool(t, "kubectl", "#!/bin/sh\n"+
		"if [ \"$1 $2\" = 'apply -f' ] && grep -q 'secret-type: repository' \"$3\"; then exit 1; fi\n"+
		"cat >/dev/null 2>&1\nexit 0\n")
	got = configureByoCharts(legacyByoConfig("kube-system"), "tok", tokens, nil, io.Discard, io.Discard)
	if len(got.CredentialedRepos) != 0 {
		t.Errorf("credentialed %v; a Secret that failed to apply does not exist", got.CredentialedRepos)
	}
}

// TestReadClusterServiceAccountKeysByName (#9522): the keys are read only after kube access to the
// named cluster was minted by name; a missing name, a missing config, hetzner or a failed mint read
// nothing.
func TestReadClusterServiceAccountKeysByName(t *testing.T) {
	stubRefresherSeams(t, nil)
	prevMint := mintClusterKubeAccessByName
	t.Cleanup(func() { mintClusterKubeAccessByName = prevMint })
	var minted []string
	mintErr := error(nil)
	mintClusterKubeAccessByName = func(_ context.Context, p ClusterKeysParams) error {
		minted = append(minted, p.Provider+"/"+p.ClusterName)
		return mintErr
	}
	vc := &types.ProjectConfig{CloudAccountID: "123456789012", Region: "eu-west-1"}

	issuer, jwks, err := ReadClusterServiceAccountKeysByName(context.Background(), ClusterKeysParams{ProjectConfig: vc, Provider: "aws", ClusterName: "prod"})
	if err != nil || issuer != "https://oidc.eks.eu-west-1.amazonaws.com/id/X" || !strings.Contains(string(jwks), `"kid":"k"`) {
		t.Fatalf("got %q %s %v", issuer, jwks, err)
	}
	if !slices.Equal(minted, []string{"aws/prod"}) {
		t.Fatalf("minted %v, want the named cluster once", minted)
	}

	refused := []ClusterKeysParams{
		{ProjectConfig: vc, Provider: "aws", ClusterName: " "},
		{Provider: "aws", ClusterName: "prod"},
		{ProjectConfig: vc, Provider: "hetzner", ClusterName: "prod"},
	}
	for _, p := range refused {
		if _, _, err := ReadClusterServiceAccountKeysByName(context.Background(), p); err == nil {
			t.Errorf("%+v: want a refusal", p)
		}
	}
	if len(minted) != 1 {
		t.Fatalf("a refused read minted kube access: %v", minted)
	}

	mintErr = errors.New("cluster not found")
	if _, _, err := ReadClusterServiceAccountKeysByName(context.Background(), ClusterKeysParams{ProjectConfig: vc, Provider: "gcp", ClusterName: "other"}); err == nil || !strings.Contains(err.Error(), "cluster not found") {
		t.Fatalf("a failed mint must fail the read: %v", err)
	}
}
