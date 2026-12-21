// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
)

// RunExecStage is the container-child entry point, dispatched from main.go when
// ALETHIA_RUNNER_EXEC_STAGE=1. It runs INSIDE the per-job sandbox container: it reads the
// serialized stage from the RW-mounted workdir, reconstructs the work via the SAME
// run*Stage functions the parent's Passthrough closure calls, and writes result.json back
// for the parent to read. The child IS the isolation boundary — there is no nested sandbox
// and it never holds the runner API client or the parent's theft-target secrets.
func RunExecStage(parent context.Context) error {
	// Graceful cancellation across the container boundary: a mid-flight cancel sends SIGINT
	// to the runtime CLI, which (foreground `docker|podman run` + --init) forwards it here,
	// to the container's main process. Translate that into ctx cancellation so the tofu it
	// runs is SIGINT'd gracefully (finish in-flight resource, write state, release the lock)
	// rather than the Go default of an abrupt process exit that would SIGKILL tofu via
	// Pdeathsig. A second signal within the runtime's grace window still hard-kills the tree.
	ctx, stop := signal.NotifyContext(parent, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	workDir := os.Getenv("ALETHIA_STAGE_WORKDIR")
	if workDir == "" {
		return fmt.Errorf("ALETHIA_STAGE_WORKDIR is required in exec-stage mode")
	}
	home := os.Getenv("HOME")
	if home != "" {
		_ = os.MkdirAll(home, 0o755)
	}
	if tmp := os.Getenv("TMPDIR"); tmp != "" {
		_ = os.MkdirAll(tmp, 0o700)
	}
	// The image's root filesystem is read-only (#9232), so the baked provider plugin cache cannot
	// take a provider it lacks. Give tofu a per-job cache under HOME that reuses every baked
	// provider through a link.
	if baked := os.Getenv("TF_PLUGIN_CACHE_DIR"); baked != "" && home != "" {
		dir, err := layerPluginCache(baked, filepath.Join(home, ".terraform.d", "plugin-cache"))
		if err != nil {
			return fmt.Errorf("prepare the per-job provider plugin cache: %w", err)
		}
		if err := os.Setenv("TF_PLUGIN_CACHE_DIR", dir); err != nil {
			return fmt.Errorf("set TF_PLUGIN_CACHE_DIR: %w", err)
		}
	}

	// Per-job egress: the container has no network of its own; the stage's tools reach the
	// runner's proxy for this job through 127.0.0.1:3128, forwarded to the socket in the workdir.
	if socket := os.Getenv(sandbox.EnvEgressSocket); socket != "" {
		if err := startStageEgress(ctx, socket); err != nil {
			return err
		}
	}

	raw, err := os.ReadFile(filepath.Join(workDir, "stage.json"))
	if err != nil {
		return fmt.Errorf("read stage.json: %w", err)
	}
	var st sandbox.Stage
	if err := json.Unmarshal(raw, &st); err != nil {
		return fmt.Errorf("parse stage.json: %w", err)
	}

	sec := stageSecretsFromEnv()
	switch st.Kind {
	case sandbox.StageDeploy, sandbox.StagePlan:
		var p stageDeployPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse deploy payload: %w", err)
		}
		return runDeployStage(ctx, p, sec, workDir, os.Stdout, os.Stderr)
	case sandbox.StageDestroy:
		var p stageDestroyPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse destroy payload: %w", err)
		}
		return runDestroyStage(ctx, p, sec, workDir, os.Stdout, os.Stderr)
	case sandbox.StageDrift:
		var p stageDriftPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse drift payload: %w", err)
		}
		return runDriftStage(ctx, p, sec, workDir, os.Stdout, os.Stderr)
	case sandbox.StageChartScan:
		var p stageChartScanPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse chart-scan payload: %w", err)
		}
		return runChartScanStage(ctx, p, workDir, os.Stdout, os.Stderr)
	case sandbox.StageIacScan:
		var p stageIacScanPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse iac-scan payload: %w", err)
		}
		return runIacScanStage(ctx, p, workDir, os.Stdout, os.Stderr)
	case sandbox.StageCanary:
		var p stageCanaryPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse canary payload: %w", err)
		}
		return runCanaryStage(workDir, p)
	case sandbox.StageAnalyzeRepo:
		var p stageAnalyzeRepoPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse analyze-repo payload: %w", err)
		}
		return runAnalyzeRepoStage(ctx, p, sec, workDir, os.Stdout)
	case sandbox.StageRunnerLifecycle:
		var p stageRunnerLifecyclePayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse runner-lifecycle payload: %w", err)
		}
		return runRunnerLifecycleStage(ctx, p, sec, workDir, os.Stdout, os.Stderr)
	case sandbox.StageStateImport:
		var p stageStateImportPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse state-import payload: %w", err)
		}
		return runStateImportStage(ctx, p, sec, workDir, os.Stdout, os.Stderr)
	case sandbox.StageClusterKeys:
		var p stageClusterKeysPayload
		if err := json.Unmarshal(st.Payload, &p); err != nil {
			return fmt.Errorf("parse cluster-keys payload: %w", err)
		}
		return runClusterKeysStage(ctx, p, workDir, os.Stdout, os.Stderr)
	default:
		return fmt.Errorf("unknown stage kind %q", st.Kind)
	}
}

// newJobWorkDir creates a per-job workdir (absolute path) the container mounts RW at the
// identical path; stage.json / result.json / the child HOME live under it.
func newJobWorkDir(jobID string) (string, error) {
	safe := sanitizeForPath(jobID)
	return os.MkdirTemp("", "alethia-stage-"+safe+"-*")
}

func sanitizeForPath(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			out = append(out, r)
		default:
			out = append(out, '-')
		}
	}
	return string(out)
}

// layerPluginCache builds a writable OpenTofu provider plugin cache at dst that reuses the
// read-only one at baked, and returns dst. The stage's root filesystem is read-only (#9232), and
// OpenTofu installs a provider it has to download into the cache first and fails the init when it
// cannot, so the image's baked cache cannot be TF_PLUGIN_CACHE_DIR any more.
//
// A cache entry is <host>/<namespace>/<type>/<version>/<os_arch>/. dst gets real directories down
// to <version> and one symlink per <os_arch> pointing at the baked package. OpenTofu's directory
// search follows a symlink only at the <os_arch> level (and at the base), and it hashes a package
// after resolving its symlinks, so every baked provider is found and verified as before; a new
// one is downloaded into dst, under the workdir. A missing baked cache leaves dst empty; a baked
// path already equal to dst is returned as it is.
func layerPluginCache(baked, dst string) (string, error) {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return "", err
	}
	src, err := filepath.EvalSymlinks(baked)
	if errors.Is(err, fs.ErrNotExist) {
		return dst, nil
	}
	if err != nil {
		return "", err
	}
	if same, err := filepath.EvalSymlinks(dst); err == nil && same == src {
		return dst, nil
	}
	// Exactly five levels: host/namespace/type/version/os_arch. Anything else in the cache is not
	// a package OpenTofu would read from it.
	pkgs, err := filepath.Glob(filepath.Join(src, "*", "*", "*", "*", "*"))
	if err != nil {
		return "", err
	}
	for _, pkg := range pkgs {
		info, err := os.Stat(pkg)
		if err != nil || !info.IsDir() {
			continue
		}
		rel, err := filepath.Rel(src, pkg)
		if err != nil {
			return "", err
		}
		link := filepath.Join(dst, rel)
		if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
			return "", err
		}
		if err := os.Symlink(pkg, link); err != nil && !errors.Is(err, fs.ErrExist) {
			return "", err
		}
	}
	return dst, nil
}

// startStageEgress forwards the loopback proxy address to the job's egress socket and points every
// tool the stage starts at it. NO_PROXY keeps only loopback direct: there is nothing else to reach
// directly from a container with no network.
func startStageEgress(ctx context.Context, socket string) error {
	if _, err := egress.Forward(ctx, egress.LoopbackProxyAddr, socket); err != nil {
		return fmt.Errorf("start the egress forwarder: %w", err)
	}
	// A console on the runner's loopback (a development or test control plane) is reached on the
	// same address inside the container, carried over its own socket.
	if consoleSocket, addr := os.Getenv(sandbox.EnvConsoleSocket), os.Getenv(sandbox.EnvConsoleForward); consoleSocket != "" && addr != "" {
		if _, err := egress.Forward(ctx, addr, consoleSocket); err != nil {
			return fmt.Errorf("start the console forwarder: %w", err)
		}
	}
	for k, v := range stageEgressEnv() {
		if err := os.Setenv(k, v); err != nil {
			return fmt.Errorf("set %s: %w", k, err)
		}
	}
	return nil
}

// stageEgressEnv is the environment a proxied stage sets for every tool it starts.
func stageEgressEnv() map[string]string {
	proxy := "http://" + egress.LoopbackProxyAddr
	return map[string]string{
		"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "http_proxy": proxy, "https_proxy": proxy,
		"NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1",
		// The repository URL rule then leaves name resolution to the proxy, which checks every
		// address it connects to (packages/core/git).
		git.EgressProxiedEnv: "1",
		// The proxy refuses the instance metadata service; tell the AWS SDK (and the OpenTofu aws
		// provider, which uses it) not to try it, so a missing credential is a clear error rather
		// than a metadata fallback that can only be refused.
		"AWS_EC2_METADATA_DISABLED": "true",
	}
}
