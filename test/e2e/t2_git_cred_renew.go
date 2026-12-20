// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// The harness's stand-in for the in-cluster ArgoCD git credential refresher (#9423).
//
// In production the deploy wires a `git-repo-token` Deployment that renews each GitHub repository
// Secret from the console before its one-hour installation token expires. In T2 it cannot: the
// stand-in control plane (controlplane.go) registers no GitOps credential binding, and it listens on
// the GitHub runner's loopback, which a pod in the cloud cluster has no route to. So the deploy
// removes the refresher ("no GitHub App repository Secret left to renew") and the repository
// Secrets keep the token the runner fetched at the START of the deploy job.
//
// That token dies an hour later. A full-bar run spends ~30 minutes in the deploy job and up to
// 36m30s converging after it, so ArgoCD's first re-read of git after minute 60 fails with
// "authentication required: Invalid username or token" and `apps` + the BYO chart go
// sync=Unknown (aws full bar, run 50656345595: token minted 17:32:20, both Applications flipped
// Synced -> Unknown at 18:38-18:39). That is an artefact of the harness, not of the product, so the
// harness renews the Secrets itself — from the same refreshed token file the git-token handler
// serves, so the cluster never holds a token the T2 process did not already hand the runner.
//
// What this does NOT prove: the product's refresher. Its loop, the console's mint route and the
// binding are covered by their unit tests (apps/runner/internal/agent/git_repo_token_test.go,
// packages/core/provisioner/git_refresher_test.go); a real-cloud proof of them needs a console the
// cluster can reach, which T2 does not have.

// gitCredRenewInterval is how often the renewal checks the token file. The nightly re-mints every
// 10 minutes, so five keeps the cluster's copy at most ~15 minutes old — well inside the hour.
const gitCredRenewInterval = 5 * time.Minute

// renewableRepoSecretPrefixes are the repository Secrets the deploy writes from the git token: the
// apps repo's per-environment `repo-apps-<hash>` and each BYO chart's `repo-byo-<hash>`
// (argocd.ByoRepoSecretName). Any other repository Secret (a Helm OCI credential, a keyless ECR
// refresher's) is not the git token's and is never touched.
var renewableRepoSecretPrefixes = []string{"repo-apps-", "repo-byo-"}

// renewableRepoSecrets picks, from `kubectl get secret -o name` output, the repository Secrets the
// git token renews. Names come back bare (without the `secret/` prefix), sorted as listed.
func renewableRepoSecrets(kubectlNames string) []string {
	var out []string
	for _, line := range strings.Split(kubectlNames, "\n") {
		name := strings.TrimPrefix(strings.TrimSpace(line), "secret/")
		for _, p := range renewableRepoSecretPrefixes {
			if strings.HasPrefix(name, p) {
				out = append(out, name)
				break
			}
		}
	}
	return out
}

// repoSecretPasswordPatch is the merge patch that swaps a repository Secret's password for token and
// stamps the refreshed-at annotation, the same two fields the product refresher patches. The
// username is left as the runner wrote it: it names the token's provider, not the token.
func repoSecretPasswordPatch(token string, at time.Time) string {
	patch := map[string]any{
		"metadata": map[string]any{
			"annotations": map[string]string{argocd.RefreshedAtAnnotation: at.UTC().Format(time.RFC3339)},
		},
		"data": map[string]string{"password": base64.StdEncoding.EncodeToString([]byte(token))},
	}
	b, _ := json.Marshal(patch) // a closed map of strings always marshals
	return string(b)
}

// repoSecretLister lists the argocd namespace's repository Secrets (`-o name`). Swappable in tests.
type repoSecretLister func(ctx context.Context) (string, error)

// repoSecretPatcher writes one merge patch into a Secret. Swappable in tests.
type repoSecretPatcher func(ctx context.Context, name, patch string) error

// gitCredRenewer holds the token last written, so an unchanged file is not re-patched every tick.
type gitCredRenewer struct {
	token func() string
	list  repoSecretLister
	patch repoSecretPatcher
	now   func() time.Time
	last  string
}

// renewOnce writes the current token into every renewable Secret when it differs from the one last
// written. It returns how many Secrets were patched. Nothing here prints the token: errors name the
// Secret only, and kubectl's stderr carries no Secret data on a patch.
func (r *gitCredRenewer) renewOnce(ctx context.Context) (int, error) {
	tok := r.token()
	if tok == "" || tok == r.last {
		return 0, nil
	}
	names, err := r.list(ctx)
	if err != nil {
		return 0, fmt.Errorf("list ArgoCD repository Secrets: %w", err)
	}
	secrets := renewableRepoSecrets(names)
	if len(secrets) == 0 {
		return 0, nil
	}
	patch := repoSecretPasswordPatch(tok, r.now())
	patched := 0
	for _, name := range secrets {
		if err := r.patch(ctx, name, patch); err != nil {
			return patched, fmt.Errorf("renew repository Secret %s: %w", name, err)
		}
		patched++
	}
	r.last = tok
	return patched, nil
}

// kubectlRepoSecretLister lists the argocd namespace's repository Secrets by name only (the data, and
// with it the token, is never fetched).
func kubectlRepoSecretLister(kubeconfigPath string) repoSecretLister {
	return func(ctx context.Context) (string, error) {
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		out, err := exec.CommandContext(cctx, "kubectl", "--kubeconfig", kubeconfigPath,
			"get", "secret", "-n", "argocd", "-l", "argocd.argoproj.io/secret-type=repository", "-o", "name").Output()
		return string(out), err
	}
}

// kubectlRepoSecretPatcher applies a merge patch from a 0600 temp file: the token never reaches argv
// (readable through /proc) or the log.
func kubectlRepoSecretPatcher(kubeconfigPath string) repoSecretPatcher {
	return func(ctx context.Context, name, patch string) error {
		tmp, err := os.CreateTemp("", "e2e-repo-patch-*.json")
		if err != nil {
			return err
		}
		defer os.Remove(tmp.Name())
		if err := tmp.Chmod(0o600); err != nil {
			tmp.Close()
			return err
		}
		if _, err := tmp.WriteString(patch); err != nil {
			tmp.Close()
			return err
		}
		if err := tmp.Close(); err != nil {
			return err
		}
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(cctx, "kubectl", "--kubeconfig", kubeconfigPath,
			"patch", "secret", name, "-n", "argocd", "--type", "merge", "--patch-file", tmp.Name())
		cmd.Stdout = io.Discard
		var stderr strings.Builder
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("kubectl patch: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		return nil
	}
}

// startArgoRepoCredRenewal renews the cluster's git repository Secrets from the refreshed token file
// until the returned stop is called. It runs only when the nightly's refresher feeds a token file
// (ALETHIA_E2E_GIT_TOKEN_FILE): with a fixed token there is nothing fresher to write. The first pass
// runs immediately, so a long deploy job's token is replaced before convergence is asserted.
func startArgoRepoCredRenewal(ctx context.Context, kubeconfigPath string, logf func(string, ...any)) (stop func()) {
	if strings.TrimSpace(os.Getenv(envArgoGitTokenFile)) == "" {
		return func() {}
	}
	r := &gitCredRenewer{
		token: e2eGitToken,
		list:  kubectlRepoSecretLister(kubeconfigPath),
		patch: kubectlRepoSecretPatcher(kubeconfigPath),
		now:   time.Now,
	}
	cctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		tick := time.NewTicker(gitCredRenewInterval)
		defer tick.Stop()
		for {
			n, err := r.renewOnce(cctx)
			switch {
			case err != nil && cctx.Err() == nil:
				logf("git credential renewal (harness stand-in for the in-cluster refresher, #9423): %v", err)
			case n > 0:
				logf("git credential renewal: wrote the refreshed git token into %d ArgoCD repository Secret(s)", n)
			}
			select {
			case <-cctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
	return func() {
		cancel()
		wg.Wait()
	}
}
