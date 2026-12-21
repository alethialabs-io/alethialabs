// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"

	"gopkg.in/yaml.v3"
)

// T2KubeTokenBinEnv names the runner binary an exec-credential-plugin re-entry is handed to.
//
// WHY THIS EXISTS (run 48512030764). `cloud.writeExecKubeconfig` writes a kubeconfig whose exec
// plugin is `os.Executable() kube-token …`. In the runner that is the runner. In THIS process it is
// the compiled test binary, `e2e.test`, and a Go test binary treats `kube-token` as a positional
// argument it ignores — so every kubectl call through that kubeconfig ran THE WHOLE SUITE again,
// inheriting the parent's environment: the real-cloud gate, the cloud credentials and the max-config
// switches, but not ALETHIA_E2E_ENV, which defaults to `local<hex>`. On the azure full bar, the
// teardown's load-balancer release asked kubectl one question and the answer was a second, untracked,
// full max-config environment (`rg-alethia-nl-local…`, a running 3-node AKS cluster) that no
// teardown knew about, while the parent's destroy waited 41 minutes for kubectl to return and then
// ran out of its own window. Earlier `alethia-nl-local-*` soft-deleted key vaults on the same
// subscription say this was not the first time.
//
// The T2 test sets this to the runner binary it has just built, so the plugin call gets the real
// `kube-token` it was written for. Unset, the re-entry is refused — a test binary must never answer
// an exec-plugin call by running tests.
const T2KubeTokenBinEnv = "ALETHIA_E2E_KUBE_TOKEN_BIN"

// execPluginSubcommands are the runner subcommands a kubeconfig written in this process can make
// kubectl, helm or a tofu provider invoke on os.Executable().
var execPluginSubcommands = map[string]bool{
	"kube-token": true,
}

// runForward runs bin with args, wiring the plugin's stdio straight through, and returns its exit
// code. A variable so the pure test can observe the hand-off without building a runner.
var runForward = func(bin string, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	cmd := exec.Command(bin, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, stdout, stderr
	if err := cmd.Run(); err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return ee.ExitCode()
		}
		fmt.Fprintf(stderr, "e2e.test: could not run %s %s: %v\n", bin, strings.Join(args, " "), err)
		return 1
	}
	return 0
}

// handleExecPluginReentry decides whether this process was started as an exec-credential plugin
// rather than as a test binary. It reports handled=false for an ordinary test invocation, which
// TestMain then runs as usual. For a plugin call it either forwards to the runner named by
// T2KubeTokenBinEnv or refuses with exit 1 — never falls through to the tests.
func handleExecPluginReentry(args []string, getenv func(string) string, stdin io.Reader, stdout, stderr io.Writer) (code int, handled bool) {
	if len(args) == 0 || !execPluginSubcommands[args[0]] {
		return 0, false
	}
	bin := strings.TrimSpace(getenv(T2KubeTokenBinEnv))
	if bin == "" {
		fmt.Fprintf(stderr, "e2e.test was invoked as `%s`, an exec-credential plugin, and %s is unset — "+
			"refusing rather than running the test suite (which would provision a second, untracked "+
			"environment). See test/e2e/exec_plugin_reentry.go.\n", args[0], T2KubeTokenBinEnv)
		return 1, true
	}
	return runForward(bin, args, stdin, stdout, stderr), true
}

// pointExecPluginAt rewrites every exec-credential plugin `command` in a kubeconfig to bin, and
// reports how many it rewrote.
//
// A kubeconfig this test process writes through cloud.ConfigureKubeconfig names `e2e.test` as its
// plugin, which is answered only while T2KubeTokenBinEnv is in the caller's environment. The
// product's own kubectl probes run with an allowlisted environment that does not carry it, so a
// kubeconfig the teardown will use must name the runner binary directly instead of re-entering
// this one.
func pointExecPluginAt(raw []byte, bin string) ([]byte, int, error) {
	var cfg map[string]any
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return nil, 0, fmt.Errorf("parse kubeconfig: %w", err)
	}
	users, _ := cfg["users"].([]any)
	n := 0
	for _, u := range users {
		entry, _ := u.(map[string]any)
		user, _ := entry["user"].(map[string]any)
		execCfg, _ := user["exec"].(map[string]any)
		if execCfg == nil {
			continue
		}
		execCfg["command"] = bin
		n++
	}
	out, err := yaml.Marshal(cfg)
	if err != nil {
		return nil, 0, fmt.Errorf("render kubeconfig: %w", err)
	}
	return out, n, nil
}
