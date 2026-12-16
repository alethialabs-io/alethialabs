// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/selfimage"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The ArgoCD git credential refresher's deploy-side wiring (#9423). A GitHub App installation token
// lives one hour, so the repository Secrets a deploy writes would go stale an hour later. After the
// Secrets are written, the deploy:
//
//  1. reads the cluster's ServiceAccount issuer and PUBLIC signing keys (`kubectl get --raw` on the
//     two discovery paths), which the runner then registers with the console so it can verify the
//     refresher's projected ServiceAccount token;
//  2. applies the `git-repo-token` refresher (manifests.RenderGitRepoRefresher) for exactly the
//     GitHub repos the runner registered and this deploy wrote a Secret for.
//
// Neither step fails the deploy: the token just written is valid for an hour, and a re-deploy wires the
// refresher again. A failure is reported as a warning naming the step.

// GitCredentialRefresher is the binding the runner registered with the console before the stage. It is
// not a secret: the binding id, the audience and the ServiceAccount name grant nothing on their own.
type GitCredentialRefresher struct {
	BindingID      string   `json:"binding_id"`
	Audience       string   `json:"audience"`
	ServiceAccount string   `json:"service_account"`
	ConsoleURL     string   `json:"console_url"`
	Repos          []string `json:"repos"`
}

// GitRefresherReport is what the wiring did, read by the runner after the stage.
type GitRefresherReport struct {
	// Issuer and JWKS are the cluster's ServiceAccount token issuer and PUBLIC keys; set when the
	// refresher was applied.
	Issuer string          `json:"issuer,omitempty"`
	JWKS   json.RawMessage `json:"jwks,omitempty"`
	// Applied is true when the refresher manifest was applied.
	Applied bool `json:"applied"`
	// Warning says which step failed when Applied is false.
	Warning string `json:"warning,omitempty"`
}

// gitRefresherReadTimeout bounds each discovery read.
const gitRefresherReadTimeout = 20 * time.Second

// readClusterServiceAccountKeys reads the cluster's ServiceAccount issuer and public key set. A var so
// a test drives the wiring without a cluster.
var readClusterServiceAccountKeys = func(ctx context.Context) (string, json.RawMessage, error) {
	doc, err := runKubectlBounded(ctx, gitRefresherReadTimeout, "get", "--raw", "/.well-known/openid-configuration")
	if err != nil {
		return "", nil, fmt.Errorf("read the ServiceAccount issuer: %w", err)
	}
	var discovery struct {
		Issuer string `json:"issuer"`
	}
	if err := json.Unmarshal([]byte(doc), &discovery); err != nil || !strings.HasPrefix(discovery.Issuer, "https://") {
		return "", nil, fmt.Errorf("the cluster's discovery document names no https issuer")
	}
	keys, err := runKubectlBounded(ctx, gitRefresherReadTimeout, "get", "--raw", "/openid/v1/jwks")
	if err != nil {
		return "", nil, fmt.Errorf("read the ServiceAccount keys: %w", err)
	}
	var set struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal([]byte(keys), &set); err != nil || len(set.Keys) == 0 {
		return "", nil, fmt.Errorf("the cluster's key set is empty or unreadable")
	}
	return discovery.Issuer, json.RawMessage(keys), nil
}

// applyGitRefresherManifest applies a rendered refresher. A var so a test captures what is applied.
var applyGitRefresherManifest = func(manifest string, stdout, stderr io.Writer) error {
	return kubectlApplyManifest(manifest, "ArgoCD git credential refresher", stdout, stderr)
}

// gitRefresherImage is the image the refresher runs: the runner's own.
var gitRefresherImage = selfimage.Ref

// refresherSecrets pairs each registered repo with the Secret this deploy wrote for it: the apps repo
// with appsSecret (when one was written), a BYO git chart repo with its per-repo Secret (when byoRepos
// holds it). A registered repo this deploy wrote no Secret for is left out — patching a Secret that
// does not exist would only fail every renewal.
func refresherSecrets(r *GitCredentialRefresher, appsRepo, appsSecret string, byoRepos map[string]bool) []manifests.GitRepoSecret {
	if r == nil {
		return nil
	}
	var out []manifests.GitRepoSecret
	seen := map[string]bool{}
	for _, repo := range r.Repos {
		if repo == "" || seen[repo] {
			continue
		}
		seen[repo] = true
		switch {
		case repo == appsRepo && appsSecret != "":
			out = append(out, manifests.GitRepoSecret{RepoURL: repo, SecretName: appsSecret})
		case byoRepos[repo]:
			out = append(out, manifests.GitRepoSecret{RepoURL: repo, SecretName: argocd.ByoRepoSecretName(repo)})
		}
	}
	return out
}

// byoCredentialedRepos is the set of BYO git chart repos a dedicated deploy registered a credential
// for: a git-source add-on's chart repo that got its own token.
func byoCredentialedRepos(vc *types.ProjectConfig, repoTokens map[string]string) map[string]bool {
	out := map[string]bool{}
	for i := range vc.AddOns {
		if vc.AddOns[i].IsGitSource() && repoTokens[vc.AddOns[i].ChartRepo] != "" {
			out[vc.AddOns[i].ChartRepo] = true
		}
	}
	return out
}

// wireGitRepoRefresher reads the cluster's ServiceAccount keys and applies the refresher for
// `secrets`. Returns nil when there is nothing to wire; otherwise a report the runner registers (or a
// warning it prints). Never fails the deploy — see the file header.
func wireGitRepoRefresher(ctx context.Context, r *GitCredentialRefresher, secrets []manifests.GitRepoSecret, stdout, stderr io.Writer) *GitRefresherReport {
	if r == nil || len(secrets) == 0 {
		return nil
	}
	warn := func(step string, err error) *GitRefresherReport {
		msg := fmt.Sprintf("the ArgoCD git credential refresher was not wired (%s: %v); the repository token expires in about an hour — re-run the deploy", step, err)
		fmt.Fprintf(stderr, "Warning: %s\n", msg)
		return &GitRefresherReport{Warning: msg}
	}
	issuer, jwks, err := readClusterServiceAccountKeys(ctx)
	if err != nil {
		return warn("read keys", err)
	}
	manifest, err := manifests.RenderGitRepoRefresher(manifests.GitRepoRefresher{
		BindingID:      r.BindingID,
		ConsoleURL:     r.ConsoleURL,
		Audience:       r.Audience,
		ServiceAccount: r.ServiceAccount,
		Secrets:        secrets,
	}, gitRefresherImage())
	if err != nil {
		return warn("render", err)
	}
	if err := applyGitRefresherManifest(manifest, stdout, stderr); err != nil {
		return warn("apply", err)
	}
	fmt.Fprintf(stdout, "ArgoCD git credential refresher wired for %d repo(s).\n", len(secrets))
	return &GitRefresherReport{Issuer: issuer, JWKS: jwks, Applied: true}
}
