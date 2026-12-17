// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"text/template"
)

// The in-cluster ArgoCD git credential refresher (#9423). A deploy writes a GitHub App installation
// token into each GitHub repository Secret ArgoCD reads, and GitHub tokens live one hour. This unit
// keeps them fresh: a Deployment runs the runner image's `git-repo-token` loop, which presents a
// projected ServiceAccount token (audience = the console's GitOps audience, 600 s) to the console's
// `/api/gitops/credentials/token`, gets a new read-only token for one repo, and PATCHES that repo's
// Secret. The console verifies the ServiceAccount token against the cluster keys the deploy recorded,
// so no long-lived credential is stored in the cluster.
//
// One unit per environment (the ServiceAccount name is per environment, which is also the JWT subject
// the console checks), in the argocd namespace, with the helm-repo-token refresher's hardening: a
// Role limited to get+patch on exactly the Secrets it renews, non-root, read-only root filesystem,
// all capabilities dropped. A small emptyDir at /tmp holds the 0600 patch file kubectl reads.

// gitRepoRefresherNamespace is where ArgoCD reads repository Secrets and where the refresher runs.
const gitRepoRefresherNamespace = "argocd"

// GitRepoRefresherLabelKey marks a refresher's ServiceAccount/Role/RoleBinding/Deployment.
const GitRepoRefresherLabelKey = "alethia.io/git-repo-refresher"

// gitRepoTokenMountDir is where the projected ServiceAccount token is mounted.
const gitRepoTokenMountDir = "/var/run/secrets/alethia/gitops"

// GitRepoTokenExpirationSeconds is the projected token's lifetime: the minimum Kubernetes allows. The
// kubelet rotates it at 80% of that, so the refresher re-reads the file before every request.
const GitRepoTokenExpirationSeconds = 600

// k8sObjectName is a Kubernetes object name (DNS-1123 subdomain, as Secret/ServiceAccount names use).
var k8sObjectName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$`)

// GitRepoSecret is one repo the refresher renews and the Secret ArgoCD reads it through.
type GitRepoSecret struct {
	RepoURL    string
	SecretName string
}

// GitRepoRefresher describes one environment's refresher. The console chose BindingID, Audience and
// ServiceAccount when the runner registered the binding.
type GitRepoRefresher struct {
	BindingID      string
	ConsoleURL     string
	Audience       string
	ServiceAccount string
	Secrets        []GitRepoSecret
}

// args is the `git-repo-token` container args: one --secret <repo>=<secret> per renewed repo, in a
// stable order so a re-render of the same binding is byte-identical.
func (r GitRepoRefresher) args() []string {
	secrets := append([]GitRepoSecret(nil), r.Secrets...)
	sort.Slice(secrets, func(i, j int) bool { return secrets[i].SecretName < secrets[j].SecretName })
	out := []string{
		"git-repo-token",
		"--binding-id", r.BindingID,
		"--console-url", r.ConsoleURL,
		"--token-file", gitRepoTokenMountDir + "/token",
		"--namespace", gitRepoRefresherNamespace,
	}
	for _, s := range secrets {
		out = append(out, "--secret", s.RepoURL+"="+s.SecretName)
	}
	return out
}

// secretNames is the sorted Secret names the Role may get and patch.
func (r GitRepoRefresher) secretNames() []string {
	names := make([]string, 0, len(r.Secrets))
	for _, s := range r.Secrets {
		names = append(names, s.SecretName)
	}
	sort.Strings(names)
	return names
}

// validate refuses a refresher with a missing or malformed field, so nothing half-wired is applied.
func (r GitRepoRefresher) validate(runnerImage string) error {
	if runnerImage == "" {
		return fmt.Errorf("git repo refresher: the runner image is required")
	}
	if r.BindingID == "" || r.Audience == "" {
		return fmt.Errorf("git repo refresher: the binding id and audience are required")
	}
	if !strings.HasPrefix(r.ConsoleURL, "https://") && !strings.HasPrefix(r.ConsoleURL, "http://") {
		return fmt.Errorf("git repo refresher: the console URL must be http(s)")
	}
	if !k8sObjectName.MatchString(r.ServiceAccount) || len(r.ServiceAccount) > 63 {
		return fmt.Errorf("git repo refresher: %q is not a ServiceAccount name", r.ServiceAccount)
	}
	if len(r.Secrets) == 0 {
		return fmt.Errorf("git repo refresher: no repository Secret to renew")
	}
	for _, s := range r.Secrets {
		if s.RepoURL == "" || strings.ContainsAny(s.RepoURL, " \n\t") {
			return fmt.Errorf("git repo refresher: a repo URL is empty or malformed")
		}
		if !k8sObjectName.MatchString(s.SecretName) || len(s.SecretName) > 253 {
			return fmt.Errorf("git repo refresher: %q is not a Secret name", s.SecretName)
		}
	}
	return nil
}

// RenderGitRepoRefresher renders one environment's refresher: ServiceAccount, Role (get+patch on the
// named Secrets only), RoleBinding and Deployment, all in the argocd namespace. Every string the
// template writes as a YAML scalar is JSON-quoted, which is valid YAML. Returns an error on a missing
// or malformed field (fail-closed — never a half-wired refresher).
func RenderGitRepoRefresher(r GitRepoRefresher, runnerImage string) (string, error) {
	if err := r.validate(runnerImage); err != nil {
		return "", err
	}
	var b strings.Builder
	if err := gitRepoRefresherTmpl.Execute(&b, gitRepoRefresherView{
		Name:              r.ServiceAccount,
		Namespace:         gitRepoRefresherNamespace,
		LabelKey:          GitRepoRefresherLabelKey,
		RunnerImage:       yamlQuote(runnerImage),
		Audience:          r.Audience,
		ExpirationSeconds: GitRepoTokenExpirationSeconds,
		MountDir:          gitRepoTokenMountDir,
		SecretNames:       r.secretNames(),
		Args:              r.args(),
	}); err != nil {
		return "", fmt.Errorf("render git repo refresher: %w", err)
	}
	return b.String(), nil
}

// yamlQuote renders s as a JSON string, which YAML reads as a double-quoted scalar.
func yamlQuote(s string) string {
	b, _ := json.Marshal(s) // a string always marshals
	return string(b)
}

type gitRepoRefresherView struct {
	Name              string
	Namespace         string
	LabelKey          string
	RunnerImage       string
	Audience          string
	ExpirationSeconds int
	MountDir          string
	SecretNames       []string
	Args              []string
}

// gitRepoRefresherTmpl renders the four objects. The Role names each Secret in resourceNames with only
// get+patch — the refresher cannot create, list, watch or delete anything, nor read any other Secret.
var gitRepoRefresherTmpl = template.Must(template.New("gitRepoRefresher").Funcs(template.FuncMap{
	"q": yamlQuote,
}).Parse(`apiVersion: v1
kind: ServiceAccount
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/managed-by: alethia
    {{ .LabelKey }}: "true"
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/managed-by: alethia
    {{ .LabelKey }}: "true"
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    resourceNames: [{{ range $i, $n := .SecretNames }}{{ if $i }}, {{ end }}{{ q $n }}{{ end }}]
    verbs: ["get", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/managed-by: alethia
    {{ .LabelKey }}: "true"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: {{ .Name }}
subjects:
  - kind: ServiceAccount
    name: {{ .Name }}
    namespace: {{ .Namespace }}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/managed-by: alethia
    app.kubernetes.io/name: {{ .Name }}
    {{ .LabelKey }}: "true"
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ .Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ .Name }}
    spec:
      serviceAccountName: {{ .Name }}
      containers:
        - name: git-repo-token
          image: {{ .RunnerImage }}
          args:
{{- range .Args }}
            - {{ q . }}
{{- end }}
          volumeMounts:
            - name: gitops-token
              mountPath: {{ .MountDir }}
              readOnly: true
            - name: tmp
              mountPath: /tmp
          resources:
            requests:
              cpu: 10m
              memory: 32Mi
            limits:
              cpu: 200m
              memory: 64Mi
          securityContext:
            runAsNonRoot: true
            runAsUser: 1000
            runAsGroup: 1000
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop:
                - ALL
      volumes:
        - name: gitops-token
          projected:
            sources:
              - serviceAccountToken:
                  path: token
                  audience: {{ q .Audience }}
                  expirationSeconds: {{ .ExpirationSeconds }}
        - name: tmp
          emptyDir:
            sizeLimit: 1Mi
`))
