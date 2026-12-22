// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"bytes"
	"io"
	"strings"
	"testing"
)

// TestExecPluginReentryNeverRunsTheSuite pins the three answers handleExecPluginReentry gives:
// an ordinary test invocation is left alone, a plugin call with no runner is refused, and a plugin
// call with a runner is forwarded verbatim. The second is the one that matters — before it, the
// test binary answered `kube-token` by running every test, which on run 48512030764 provisioned a
// second, untracked azure environment.
func TestExecPluginReentryNeverRunsTheSuite(t *testing.T) {
	var gotBin string
	var gotArgs []string
	orig := runForward
	runForward = func(bin string, args []string, _ io.Reader, _, _ io.Writer) int {
		gotBin, gotArgs = bin, args
		return 7
	}
	t.Cleanup(func() { runForward = orig })

	env := func(v string) func(string) string {
		return func(k string) string {
			if k == T2KubeTokenBinEnv {
				return v
			}
			return ""
		}
	}

	for _, args := range [][]string{nil, {"-test.run", "TestX"}, {"-test.v"}, {"talos"}} {
		if _, handled := handleExecPluginReentry(args, env("/bin/runner"), nil, io.Discard, io.Discard); handled {
			t.Errorf("args %q: an ordinary test invocation was intercepted", args)
		}
	}

	var stderr bytes.Buffer
	code, handled := handleExecPluginReentry([]string{"kube-token", "--provider", "azure"}, env(""), nil, io.Discard, &stderr)
	if !handled || code != 1 {
		t.Fatalf("kube-token with no runner: handled=%v code=%d, want handled=true code=1", handled, code)
	}
	if !strings.Contains(stderr.String(), T2KubeTokenBinEnv) {
		t.Errorf("the refusal does not name %s: %q", T2KubeTokenBinEnv, stderr.String())
	}
	if gotBin != "" {
		t.Errorf("a refused re-entry still forwarded to %q", gotBin)
	}

	args := []string{"kube-token", "--provider", "azure"}
	code, handled = handleExecPluginReentry(args, env("/tmp/alethia-runner"), nil, io.Discard, io.Discard)
	if !handled || code != 7 {
		t.Fatalf("kube-token with a runner: handled=%v code=%d, want handled=true and the runner's code 7", handled, code)
	}
	if gotBin != "/tmp/alethia-runner" || strings.Join(gotArgs, " ") != strings.Join(args, " ") {
		t.Errorf("forwarded %q %q, want /tmp/alethia-runner %q", gotBin, gotArgs, args)
	}
}

// TestPointExecPluginAt pins that every exec user is pointed at the runner, and that a kubeconfig
// with no exec user is reported as such rather than rewritten into something that claims one.
func TestPointExecPluginAt(t *testing.T) {
	raw := []byte(`apiVersion: v1
kind: Config
clusters:
- name: c
  cluster:
    server: https://example.invalid
current-context: c
users:
- name: c
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1beta1
      command: /tmp/go-build1/b001/e2e.test
      args: [kube-token, --provider, aws]
`)
	out, n, err := pointExecPluginAt(raw, "/tmp/alethia-runner")
	if err != nil || n != 1 {
		t.Fatalf("pointExecPluginAt = %d, %v; want 1, nil", n, err)
	}
	if !strings.Contains(string(out), "command: /tmp/alethia-runner") || strings.Contains(string(out), "e2e.test") {
		t.Fatalf("plugin not rewritten:\n%s", out)
	}
	if !strings.Contains(string(out), "kube-token") || !strings.Contains(string(out), "https://example.invalid") {
		t.Fatalf("rewrite lost the rest of the kubeconfig:\n%s", out)
	}

	_, n, err = pointExecPluginAt([]byte("users:\n- name: c\n  user:\n    token: x\n"), "/tmp/alethia-runner")
	if err != nil || n != 0 {
		t.Fatalf("static-token kubeconfig: got %d, %v; want 0, nil", n, err)
	}
	if _, _, err := pointExecPluginAt([]byte("users: [unclosed"), "/x"); err == nil {
		t.Fatal("malformed kubeconfig: want an error")
	}
}
