// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package sandbox is the seam through which the runner executes a job's untrusted
// portion (customer OpenTofu HCL run via `tofu`, customer Helm charts applied via
// `helm`/`kubectl`). Today the runner runs this work in-process with the host's full
// environment — which is safe ONLY because it currently runs Alethia's own trusted
// templates. Bringing-your-own IaC/Helm makes that unsafe (untrusted code would
// inherit platform creds + the receipt-signing key + the storage master key).
//
// The runner calls Sandbox.Run instead of invoking the provisioner directly, and the
// backend decides the isolation: Container runs each job in its own container with an
// allowlisted environment; Passthrough runs it in-process; Refusing runs nothing. The
// runner's policy (apps/runner/internal/agent/sandbox_select.go) gives every hosted runner
// the container backend, and Passthrough only to a self-operated runner that asks for it.
package sandbox

import (
	"context"
	"encoding/json"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
)

// Job is the untrusted unit of work to run inside the sandbox. The Passthrough
// backend calls it in-process; isolating backends run the equivalent work in an
// isolated subprocess/container (re-execing the runner binary), so the closure is
// the in-process degenerate case and Spec carries the isolation intent for both.
type Job func(ctx context.Context) error

// StageKind labels the serialized work a container backend reconstructs in the
// re-exec'd child. It mirrors Spec.Kind but is the typed contract both the parent
// (which marshals the payload) and the child (which dispatches on it) share.
type StageKind string

const (
	StageDeploy    StageKind = "deploy"
	StagePlan      StageKind = "plan"
	StageDestroy   StageKind = "destroy"
	StageDrift     StageKind = "drift"
	StageChartScan StageKind = "chart_scan"
	StageIacScan   StageKind = "iac_scan"
	// StageClusterKeys reads a cluster's ServiceAccount issuer and public keys in a fresh stage that
	// runs no customer code, for the GitOps credential binding of a bring-your-own IaC deploy (#9522).
	StageClusterKeys StageKind = "cluster_keys"
	// StageCanary runs no work at all: it proves a job container starts, dispatches and writes its
	// result, and checks from inside the job container that the cloud metadata service does not
	// answer. The runner's `sandbox-canary` subcommand runs it before a hosted runner is replaced.
	StageCanary StageKind = "canary"
	// StageAnalyzeRepo clones a repository and writes its static digest; no repository code runs.
	StageAnalyzeRepo StageKind = "analyze_repo"
	// StageRunnerLifecycle runs OpenTofu over Alethia's runner templates to deploy, update or
	// destroy a runner in a customer's cloud.
	StageRunnerLifecycle StageKind = "runner_lifecycle"
	// StageStateImport is the break-glass import of one orphaned resource into an environment's state.
	StageStateImport StageKind = "state_import"
)

// Stage is the serialized, self-contained description of the untrusted work. The
// Passthrough backend IGNORES it (it runs the in-process closure); the Container
// backend IGNORES the closure and reconstructs the work from Stage in a re-exec'd
// child. The single call site builds BOTH from the same params, so the two backends
// converge on identical work. Payload is the JSON of a per-kind struct owned by the
// runner (agent) package — this package keeps it opaque so it stays dependency-light.
// Payload carries NO secrets: they cross on Spec.Secrets, into this job's child env only.
type Stage struct {
	Kind    StageKind       `json:"kind"`
	Payload json.RawMessage `json:"payload"`
}

// Spec describes one sandboxed execution. It starts intentionally minimal — env
// allowlist, network policy, and resource limits are added to Spec as the isolating
// backends that enforce them land, so callers adopt the seam now and the fields grow
// underneath without a churn of call sites.
type Spec struct {
	// Kind labels the work for logs/metrics: "deploy" | "plan" | "destroy" | "byo-*".
	Kind string
	// JobID / Provider annotate the sandbox for observability and cleanup.
	JobID    string
	Provider string
	// Warn is an optional per-job sink for a single human-readable warning (wire it
	// to the job's log stream). Backends use it to surface, e.g., "isolation disabled".
	Warn func(string)
	// Stage is the serialized work for isolating backends (nil for a closure-only
	// call — Passthrough never needs it). The container backend requires it.
	Stage *Stage
	// WorkDir is the per-job directory the caller created: the container backend
	// writes stage.json into it and RW-mounts it, and the child writes result.json
	// back into it for the parent to read. Required by the container backend.
	WorkDir string
	// Stdout/Stderr receive the child's streamed output (container backend pipes the
	// re-exec'd process here). Optional; nil discards.
	Stdout io.Writer
	Stderr io.Writer
	// NoEgress requests deny-all networking for this stage (e.g. chart_scan renders a
	// local chart and needs no network). Backends that can't enforce it must fail closed
	// rather than silently allow egress.
	NoEgress bool
	// Trusted marks a stage that executes no customer-supplied code: it runs only Alethia's own
	// bundled templates and tools, though it may read customer data (a repository it only parses,
	// the variables of a bundled template). Customer IaC, a customer chart rendered with its own
	// templates, or anything that runs a customer's providers is untrusted. It relaxes nothing about isolation (the stage still runs
	// in its own container with a scrubbed environment); on a managed runner it only lets the
	// stage run on a separated network instead of the egress allowlist. The zero value is
	// untrusted, so a call site that does not set it gets the strict rule.
	Trusted bool
	// Egress is what this stage may reach when the container backend serves it a per-job egress
	// proxy (Container.EgressPerJob). Such a stage without a policy is refused. Other backends and
	// modes ignore it.
	Egress *egress.Policy
	// Secrets is THIS job's secret material, keyed by the env var the re-exec'd stage child
	// reads it back from (the Env* constants below). It is the only channel by which a
	// per-job secret crosses the isolation boundary: the container backend injects each
	// allowlisted key into this job's child env (by name on the argv, value on the runtime
	// CLI's own cmd.Env — #2041) and drops any other key. It is never written to the
	// runner's process env, which is shared by every job the process runs and readable on
	// /proc. Passthrough ignores it: its in-process closure already holds the Go value.
	Secrets map[string]string
}

// The env keys a per-job secret crosses the container boundary on (Spec.Secrets keys). The
// runner (agent) package renders its stageSecrets into these and the child reads them back.
// Adding one means adding it to stageSecretEnvKeys in container.go too, or it is dropped.
const (
	// EnvStateToken is the per-job tofu-state token. The child reads it back as the http
	// backend's password; its own provisioner re-publishes it to tofu under the same name.
	EnvStateToken = "TF_HTTP_PASSWORD"
	// EnvGitToken is the BYO repo git token.
	EnvGitToken = "ALETHIA_STAGE_GIT_TOKEN"
	// EnvGitTokens is the JSON map repo URL → git token for charts on another provider.
	EnvGitTokens = "ALETHIA_STAGE_GIT_TOKENS"
	// EnvAddonSecrets is the JSON map add-on id → secret field key → plaintext (#640).
	EnvAddonSecrets = "ALETHIA_STAGE_ADDON_SECRETS"
	// EnvTalosConfig is a hetzner-talos Fabric's admin talosconfig (#1389).
	EnvTalosConfig = "ALETHIA_STAGE_TALOS_CONFIG"
)

// Sandbox runs one untrusted Job within an isolation context. An implementation MUST
// NOT broaden the caller's blast radius relative to running the Job directly (the
// Passthrough backend is the neutral, no-isolation baseline).
type Sandbox interface {
	Run(ctx context.Context, spec Spec, job Job) error
}
