// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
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
//     repos the runner registered and this deploy wrote a Secret for: GitHub App repos, and GitLab or
//     Bitbucket repos the org's bot credential covers (#9434). The refresher is provider-neutral: it
//     writes the username and token the console answers.
//
// Neither step fails the deploy: the token just written is valid for an hour, and a re-deploy wires the
// refresher again. A failure is reported as a warning naming the step.
//
// A deploy that wires NO refresher — no GitHub App repo left, or none it wrote a Secret for — removes
// the environment's refresher instead (#9446): otherwise the one an earlier deploy applied stays in
// argocd, renewing Secrets for repos the environment no longer reads (or overwriting the credential a
// non-App connector just wrote) until its retries give up. The runner then deletes the console's
// binding row, so nothing can mint a token for that ServiceAccount again.
//
// Placements (namespace, vcluster) renew the apps repo only: they run no add-on stage, so they deploy
// no BYO chart and write no `repo-byo-*` Secret for the refresher to renew. A BYO chart repo the runner
// registered for a placement is therefore not wired, and the binding is narrowed to the wired repos
// when the runner records the cluster's keys (GitRefresherReport.Repos).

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
	// Repos are the repos the applied refresher renews — exactly those it has a Secret for. The runner
	// registers the binding with these, so the console mints tokens for no other repo (#9446).
	Repos []string `json:"repos,omitempty"`
	// Removed is true when this deploy wired no refresher and so removed the environment's one (#9446);
	// the runner then deletes the console's binding row. Set even when the delete failed (Warning says
	// so): with no refresher wanted, the binding is revoked either way.
	Removed bool `json:"removed,omitempty"`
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

// ClusterKeysParams names the cluster whose ServiceAccount keys ReadClusterServiceAccountKeysByName reads.
type ClusterKeysParams struct {
	// ProjectConfig carries the cloud account and region the cluster is looked up in.
	ProjectConfig *types.ProjectConfig
	// Provider is the provider slug ("aws", "gcp", "azure", "alibaba").
	Provider string
	// ClusterName is the cluster's name in that account.
	ClusterName string
	// KubeConn resolves a gcp/azure cluster's endpoint and CA from the cloud API (the runner's resolver).
	KubeConn KubeConnResolver
	// Stdout receives the kubeconfig step's progress lines.
	Stdout io.Writer
}

// mintClusterKubeAccessByName gets kube access to an existing cluster by name from the cloud API,
// without tofu outputs: the path namespace placements use. A var so a test drives the read without a
// cloud.
var mintClusterKubeAccessByName = func(ctx context.Context, p ClusterKeysParams) error {
	provider, err := cloud.NewCloudProvider(p.Provider)
	if err != nil {
		return err
	}
	return mintNamespaceKubeAccess(ctx, provider, p.KubeConn, nil, p.ProjectConfig, p.Provider, p.ClusterName, p.Stdout)
}

// ReadClusterServiceAccountKeysByName reads the ServiceAccount issuer and public keys of the cluster
// named in p, reaching it by name through the cloud API rather than through a deploy's outputs (#9522).
// A bring-your-own IaC deploy runs the customer's module in its deploy stage, so the GitOps credential
// binding takes the keys from this read, made in a separate stage where no customer code has run.
// The cluster is any the job's cloud credentials can see by that name in the configured account and
// region. hetzner has no cloud API that reaches its cluster, so it is refused.
func ReadClusterServiceAccountKeysByName(ctx context.Context, p ClusterKeysParams) (string, json.RawMessage, error) {
	if strings.TrimSpace(p.ClusterName) == "" {
		return "", nil, fmt.Errorf("the deploy reported no cluster name to read the ServiceAccount keys of")
	}
	if p.ProjectConfig == nil {
		return "", nil, fmt.Errorf("no project configuration to look the cluster up in")
	}
	if p.Provider == "hetzner" {
		return "", nil, fmt.Errorf("hetzner has no cloud API that reaches the cluster by name, so its ServiceAccount keys are not read outside the deploy stage")
	}
	if err := mintClusterKubeAccessByName(ctx, p); err != nil {
		return "", nil, fmt.Errorf("reach cluster %q by name: %w", p.ClusterName, err)
	}
	return readClusterServiceAccountKeys(ctx)
}

// applyGitRefresherManifest applies a rendered refresher. A var so a test captures what is applied.
var applyGitRefresherManifest = func(manifest string, stdout, stderr io.Writer) error {
	return kubectlApplyManifest(manifest, "ArgoCD git credential refresher", stdout, stderr)
}

// gitRefresherImage is the image the refresher runs: the runner's own.
var gitRefresherImage = selfimage.Ref

// refresherSecrets pairs each registered repo with the Secret this deploy wrote for it: the apps repo
// with appsSecret (when one was written), a BYO git chart repo with its per-repo Secret (when byoWritten
// holds it — configureByoCharts' CredentialedRepos, so a refused chart, or one whose Secret failed to
// apply, is not in it). A registered repo this deploy wrote no Secret for is left out — patching a Secret
// that does not exist would only fail every renewal (#9446).
func refresherSecrets(r *GitCredentialRefresher, appsRepo, appsSecret string, byoWritten []string) []manifests.GitRepoSecret {
	if r == nil {
		return nil
	}
	written := map[string]bool{}
	for _, repo := range byoWritten {
		written[repo] = true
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
		case written[repo]:
			out = append(out, manifests.GitRepoSecret{RepoURL: repo, SecretName: argocd.ByoRepoSecretName(repo)})
		}
	}
	return out
}

// gitRefresherServiceAccountPrefix is what every refresher ServiceAccount name starts with.
const gitRefresherServiceAccountPrefix = "alethia-git-repo-token-"

// GitRefresherServiceAccount is the refresher ServiceAccount's name for one environment: the prefix plus
// 12 hex characters of sha256(environment id). It MUST equal the console's refresherServiceAccount
// (apps/console/lib/gitops/credential-binding.ts), which names it when a binding is registered; both
// sides' tests pin the same vector. The runner derives it only to REMOVE a refresher when no binding
// was registered on this deploy — a refresher is always rendered with the console's name.
func GitRefresherServiceAccount(environmentID string) string {
	sum := sha256.Sum256([]byte(environmentID))
	return gitRefresherServiceAccountPrefix + hex.EncodeToString(sum[:])[:12]
}

// deleteGitRefresherObjects deletes one environment's refresher objects in argocd: those named name
// AND carrying the refresher label, so neither another environment's refresher (on a shared Fabric's
// ArgoCD) nor an object that merely shares the name is touched. A var so a test captures the call.
var deleteGitRefresherObjects = func(ctx context.Context, name string) (string, error) {
	return runKubectlBounded(ctx, gitRefresherReadTimeout, "delete",
		"deployment,rolebinding,role,serviceaccount",
		"--namespace", "argocd",
		"--selector", manifests.GitRepoRefresherLabelKey+"=true",
		"--field-selector", "metadata.name="+name,
		"--ignore-not-found")
}

// syncGitRepoRefresher wires the refresher when this deploy has a binding AND wrote a Secret for one of
// its repos; otherwise it removes the environment's refresher (see the file header) — unless hold says
// the runner's registration FAILED, when it leaves the refresher as it is (DeployParams.GitRefresherHold).
// environmentID names the refresher to remove when no binding was registered. Never fails the deploy.
func syncGitRepoRefresher(ctx context.Context, r *GitCredentialRefresher, hold bool, environmentID string, secrets []manifests.GitRepoSecret, stdout, stderr io.Writer) *GitRefresherReport {
	if r != nil && len(secrets) > 0 {
		return wireGitRepoRefresher(ctx, r, secrets, stdout, stderr)
	}
	if r == nil && hold {
		return nil
	}
	name := ""
	switch {
	case r != nil && r.ServiceAccount != "":
		name = r.ServiceAccount
	case environmentID != "":
		name = GitRefresherServiceAccount(environmentID)
	default:
		return nil
	}
	out, err := deleteGitRefresherObjects(ctx, name)
	if err != nil {
		msg := fmt.Sprintf("the ArgoCD git credential refresher %s could not be removed (%v); it stays in argocd until the next deploy removes it", name, err)
		fmt.Fprintf(stderr, "Warning: %s\n", msg)
		return &GitRefresherReport{Removed: true, Warning: msg}
	}
	if strings.TrimSpace(out) != "" {
		fmt.Fprintf(stdout, "Removed the ArgoCD git credential refresher %s: this environment has no GitHub App or bot-credential repository Secret left to renew.\n", name)
	}
	return &GitRefresherReport{Removed: true}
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
	repos := make([]string, 0, len(secrets))
	for _, s := range secrets {
		repos = append(repos, s.RepoURL)
	}
	return &GitRefresherReport{Issuer: issuer, JWKS: jwks, Applied: true, Repos: repos}
}
