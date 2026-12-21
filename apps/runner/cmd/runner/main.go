// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/runner/internal/agent"
	"github.com/alethialabs-io/alethialabs/apps/runner/internal/cgroupinit"
	"github.com/alethialabs-io/alethialabs/apps/runner/internal/config"
	"github.com/alethialabs-io/alethialabs/apps/runner/internal/obs"
	"github.com/alethialabs-io/alethialabs/apps/runner/internal/version"
)

// subcommands are the one-shot and sidecar modes the runner binary also serves, dispatched BEFORE
// the normal boot.
//
// Every one of them must be handled before `ALETHIA_RUNNER_EXEC_STAGE` and before bootstrap
// registration: kube-token is re-entered from inside the sandbox child (where that env var is set,
// so falling through would recurse); the token refreshers loop until SIGTERM; and the one-shot Jobs
// run with an allowlisted env that carries no runner token to register with.
//
// A TABLE rather than a chain of `if os.Args[1] == …` blocks, because a chain of eight
// near-identical branches inside main() is untestable — a subcommand renamed or dropped compiles
// cleanly and is only discovered when a Job silently boots the agent instead of doing its work.
var subcommands = map[string]func(context.Context, []string) error{
	// Kubernetes exec-credential-plugin: kubectl/helm invoke `<runner> kube-token …` from the
	// kubeconfig the runner writes, to mint a short-lived cluster token in-process, CLI-free.
	"kube-token": agent.RunKubeToken,
	// Keyless DB-auth refresher (#722): a sidecar minting a short-lived DB token from the pod's
	// Workload Identity onto a shared file the local proxy reads. Long-running.
	"db-token": agent.RunDBToken,
	// Keyless DB-auth PROXY (#722, epic #1500): a sidecar serving a password-free endpoint on
	// 127.0.0.1, minting per upstream connection so nothing is ever at rest. Long-running.
	"db-authproxy": agent.RunDBAuthProxy,
	// Keyless DB least-privilege bootstrap (#722): a one-shot Job creating the scoped app role, the
	// alternative to handing the app superuser/AAD-admin.
	"db-bootstrap": agent.RunDBBootstrap,
	// In-cluster Harbor bootstrap (#2431): a one-shot Job minting the project-scoped PULL robot for
	// a Hetzner `registry` node and writing the dockerconfigjson. It runs IN the cluster because
	// Harbor's API answers only on the cluster network — which also keeps the credential out of the
	// runner process entirely.
	"harbor-bootstrap": agent.RunHarborBootstrap,
	// In-cluster Vault bootstrap (#2432 platform, #3154 marketplace): a one-shot Job running
	// `vault operator init`, unsealing, mounting KV v2 and revoking the root token before it exits.
	// It runs IN the cluster for the same two reasons harbor-bootstrap does — Vault answers on the
	// cluster network only, and the unseal key is generated, used and stored without ever entering
	// the runner process, a log line, or execution_metadata.
	//
	// Both renderers emit it: packages/core/argocd/addon_bootstrap.go (the marketplace add-on, with
	// --init-only) and packages/core/argocd/vault.go (the platform Vault carrying hetzner's `secret`
	// kind, which also seeds secrets and mints the ESO token).
	"vault-bootstrap": agent.RunVaultBootstrap,
	// Keyless cross-account registry-pull refresher: a standalone in-cluster Deployment keeping the
	// <slug>-pull dockerconfigjson fresh from the pod's Workload Identity. Long-running.
	"registry-token": agent.RunRegistryToken,
	// The helm_registry analogue of registry-token, for OCI chart repos (#1185). Long-running.
	"helm-repo-token": agent.RunHelmRepoToken,
	// The ArgoCD git credential refresher (#9423): keeps the GitHub repository Secrets ArgoCD reads
	// fresh past the one-hour installation token, minting through the console with the pod's
	// projected ServiceAccount token. Long-running.
	"git-repo-token": agent.RunGitRepoToken,
	// One-shot: talosconfig on stdin, a freshly minted admin kubeconfig on stdout — MintTalosKubeconfig
	// with its SSRF guard (#5339). The T2 e2e harness runs outside the runner and re-mints the hetzner
	// cluster's 1h admin certificate through this before each phase and before its teardown.
	"talos-kubeconfig": agent.RunTalosKubeconfig,
	// One-shot: the production deploy runs the NEW runner image with the production sandbox options
	// once, before it replaces the running runner (scripts/ci/deploy-console-remote.sh). It passes
	// only if this runner could start AND a trivial job container runs end to end.
	"sandbox-canary": runSandboxCanary,
	// The hosted runner container's entrypoint: starts as root in a private cgroup namespace,
	// delegates a cgroup v2 subtree to the runner user (so rootless podman can give each job
	// container its memory, pids and cpu limits), drops root and execs the command after `--`.
	"cgroup-init": func(_ context.Context, args []string) error { return cgroupinit.Main(args) },
}

// dispatchSubcommand runs the subcommand named by args[0], if there is one.
//
// Returns handled=false when args name no subcommand, so main() falls through to the normal boot.
// The error is returned rather than exited on, so the decision is testable.
func dispatchSubcommand(ctx context.Context, args []string) (handled bool, err error) {
	if len(args) == 0 {
		return false, nil
	}
	run, ok := subcommands[args[0]]
	if !ok {
		return false, nil
	}
	return true, run(ctx, args[1:])
}

func main() {
	if handled, err := dispatchSubcommand(context.Background(), os.Args[1:]); handled {
		if err != nil {
			fmt.Fprintf(os.Stderr, "%s error: %v\n", os.Args[1], err)
			os.Exit(1)
		}
		return
	}

	// Container-sandbox child mode: this process was re-exec'd INSIDE a per-job sandbox
	// container to run one untrusted stage. It has an allowlisted env only (no runner
	// token / storage keys / bootstrap token), so it must run the stage and exit BEFORE
	// the normal boot (which would try to bootstrap-register). See sandbox.Container.
	if os.Getenv("ALETHIA_RUNNER_EXEC_STAGE") == "1" {
		if err := agent.RunExecStage(context.Background()); err != nil {
			fmt.Fprintf(os.Stderr, "exec-stage error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	cfg := agent.Config{
		Operator:    runnerOperator(),
		Providers:   runnerProviders(),
		AlethiaURL:  os.Getenv("ALETHIA_WEB_ORIGIN"),
		RunnerID:    os.Getenv("ALETHIA_RUNNER_ID"),
		RunnerToken: os.Getenv("ALETHIA_RUNNER_TOKEN"),
	}

	fmt.Printf("runner %s\n", version.Version)

	if !startupConfigUsable(os.Getenv, os.Stderr) {
		os.Exit(1)
	}
	if !engineSettingsUsable(os.Getenv, os.Stat, os.Stderr) {
		os.Exit(1)
	}
	// Job isolation, before the runner registers or claims anything: a hosted runner that cannot
	// run every job in its own container does not start (agent/sandbox_select.go).
	isolation, err := agent.SandboxPreflight(cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "refusing to start: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(isolation)

	if cfg.AlethiaURL == "" {
		fmt.Fprintln(os.Stderr, "Error: ALETHIA_WEB_ORIGIN is required (set it to your Alethia control-plane URL).")
		os.Exit(1)
	}

	// A scaler-provisioned VM boots without credentials: self-register via the
	// bootstrap token, then persist the result into the env so any worker subprocesses
	// (ALETHIA_RUNNER_SLOTS > 1) inherit it rather than each re-bootstrapping.
	if cfg.RunnerID == "" || cfg.RunnerToken == "" {
		if bt := os.Getenv("ALETHIA_RUNNER_BOOTSTRAP_TOKEN"); bt != "" {
			id, token, err := agent.BootstrapRunner(cfg.AlethiaURL, bt, cfg.Providers)
			if err != nil {
				fmt.Fprintf(os.Stderr, "Error: runner bootstrap failed: %v\n", err)
				os.Exit(1)
			}
			cfg.RunnerID = id
			cfg.RunnerToken = token
			_ = os.Setenv("ALETHIA_RUNNER_ID", id)
			_ = os.Setenv("ALETHIA_RUNNER_TOKEN", token)
			fmt.Println("runner self-registered via bootstrap token")
		}
	}

	if cfg.RunnerID == "" || cfg.RunnerToken == "" {
		fmt.Fprintln(os.Stderr, "Error: ALETHIA_RUNNER_ID and ALETHIA_RUNNER_TOKEN environment variables are required.")
		os.Exit(1)
	}

	// OpenTelemetry traces + metrics (endpoint-gated: a complete no-op unless
	// OTEL_EXPORTER_OTLP_ENDPOINT is set). Never fatal — a telemetry setup error is logged
	// and the runner provisions on without it. The deferred shutdown flushes buffered spans
	// on a clean drain (SIGTERM → the agent returns nil → this defer runs).
	otelShutdown, otelErr := obs.Setup(context.Background(), version.Version)
	if otelErr != nil {
		fmt.Fprintf(os.Stderr, "Warning: OpenTelemetry setup failed; continuing without telemetry: %v\n", otelErr)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = otelShutdown(shutdownCtx)
	}()

	// Sentry error tracking (DSN-gated: a complete no-op unless SENTRY_DSN is set). Never fatal —
	// an init error is logged and the runner provisions on without it. The deferred flush ships any
	// buffered events on a clean drain (SIGTERM → the agent returns → this defer runs).
	sentryFlush, sentryErr := agent.InitSentry(version.Version)
	if sentryErr != nil {
		fmt.Fprintf(os.Stderr, "Warning: Sentry setup failed; continuing without error tracking: %v\n", sentryErr)
	}
	defer sentryFlush()

	// Concurrency: a single logical runner can run N jobs as N worker subprocesses.
	// A worker child (or the default single-slot runner) runs the agent loop in-process;
	// otherwise this process supervises the worker pool. Default slots=1 → exactly the
	// previous behavior (no subprocess).
	slots := runnerSlots()
	if os.Getenv("ALETHIA_RUNNER_WORKER") == "1" || slots <= 1 {
		w := agent.New(cfg)
		if err := w.Run(context.Background()); err != nil {
			fmt.Fprintf(os.Stderr, "Runner error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	fmt.Printf("supervisor: running %d concurrent worker slots\n", slots)
	if err := agent.SuperviseWorkers(context.Background(), slots, agent.RealWorkerSpawn); err != nil {
		fmt.Fprintf(os.Stderr, "Supervisor error: %v\n", err)
		os.Exit(1)
	}
}

// startupConfigUsable runs the self-hosted start-up configuration check (internal/config says when
// it applies) and reports whether the runner may boot. On a refusal it writes the error, which names
// every value that is not usable and never the value, to stderr.
func startupConfigUsable(getenv func(string) string, stderr io.Writer) bool {
	if err := config.Check(getenv); err != nil {
		fmt.Fprintf(stderr, "Error: %v\n", err)
		return false
	}
	return true
}

// engineSettingsUsable validates the operator's engine and provider sources (ALETHIA_ENGINE_SOURCE,
// TF_CLI_CONFIG_FILE; docs/design/iac-engine-selection.md §6) once at start-up and reports whether the
// runner may boot. The values themselves reach every job through the process environment: `tofu`
// inherits it, and the container sandbox allowlists exactly these two keys. Unlike
// startupConfigUsable's, these refusals name the value, as the spec's texts do: neither setting
// is meant to hold a secret, and a mirror URL carrying credentials is refused.
func engineSettingsUsable(getenv func(string) string, stat func(string) (os.FileInfo, error), stderr io.Writer) bool {
	if _, err := agent.LoadEngineSettings(getenv, stat); err != nil {
		fmt.Fprintf(stderr, "Error: %v\n", err)
		return false
	}
	return true
}

// runnerSlots reads ALETHIA_RUNNER_SLOTS (concurrent jobs per runner). Defaults to 1
// (and clamps invalid/low values to 1).
func runnerSlots() int {
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("ALETHIA_RUNNER_SLOTS"))); err == nil && n >= 1 {
		return n
	}
	return 1
}

// runnerOperator resolves who operates this runner ("managed" | "self"), defaulting
// to "self". Falls back to the legacy ALETHIA_RUNNER_MODE env var (cloud-hosted →
// managed, self-hosted → self) so already-deployed task definitions keep working
// until their next update rolls the new var.
func runnerOperator() string {
	if v := os.Getenv("ALETHIA_RUNNER_OPERATOR"); v != "" {
		return v
	}
	switch os.Getenv("ALETHIA_RUNNER_MODE") {
	case "cloud-hosted":
		return "managed"
	case "self-hosted":
		return "self"
	}
	return "self"
}

// runnerProviders parses ALETHIA_RUNNER_PROVIDERS (comma-separated cloud providers,
// e.g. "aws" on a lean per-cloud image). Empty/unset → nil → the runner claims any
// provider (the full/self-host image).
func runnerProviders() []string {
	raw := os.Getenv("ALETHIA_RUNNER_PROVIDERS")
	if raw == "" {
		return nil
	}
	var out []string
	for _, p := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

// runSandboxCanary is the `sandbox-canary` subcommand: `runner sandbox-canary [--must-not-reach
// host:port,host:port]`. The list names the other services on the runner's host that a job
// container must not be able to connect to.
func runSandboxCanary(ctx context.Context, args []string) error {
	var mustNotReach []string
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--must-not-reach" && i+1 < len(args):
			mustNotReach = append(mustNotReach, strings.Split(args[i+1], ",")...)
			i++
		case strings.HasPrefix(args[i], "--must-not-reach="):
			mustNotReach = append(mustNotReach, strings.Split(strings.TrimPrefix(args[i], "--must-not-reach="), ",")...)
		default:
			return fmt.Errorf("sandbox-canary: unknown argument %q (usage: sandbox-canary [--must-not-reach host:port,...])", args[i])
		}
	}
	return agent.RunSandboxCanary(ctx, runnerOperator(), mustNotReach, os.Stdout, os.Stderr)
}
