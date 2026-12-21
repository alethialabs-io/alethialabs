// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/runner/internal/version"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// How a runner isolates the jobs it claims.
//
// A runner Alethia operates (operator "managed", or any operator that is not exactly "self") is
// shared: it runs jobs for many organizations. Every job it runs — bundled templates included —
// runs in its own container through the container backend, with an allowlisted environment that
// carries only that job's own short-lived credentials. There is no setting that runs a job
// in-process on such a runner: a passthrough request is refused, and a container engine that
// cannot be used is refused, never replaced by in-process execution.
//
// A self-operated runner (operator exactly "self") runs one organization's jobs on that
// organization's own infrastructure. It may run jobs in-process, but only when its configuration
// says so in as many words (ALETHIA_SANDBOX_BACKEND=passthrough). Left unset, it uses the container
// backend like a hosted runner does, and a missing engine is a refusal that names both remedies.
//
// The one exception is a development build of the runner (version "dev": built from source, not a
// published image, which always bakes its commit). Such a build may run a managed runner in-process
// when it opts in, so a developer can exercise keyless federation against their own environment
// without a container engine. A published image never qualifies.
const (
	sandboxBackendEnv  = "ALETHIA_SANDBOX_BACKEND"
	backendContainer   = "container"
	backendPassthrough = "passthrough"

	// metadataAddr is the link-local cloud metadata endpoint every major cloud serves (Hetzner,
	// AWS, GCP, Azure, Alibaba). A hosted runner's job network must not reach it.
	metadataAddr = "169.254.169.254:80"
)

// containerFactory builds the container backend for an operator. A seam for tests.
type containerFactory func(operator string) (sandbox.Sandbox, error)

// selectSandbox picks this runner's isolation backend from its operator and ALETHIA_SANDBOX_BACKEND.
func selectSandbox(cfg Config) sandbox.Sandbox {
	return chooseSandbox(cfg.Operator, os.Getenv(sandboxBackendEnv), version.Version == "dev", newContainerSandbox)
}

// newContainerSandbox builds the container backend from ALETHIA_SANDBOX_* and wires the runner's
// verified engine cache into it.
func newContainerSandbox(operator string) (sandbox.Sandbox, error) {
	c, err := sandbox.NewContainerFromEnv(operator)
	if err != nil {
		return nil, err
	}
	c.Engines = sandboxEngineCache()
	return c, nil
}

// chooseSandbox is the isolation policy as a pure function of its inputs. It never returns a
// Passthrough for a runner that is not self-operated, unless devBuild is set and passthrough was
// asked for by name.
func chooseSandbox(operator, backend string, devBuild bool, newContainer containerFactory) sandbox.Sandbox {
	backend = strings.ToLower(strings.TrimSpace(backend))
	selfOperated := operator == "self"

	switch backend {
	case backendPassthrough:
		if selfOperated || devBuild {
			return sandbox.Passthrough{Operator: operator}
		}
		return sandbox.Refusing{Reason: fmt.Sprintf(
			"%s=%s is not allowed on a runner that is not self-operated (operator=%q): a hosted runner "+
				"runs every job in its own container. Remove the setting and give this runner a container "+
				"engine (ALETHIA_SANDBOX_RUNTIME, default docker; podman on the hosted runtime)",
			sandboxBackendEnv, backendPassthrough, operator)}
	case "", backendContainer:
		// The container backend, below.
	default:
		return sandbox.Refusing{Reason: fmt.Sprintf(
			"%s=%q names no isolation backend: use %q (or, on a self-operated runner only, %q)",
			sandboxBackendEnv, backend, backendContainer, backendPassthrough)}
	}

	sb, err := newContainer(operator)
	if err == nil {
		return sb
	}
	if selfOperated {
		return sandbox.Refusing{Reason: fmt.Sprintf(
			"the container backend is unavailable on this self-operated runner (%v). Give it a container "+
				"engine, or set %s=%s to run jobs in-process on this single-organization runner",
			err, sandboxBackendEnv, backendPassthrough)}
	}
	return sandbox.Refusing{Reason: fmt.Sprintf(
		"the container backend is unavailable on this hosted runner (operator=%q): %v. A hosted runner "+
			"runs every job in its own container and has no in-process fallback",
		operator, err)}
}

// bundledTemplatesOnly reports whether a job's project runs only Alethia's own bundled templates,
// with no bring-your-own IaC. It marks a sandbox stage Trusted; a nil config is not trusted.
func bundledTemplatesOnly(vc *types.ProjectConfig) bool {
	return vc != nil && vc.IacSource == nil
}

// SandboxPreflight checks, before the runner registers or claims a job, that it can isolate the
// jobs it will claim. It returns a one-line description of the isolation in force, or an error
// naming what to change. A hosted runner that fails it must not start: every job it claimed would
// be refused, or — before this check — run with less isolation than its operator expected.
func SandboxPreflight(cfg Config) (string, error) {
	return sandboxPreflight(cfg.Operator, selectSandbox(cfg), metadataReachable)
}

// sandboxPreflight is SandboxPreflight with the backend and the metadata probe passed in.
func sandboxPreflight(operator string, sb sandbox.Sandbox, metadataUp func() bool) (string, error) {
	switch s := sb.(type) {
	case sandbox.Refusing:
		return "", errors.New(s.Reason)
	case sandbox.Passthrough:
		// chooseSandbox returns one only to a self-operated runner or a development build that
		// asked for it by name.
		return fmt.Sprintf("job isolation: none — jobs run in-process (%s=%s, operator=%q)",
			sandboxBackendEnv, backendPassthrough, operator), nil
	case sandbox.Container:
		if operator == "self" {
			return fmt.Sprintf("job isolation: per-job container (%s)", s.Runtime), nil
		}
		if !s.EgressEnforced && !s.NetworkSeparated && !s.EgressPerJob {
			return "", fmt.Errorf(
				"this hosted runner (operator=%q) has the container backend but no network control for its "+
					"jobs, so the backend would refuse every job. Run it on a network with no route to the "+
					"host's private services or the metadata service and set ALETHIA_SANDBOX_NETWORK_SEPARATED=1, "+
					"or behind the default-deny egress proxy with ALETHIA_SANDBOX_EGRESS_ENFORCED=1", operator)
		}
		// A per-job-egress job container has no network namespace route at all, and the proxy
		// admits public addresses only; the runner's own network then shares nothing with a job.
		perJobOnly := s.EgressPerJob && !s.EgressEnforced && !s.NetworkSeparated
		if !perJobOnly && metadataUp() {
			return "", fmt.Errorf(
				"this hosted runner (operator=%q) declares network control for its jobs, but the cloud metadata "+
					"service (%s) answers from its network. Block it for containers on the host "+
					"(iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP) before starting the runner", operator, metadataAddr)
		}
		mode := "separated network"
		switch {
		case s.EgressPerJob:
			mode = "per-job egress proxy"
		case s.EgressEnforced:
			mode = "egress allowlist"
		}
		return fmt.Sprintf("job isolation: per-job container (%s), %s", s.Runtime, mode), nil
	}
	return "", fmt.Errorf("unknown isolation backend %T", sb)
}

// metadataReachable reports whether a TCP connection to the cloud metadata endpoint succeeds from
// this process's network namespace — the one a hosted runner's job containers share. A plain dial
// ignores HTTP(S)_PROXY, so the egress proxy cannot answer for it.
func metadataReachable() bool {
	conn, err := net.DialTimeout("tcp", metadataAddr, 2*time.Second)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// RunSandboxCanary is the `sandbox-canary` subcommand. It runs the same checks SandboxPreflight runs
// at start-up and then, on the container backend, one trivial job container through the real
// sandbox path (the stage user, the read-only root, the re-exec, result.json), whose stage checks
// from inside the job container that the metadata service does not answer. A nil return means a
// runner started with this image and this environment would accept and isolate jobs.
//
// mustNotReach lists further host:port addresses a job container must not be able to open a
// connection to — the other services on the runner's host. A name that does not resolve from the
// job's network counts as unreachable.
func RunSandboxCanary(ctx context.Context, operator string, mustNotReach []string, stdout, stderr io.Writer) error {
	sb := selectSandbox(Config{Operator: operator})
	return runSandboxCanary(ctx, operator, sb, metadataReachable, mustNotReach, stdout, stderr)
}

// stageCanaryPayload is what the canary stage checks from inside the job container.
type stageCanaryPayload struct {
	MustNotReach []string `json:"must_not_reach,omitempty"`
	// ExpectMemoryMax and ExpectPidsMax are the limits the backend gives a job container
	// (Container.MemLimit, Container.PidsLimit). The stage reads its own cgroup and fails unless
	// both are in force — a job container without its limits is not a sandbox.
	ExpectMemoryMax int64 `json:"expect_memory_max,omitempty"`
	ExpectPidsMax   int64 `json:"expect_pids_max,omitempty"`
}

// runSandboxCanary is RunSandboxCanary with the backend and the metadata probe passed in.
func runSandboxCanary(ctx context.Context, operator string, sb sandbox.Sandbox, metadataUp func() bool, mustNotReach []string, stdout, stderr io.Writer) error {
	desc, err := sandboxPreflight(operator, sb, metadataUp)
	if err != nil {
		return err
	}
	fmt.Fprintln(stdout, desc)
	if _, ok := sb.(sandbox.Container); !ok {
		return nil // no job container to start: an in-process runner (self-operated, by name)
	}
	workDir, err := newJobWorkDir("sandbox-canary")
	if err != nil {
		return fmt.Errorf("create the canary workdir: %w", err)
	}
	defer os.RemoveAll(workDir)
	payload := stageCanaryPayload{MustNotReach: mustNotReach}
	if c, ok := sb.(sandbox.Container); ok {
		if payload.ExpectMemoryMax, err = parseMemLimit(c.MemLimit); err != nil {
			return fmt.Errorf("the sandbox memory limit: %w", err)
		}
		if c.PidsLimit > 0 {
			payload.ExpectPidsMax = int64(c.PidsLimit)
		}
	}
	stage, err := newStage(sandbox.StageCanary, payload)
	if err != nil {
		return err
	}
	if err := sb.Run(ctx, sandbox.Spec{
		Kind: string(sandbox.StageCanary), JobID: "sandbox-canary", WorkDir: workDir, Stage: stage,
		// The canary runs no customer code; it is held to the rule bundled-template jobs are.
		Trusted: true,
		// Under per-job egress it may reach nothing: the stage checks a direct connection fails.
		Egress: &egress.Policy{},
		Stdout: stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stderr, "[sandbox] "+s) },
	}, func(context.Context) error { return runCanaryStage(workDir, payload) }); err != nil {
		return fmt.Errorf("the canary job container did not complete: %w", err)
	}
	fmt.Fprintln(stdout, "sandbox canary: a job container ran end to end")
	return nil
}

// runCanaryStage is the canary stage inside the job container: it fails if the metadata service, or
// any address the payload names, accepts a connection from the job's own network, and otherwise
// writes an empty result.
func runCanaryStage(workDir string, p stageCanaryPayload) error {
	var reached []string
	if metadataReachable() {
		reached = append(reached, metadataAddr+" (cloud metadata)")
	}
	for _, addr := range p.MustNotReach {
		if addr = strings.TrimSpace(addr); addr != "" && tcpReachable(addr) {
			reached = append(reached, addr)
		}
	}
	var stageErr error
	if len(reached) > 0 {
		stageErr = fmt.Errorf("a job container can open a connection to %s", strings.Join(reached, ", "))
	}
	if stageErr == nil {
		stageErr = checkJobLimits(cgroupRoot, p)
	}
	// Behind the per-job egress proxy the container must have no route of its own: a direct
	// connection to a public address fails, whatever the proxy would have said.
	if stageErr == nil && os.Getenv(sandbox.EnvEgressSocket) != "" && directPublicReachable() {
		stageErr = fmt.Errorf("a job container behind the per-job egress proxy can connect to %s directly", canaryPublicAddr)
	}
	return writeStageResult(workDir, stageResult{}, stageErr)
}

// tcpReachable reports whether a TCP connection to addr succeeds within two seconds. A name that
// does not resolve is unreachable.
func tcpReachable(addr string) bool {
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// canaryPublicAddr is a public address that answers on 443 from any network with a route out.
const canaryPublicAddr = "1.1.1.1:443"

// directPublicReachable reports whether a TCP connection to canaryPublicAddr succeeds without a
// proxy. A plain dial ignores HTTP(S)_PROXY.
func directPublicReachable() bool {
	return tcpReachable(canaryPublicAddr)
}

// cgroupRoot is where a job container sees its own cgroup. A var so a test can point it elsewhere.
var cgroupRoot = "/sys/fs/cgroup"

// checkJobLimits reads the job container's own cgroup v2 limits and fails unless memory.max and
// pids.max are the ones the backend set.
func checkJobLimits(root string, p stageCanaryPayload) error {
	for _, l := range []struct {
		file string
		want int64
	}{{"memory.max", p.ExpectMemoryMax}, {"pids.max", p.ExpectPidsMax}} {
		if l.want <= 0 {
			continue
		}
		b, err := os.ReadFile(filepath.Join(root, l.file))
		if err != nil {
			return fmt.Errorf("a job container cannot read its %s (no cgroup of its own?): %w", l.file, err)
		}
		got := strings.TrimSpace(string(b))
		if got != strconv.FormatInt(l.want, 10) {
			return fmt.Errorf("a job container's %s is %q, want %d: its limit is not in force", l.file, got, l.want)
		}
	}
	return nil
}

// parseMemLimit converts a container memory limit ("2g", "512m", "1073741824") to bytes, the way the
// engine reads it (binary units). Empty is no limit (0).
func parseMemLimit(s string) (int64, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return 0, nil
	}
	mult := int64(1)
	switch s[len(s)-1] {
	case 'k':
		mult = 1 << 10
	case 'm':
		mult = 1 << 20
	case 'g':
		mult = 1 << 30
	case 'b':
		mult = 1
	}
	if mult != 1 || s[len(s)-1] == 'b' {
		s = s[:len(s)-1]
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("%q is not a memory size", s)
	}
	return n * mult, nil
}
