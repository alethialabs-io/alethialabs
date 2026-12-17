// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// validGitRepoRefresher is one environment's refresher for an apps repo and a BYO chart repo.
func validGitRepoRefresher() GitRepoRefresher {
	return GitRepoRefresher{
		BindingID:      "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10",
		ConsoleURL:     "https://console.example.com",
		Audience:       "https://console.example.com/api/gitops",
		ServiceAccount: "alethia-git-repo-token-0123456789ab",
		Secrets: []GitRepoSecret{
			{RepoURL: "https://github.com/acme/charts", SecretName: "repo-byo-aaaaaaaaaaaa"},
			{RepoURL: "https://github.com/acme/apps", SecretName: "repo-apps-bbbbbbbbbbbb"},
		},
	}
}

// TestRenderGitRepoRefresher_Golden locks the rendered unit: the four objects, RBAC limited to
// get+patch on exactly the renewed Secrets, the projected token's audience and TTL, the hardening, and
// args that name every repo with its Secret. Every document must parse as YAML.
func TestRenderGitRepoRefresher_Golden(t *testing.T) {
	y, err := RenderGitRepoRefresher(validGitRepoRefresher(), "ghcr.io/alethialabs-io/runner:0.22.0")
	if err != nil {
		t.Fatal(err)
	}
	for _, doc := range strings.Split(y, "\n---\n") {
		var obj map[string]any
		if err := yaml.Unmarshal([]byte(doc), &obj); err != nil {
			t.Fatalf("a rendered document is not YAML: %v\n%s", err, doc)
		}
	}
	kinds := map[string]int{}
	for _, line := range strings.Split(y, "\n") {
		if strings.HasPrefix(line, "kind: ") {
			kinds[line]++
		}
	}
	for _, kind := range []string{"kind: ServiceAccount", "kind: Role", "kind: RoleBinding", "kind: Deployment"} {
		if kinds[kind] != 1 {
			t.Errorf("want exactly one top-level %q, got %d", kind, kinds[kind])
		}
	}
	for _, want := range []string{
		"name: alethia-git-repo-token-0123456789ab",
		"namespace: argocd",
		`resourceNames: ["repo-apps-bbbbbbbbbbbb", "repo-byo-aaaaaaaaaaaa"]`,
		`verbs: ["get", "patch"]`,
		`audience: "https://console.example.com/api/gitops"`,
		"expirationSeconds: 600",
		"readOnlyRootFilesystem: true",
		"runAsNonRoot: true",
		"allowPrivilegeEscalation: false",
		"- ALL",
		`image: "ghcr.io/alethialabs-io/runner:0.22.0"`,
		`- "git-repo-token"`,
		`- "--binding-id"`,
		`- "0b3c8f0e-5f7e-4d7c-9a51-2a1f4c7f9e10"`,
		`- "--token-file"`,
		`- "/var/run/secrets/alethia/gitops/token"`,
		`- "https://github.com/acme/apps=repo-apps-bbbbbbbbbbbb"`,
		`- "https://github.com/acme/charts=repo-byo-aaaaaaaaaaaa"`,
		"mountPath: /tmp",
	} {
		if !strings.Contains(y, want) {
			t.Errorf("render missing %q\n%s", want, y)
		}
	}
	// The refresher can do nothing but read and patch its own Secrets.
	for _, bad := range []string{`"create"`, `"delete"`, `"list"`, `"watch"`, `"*"`, "ClusterRole"} {
		if strings.Contains(y, bad) {
			t.Errorf("refresher RBAC too broad: contains %q", bad)
		}
	}
}

// TestRenderGitRepoRefresher_StableOrder: the same binding renders byte-identically whatever order the
// Secrets arrive in, so a re-deploy does not roll the Deployment for nothing.
func TestRenderGitRepoRefresher_StableOrder(t *testing.T) {
	a := validGitRepoRefresher()
	b := validGitRepoRefresher()
	b.Secrets[0], b.Secrets[1] = b.Secrets[1], b.Secrets[0]
	ya, _ := RenderGitRepoRefresher(a, "img:1")
	yb, _ := RenderGitRepoRefresher(b, "img:1")
	if ya != yb {
		t.Error("the render depends on the order of the Secrets")
	}
}

// TestRenderGitRepoRefresher_FailClosed: a missing or malformed field renders nothing.
func TestRenderGitRepoRefresher_FailClosed(t *testing.T) {
	cases := map[string]func(*GitRepoRefresher){
		"no binding id":           func(r *GitRepoRefresher) { r.BindingID = "" },
		"no audience":             func(r *GitRepoRefresher) { r.Audience = "" },
		"console URL not http(s)": func(r *GitRepoRefresher) { r.ConsoleURL = "file:///etc" },
		"bad ServiceAccount":      func(r *GitRepoRefresher) { r.ServiceAccount = "Bad_Name" },
		"no secrets":              func(r *GitRepoRefresher) { r.Secrets = nil },
		"bad secret name":         func(r *GitRepoRefresher) { r.Secrets[0].SecretName = "x\n  - injected" },
		"repo URL with a newline": func(r *GitRepoRefresher) { r.Secrets[0].RepoURL = "https://github.com/a/b\n- x" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := validGitRepoRefresher()
			mutate(&r)
			if y, err := RenderGitRepoRefresher(r, "img:1"); err == nil {
				t.Fatalf("want an error, got a render:\n%s", y)
			}
		})
	}
	if _, err := RenderGitRepoRefresher(validGitRepoRefresher(), ""); err == nil {
		t.Error("a missing runner image must error")
	}
}
