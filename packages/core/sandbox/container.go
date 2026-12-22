// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/selfimage"
)

// Container runs a job's untrusted work in a fresh per-job container by re-exec'ing
// the runner binary (ALETHIA_RUNNER_EXEC_STAGE=1) inside `<runtime> run`. The child
// gets ONLY an allowlisted environment (never the parent's ALETHIA_RUNNER_TOKEN /
// ALETHIA_STORAGE_* / bootstrap / receipt-signing key), a separate PID namespace (so
// it cannot read the parent's /proc), and — on the managed fleet — a default-deny
// egress net (so it cannot reach 169.254.169.254 metadata, which serves the VM's
// cloud-init incl. the storage master key + bootstrap token).
//
// It is fail-closed: it refuses to run untrusted work on an operator=managed runner
// unless egress enforcement is confirmed (ALETHIA_SANDBOX_EGRESS_ENFORCED=1), and the
// pre-exec assertNoSecrets guard aborts if any denylisted secret would reach the child.
type Container struct {
	// Runtime is the container CLI: "docker" (local dev) or "podman" (fleet).
	Runtime string
	// Image is the container image; defaults to this runner's own image ref so the
	// baked tofu/helm/templates/plugin-cache/exec-plugins are present.
	Image string
	// Operator is the runner operator ("managed" | "self").
	Operator string
	// EgressEnforced reports that the runtime constrains egress (default-deny + IMDS
	// block). The managed fail-closed gate requires it; local/self dev does not.
	EgressEnforced bool
	// NetworkSeparated reports that the stage's network has no route to the host's private
	// services or to the cloud metadata service, while public egress stays open
	// (ALETHIA_SANDBOX_NETWORK_SEPARATED=1). It is weaker than EgressEnforced: on a managed
	// runner it admits a stage the runner marked Trusted (a bundled template), never untrusted
	// work. The runner verifies the metadata half at start-up before it accepts any job.
	NetworkSeparated bool
	// EgressPerJob runs every egress-permitted stage with no network of its own (--network none)
	// and serves that stage alone a proxy on a Unix socket in its workdir, admitting only what
	// Spec.Egress allows (ALETHIA_SANDBOX_EGRESS=per-job; docs/design/hosted-runner-egress.md). It
	// is egress enforcement: it admits untrusted work on a managed runner like EgressEnforced.
	EgressPerJob bool
	// Network is the --network value (e.g. an egress-filtered net name on the fleet, or
	// "none" for a no-egress stage). Empty uses the runtime default.
	Network string
	// User is the --user the stage runs as: the container uid the engine maps onto the runner's own
	// host uid — "<uid>:<gid>" of the runner on a rootful engine and on rootless podman (with
	// Userns keep-id), "0:0" on rootless docker. Never the image's default user, which under a
	// rootless engine is a subordinate host uid. NewContainerFromEnv decides it from the engine
	// (stage_user.go, #9218, #9230).
	User string
	// Userns is the --userns the stage runs with: "keep-id" on rootless podman, else empty.
	Userns    string
	PidsLimit int
	MemLimit  string // e.g. "2g"
	// Engines is the runner host's verified OpenTofu engine cache. Nil leaves engine resolution
	// entirely to the stage (it downloads into its own per-job HOME). When set, the stage reads the
	// cache and never downloads; a version it lacks is verified into the cache by the runner and
	// mounted read-only for a second start (Run, provideEngine).
	Engines *EngineCache
}

// EngineCache is the runner host's engine cache as the container backend uses it
// (docs/design/iac-engine-selection.md §5.5). Only the runner writes it; a stage sees at most one
// version's directory, read-only.
type EngineCache struct {
	// Dir is the cache root, an absolute host path holding <version>/tofu.
	Dir string
	// Ensure verifies version into Dir/<version> (a cache hit, or one verified download) and returns
	// that directory. It runs in the runner, outside the sandbox (tofu.EnsureCachedEngine).
	Ensure func(ctx context.Context, version string) (string, error)
}

// EnvEngineCacheDir is the stage key naming the host engine cache root to a sandboxed stage
// (tofu.StageEngineCacheDirEnv; a runner test holds the two equal). Its presence also tells the stage
// never to download an engine.
const EnvEngineCacheDir = "ALETHIA_STAGE_ENGINE_CACHE_DIR"

// engineVersionRe is the one shape of engine request the runner acts on: an exact version, an
// optional prerelease included. It has no path separator, so the mounted directory is always a
// direct child of the cache root.
var engineVersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$`)

var _ Sandbox = Container{}

// NewContainerFromEnv builds a Container from ALETHIA_SANDBOX_* env, defaulting the image to the
// runner's own image ref: ALETHIA_SANDBOX_IMAGE first, then selfimage.Ref() (the operator override
// ALETHIA_RUNNER_IMAGE, else the ref baked into a published runner image at build time).
func NewContainerFromEnv(operator string) (Container, error) {
	runtime := strings.TrimSpace(os.Getenv("ALETHIA_SANDBOX_RUNTIME"))
	if runtime == "" {
		runtime = "docker"
	}
	if _, err := exec.LookPath(runtime); err != nil {
		return Container{}, fmt.Errorf("sandbox runtime %q not found on PATH: %w", runtime, err)
	}
	image := strings.TrimSpace(os.Getenv("ALETHIA_SANDBOX_IMAGE"))
	if image == "" {
		image = selfimage.Ref()
	}
	c := Container{
		Runtime:        runtime,
		Image:          image,
		Operator:       operator,
		EgressEnforced: envTrue("ALETHIA_SANDBOX_EGRESS_ENFORCED"),
		// Declared by the deployment; the runner re-checks its metadata half at start-up.
		NetworkSeparated: envTrue("ALETHIA_SANDBOX_NETWORK_SEPARATED"),
		EgressPerJob:     strings.EqualFold(strings.TrimSpace(os.Getenv(EnvSandboxEgress)), EgressModePerJob),
		Network:          strings.TrimSpace(os.Getenv("ALETHIA_SANDBOX_NETWORK")),
		PidsLimit:        512,
		MemLimit:         envOr("ALETHIA_SANDBOX_MEMORY", "2g"),
	}
	if c.Image == "" {
		// Reached only by a runner with no published image ref — a locally built or natively run
		// one. Name both remedies rather than only the sandbox variable, because the usual cause is
		// running outside a published image rather than a missing sandbox override.
		return Container{}, fmt.Errorf(
			"sandbox image is required: set %s, or run a published runner image (the build bakes %s)",
			"ALETHIA_SANDBOX_IMAGE", selfimage.EnvBaked,
		)
	}
	// Which uid the stage runs as depends on how the engine maps container uids (stage_user.go).
	// An engine that cannot say is a refusal, never a guess.
	id, err := probeStageUser(runtime)
	if err != nil {
		return Container{}, fmt.Errorf("sandbox runtime %q: %w", runtime, err)
	}
	c.User, c.Userns = id.User, id.Userns
	return c, nil
}

// Run executes the stage in a fresh container. The closure `job` is NOT called (that
// is the Passthrough path); the container backend reconstructs the identical work from
// spec.Stage in the re-exec'd child. The parent reads result.json from spec.WorkDir.
func (c Container) Run(ctx context.Context, spec Spec, _ Job) error {
	if spec.Stage == nil {
		return fmt.Errorf("container sandbox: spec.Stage is required (refusing to run without a serialized stage)")
	}
	if spec.WorkDir == "" {
		return fmt.Errorf("container sandbox: spec.WorkDir is required")
	}

	// Fail-closed managed egress gate: on a managed runner a stage must not run without
	// confirmed network control. Untrusted work needs the default-deny egress allowlist
	// (EgressEnforced); a stage the runner marked Trusted (a bundled template) may also run on
	// a separated network (NetworkSeparated: no route to the host's private services or the
	// metadata service). A no-egress stage (chart_scan) is exempt because it gets
	// --network none. Spec.Trusted defaults to false, so a call site that does not say
	// gets the strict rule.
	networkControlled := c.EgressEnforced || c.EgressPerJob || (spec.Trusted && c.NetworkSeparated)
	if c.Operator == "managed" && !spec.NoEgress && !networkControlled {
		return fmt.Errorf(
			"container sandbox: refusing to run %q job %s on a managed runner without egress enforcement "+
				"(set ALETHIA_SANDBOX_EGRESS_ENFORCED=1 once the default-deny egress net is wired; "+
				"ALETHIA_SANDBOX_NETWORK_SEPARATED=1 admits bundled-template stages only)",
			spec.Kind, spec.JobID)
	}

	stageBytes, err := json.Marshal(spec.Stage)
	if err != nil {
		return fmt.Errorf("container sandbox: marshal stage: %w", err)
	}
	if err := os.WriteFile(filepath.Join(spec.WorkDir, "stage.json"), stageBytes, 0o600); err != nil {
		return fmt.Errorf("container sandbox: write stage.json: %w", err)
	}

	if err := prepareStageDirs(spec.WorkDir); err != nil {
		return fmt.Errorf("container sandbox: %w", err)
	}
	childEnv := buildChildEnv(os.Environ(), spec.WorkDir, spec.Secrets)
	awsEnv, err := selfAWSCredentials(c.Operator, os.Environ(), spec.WorkDir)
	if err != nil {
		return fmt.Errorf("container sandbox: %w", err)
	}
	if len(awsEnv) > 0 {
		// The handed-over file replaces any shared-credentials file the runner's own env named.
		childEnv = append(dropEnvKey(childEnv, "AWS_SHARED_CREDENTIALS_FILE"), awsEnv...)
		sort.Strings(childEnv)
	}
	if azEnv := azureOIDCTokenFileEnv(childEnv); len(azEnv) > 0 {
		childEnv = append(childEnv, azEnv...)
		sort.Strings(childEnv)
	}
	if c.Engines != nil {
		if err := c.Engines.validate(spec.WorkDir); err != nil {
			return fmt.Errorf("container sandbox: %w", err)
		}
		childEnv = append(childEnv, EnvEngineCacheDir+"="+filepath.Clean(c.Engines.Dir))
		sort.Strings(childEnv)
	}
	if c.perJobEgress(spec) {
		stop, socket, consoleEnv, err := serveJobNetwork(spec)
		if err != nil {
			return fmt.Errorf("container sandbox: %w", err)
		}
		defer stop()
		childEnv = append(childEnv, EnvEgressSocket+"="+socket)
		childEnv = append(childEnv, consoleEnv...)
		sort.Strings(childEnv)
	}
	if err := assertNoSecrets(childEnv); err != nil {
		return fmt.Errorf("container sandbox: %w", err)
	}
	if dropped := droppedSecretKeys(spec.Secrets); len(dropped) > 0 && spec.Warn != nil {
		// Names only — a dropped value is still a secret.
		spec.Warn(fmt.Sprintf("dropped per-job secret key(s) outside the stage allowlist: %s", strings.Join(dropped, ", ")))
	}

	runErr := c.runtimeRun(ctx, spec, childEnv, "")

	// A stage that resolved an engine it does not have stops before running any `tofu` and names
	// the version. The runner verifies it into its own cache and starts the stage once more with
	// that version's directory mounted read-only. A second request is a refusal, not a loop.
	if v, ok := c.engineRequest(spec.WorkDir); ok {
		engineDir, err := c.provideEngine(ctx, spec, v)
		if err != nil {
			return fmt.Errorf("container sandbox: %w", err)
		}
		runErr = c.runtimeRun(ctx, spec, childEnv, engineDir)
		if again, ok := c.engineRequest(spec.WorkDir); ok {
			return fmt.Errorf("container sandbox: stage %q asked for OpenTofu %s again with %s mounted; refusing to restart it twice", spec.Kind, again, engineDir)
		}
	}

	// The child writes result.json (with an Error field on stage failure). Surface its
	// error if present; otherwise fall back to the process exit error.
	if res, rerr := readStageError(spec.WorkDir); rerr == nil && res != "" {
		return fmt.Errorf("stage %q failed: %s", spec.Kind, res)
	}
	if runErr != nil {
		return fmt.Errorf("container sandbox: %s run failed: %w", c.Runtime, runErr)
	}
	// Exit 0 alone is not proof the stage ran. Every container run carries a
	// serialized stage (spec.Stage is required above) and the child's dispatch
	// ALWAYS writes result.json — so its absence after a clean exit means the
	// stage never dispatched at all: a mis-set ALETHIA_SANDBOX_IMAGE whose
	// entrypoint exits 0, an older runner image that does not understand
	// ALETHIA_RUNNER_EXEC_STAGE, an entrypoint that prints usage and leaves.
	// Returning nil here posted the job COMPLETED with no tofu run, no state
	// and no resources — fleet-wide from a single wrong image ref (#2033).
	//
	// The proof counts only as a regular file at that name (readStageResultFile): a
	// result.json that is a link or a directory is no proof the stage ran.
	if _, err := readStageResultFile(spec.WorkDir); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("container sandbox: %s exited 0 but stage %q left no readable result.json: %w", c.Runtime, spec.Kind, err)
		}
		return fmt.Errorf(
			"container sandbox: %s exited 0 but stage %q wrote no result.json — the stage never ran (wrong ALETHIA_SANDBOX_IMAGE, or an image that does not dispatch ALETHIA_RUNNER_EXEC_STAGE?)",
			c.Runtime, spec.Kind,
		)
	}
	return nil
}

// runtimeRun runs one `<runtime> run` of the stage and returns the runtime CLI's exit error.
// engineDir, when set, is the one engine-cache directory mounted read-only (buildArgsWithEngine).
func (c Container) runtimeRun(ctx context.Context, spec Spec, childEnv []string, engineDir string) error {
	cmd := exec.CommandContext(ctx, c.Runtime, c.buildArgsWithEngine(spec, childEnv, engineDir)...)
	cmd.Stdout = spec.Stdout
	cmd.Stderr = spec.Stderr
	// The secret-valued keys cross by name on the argv (`--env KEY`); their values ride
	// here, on the runtime CLI's own environment, for the runtime to inherit and forward —
	// off the world-readable process table entirely (#2041). This cmd.Env belongs to THIS
	// job's runtime CLI process alone, so a concurrent job's secrets are never in it.
	cmd.Env = runtimeEnv(os.Environ(), childEnv)
	// New process group so a ctx cancel signals the runtime CLI + its container-monitor
	// child as a group.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Stage-aware graceful cancellation. On a mid-flight cancel we send SIGINT (not an
	// immediate SIGKILL) to the runtime-CLI process group and escalate to SIGKILL only
	// after a grace window. A foreground `docker|podman run` (with --init → tini as PID 1)
	// FORWARDS SIGINT to the container's main process, which is the re-exec'd runner child;
	// that child traps SIGINT (see RunExecStage) and cancels the ctx it passes to tofu, so
	// tofu finishes the in-flight resource, writes state, and releases the state lock before
	// exiting — a clean stop that avoids orphans + a stranded lock.
	//
	// CAVEAT (docker vs podman): podman runs the container as a direct child of the CLI, so
	// the group signal + forwarding stop it reliably. The docker CLI talks to a daemon, so
	// SIGKILLing the *client* does NOT stop the daemon-side container — only the forwarded
	// SIGINT/SIGTERM (delivered while the client is alive) reaches the workload. We therefore
	// signal INT first (forwarded) and only hard-kill the client after the grace window;
	// managed fleets should prefer podman (ALETHIA_SANDBOX_RUNTIME=podman) so a grace-exceeded
	// SIGKILL actually tears the container down rather than leaking it daemon-side.
	grace := cancelGracePeriod()
	// killTimer is set by Cancel (on a mid-flight cancel) and Stop()ed after the process exits, so
	// the deferred SIGKILL can't fire against a reused pgid after a clean early exit. Guarded because
	// Cancel runs on the stdlib's goroutine while the main goroutine stops it post-Run.
	var killTimerMu sync.Mutex
	var killTimer *time.Timer
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			t := interruptThenKill(cmd.Process.Pid, grace, syscall.Kill)
			killTimerMu.Lock()
			killTimer = t
			killTimerMu.Unlock()
		}
		return nil
	}
	// Backstop: if the runtime CLI itself ignores SIGINT/SIGKILL, WaitDelay bounds how long
	// Wait blocks after Cancel before the stdlib force-kills the direct child process.
	cmd.WaitDelay = grace + 5*time.Second

	runErr := cmd.Run()

	// The process has exited; a pending escalation SIGKILL (if Cancel fired) is no longer needed —
	// stop it so it can't land on a reused pgid later.
	killTimerMu.Lock()
	if killTimer != nil {
		killTimer.Stop()
	}
	killTimerMu.Unlock()
	return runErr
}

// validate refuses an engine cache the container cannot mount safely: the root must be an absolute
// path that is not / and not inside the job's read-write workdir, and Ensure must be set.
func (e EngineCache) validate(workDir string) error {
	dir := filepath.Clean(e.Dir)
	if !filepath.IsAbs(dir) || dir == "/" {
		return fmt.Errorf("engine cache %q must be an absolute directory other than /", e.Dir)
	}
	wd := filepath.Clean(workDir)
	if dir == wd || strings.HasPrefix(dir+string(filepath.Separator), wd+string(filepath.Separator)) ||
		strings.HasPrefix(wd+string(filepath.Separator), dir+string(filepath.Separator)) {
		return fmt.Errorf("engine cache %q must not overlap the job's workdir %q", e.Dir, workDir)
	}
	if e.Ensure == nil {
		return fmt.Errorf("engine cache %q has no Ensure", e.Dir)
	}
	return nil
}

// engineRequest returns the engine version the stage asked for in result.json's engine_needed,
// and false when there is no engine cache or no request.
func (c Container) engineRequest(workDir string) (string, bool) {
	if c.Engines == nil {
		return "", false
	}
	b, err := readStageResultFile(workDir)
	if err != nil {
		return "", false
	}
	var r struct {
		EngineNeeded string `json:"engine_needed"`
	}
	if json.Unmarshal(b, &r) != nil {
		return "", false
	}
	v := strings.TrimSpace(r.EngineNeeded)
	return v, v != ""
}

// provideEngine answers a stage's engine request: it checks the version is one exact version,
// has the runner verify it into its cache (Engines.Ensure), checks the answer is exactly
// <cache root>/<version> and a real directory, and clears the request's result.json for the second
// start. It returns the directory to mount read-only. The request is the stage's word, so nothing
// in it reaches a path before the shape check.
func (c Container) provideEngine(ctx context.Context, spec Spec, version string) (string, error) {
	if !engineVersionRe.MatchString(version) {
		return "", fmt.Errorf("stage %q asked for an engine %q that is not one exact OpenTofu version", spec.Kind, version)
	}
	got, err := c.Engines.Ensure(ctx, version)
	if err != nil {
		return "", err
	}
	want := filepath.Join(filepath.Clean(c.Engines.Dir), version)
	if filepath.Clean(got) != want {
		return "", fmt.Errorf("engine cache returned %q for OpenTofu %s, want %q", got, version, want)
	}
	if info, err := os.Lstat(want); err != nil || !info.IsDir() {
		return "", fmt.Errorf("engine cache entry %q is not a directory", want)
	}
	if err := os.Remove(filepath.Join(spec.WorkDir, "result.json")); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("clear the engine request before restarting the stage: %w", err)
	}
	if spec.Warn != nil {
		spec.Warn(fmt.Sprintf("OpenTofu %s is not baked into the sandbox image: verified it into the runner's engine cache and restarting the stage with %s mounted read-only", version, want))
	}
	return want, nil
}

// DefaultCancelGracePeriod is the SIGINT→SIGKILL grace window for a mid-flight cancel of
// the container-sandbox runtime CLI (mirrors tofu.DefaultCancelGracePeriod so the outer
// group signal and the inner tofu WaitDelay use the same budget). Tunable via
// ALETHIA_CANCEL_GRACE_SECONDS.
const DefaultCancelGracePeriod = 120 * time.Second

// cancelGracePeriod resolves the grace window from ALETHIA_CANCEL_GRACE_SECONDS, defaulting
// to DefaultCancelGracePeriod. A value of 0 means SIGKILL immediately after SIGINT.
func cancelGracePeriod() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ALETHIA_CANCEL_GRACE_SECONDS")); v != "" {
		if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
			return time.Duration(secs) * time.Second
		}
	}
	return DefaultCancelGracePeriod
}

// interruptThenKill sends SIGINT to the process GROUP (negative pid) immediately and
// schedules a SIGKILL of the group after grace, giving a foreground container runtime time
// to forward the interrupt to its workload and shut down cleanly. `kill` is injected so the
// escalation sequence is unit-testable without spawning a real process. A SIGKILL to an
// already-exited group is a harmless ESRCH. It returns the escalation timer so the caller can
// Stop() it once the process has exited — otherwise a clean early exit still leaves a pending
// SIGKILL that could, after the pgid is reused, land on an unrelated process group.
func interruptThenKill(pid int, grace time.Duration, kill func(pid int, sig syscall.Signal) error) *time.Timer {
	_ = kill(-pid, syscall.SIGINT)
	return time.AfterFunc(grace, func() {
		_ = kill(-pid, syscall.SIGKILL)
	})
}

// containerName is the deterministic per-job container name (for observability + a
// reaper keyed on the job id).
func containerName(jobID string) string {
	id := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			return r
		default:
			return '-'
		}
	}, jobID)
	return "alethia-stage-" + id
}

// buildArgs assembles the `<runtime> run …` argv with no engine-cache mount
// (buildArgsWithEngine).
func (c Container) buildArgs(spec Spec, childEnv []string) []string {
	return c.buildArgsWithEngine(spec, childEnv, "")
}

// buildArgsWithEngine assembles the `<runtime> run …` argv: hardening flags, the RW workdir
// mount, RO cred-dir mounts (derived from the child env's file-path values, mounted at
// identical absolute paths so embedded paths resolve), the RO engine directory when engineDir is
// set, one --env per allowlisted key, and the image. No positional command: the child detects its
// mode via the env.
func (c Container) buildArgsWithEngine(spec Spec, childEnv []string, engineDir string) []string {
	args := []string{
		"run", "--rm", "--init",
		"--name", containerName(spec.JobID),
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges",
		// The image's root filesystem is read-only (#9232). Every write the stage makes goes to the
		// per-job workdir mounted below: stage.json/result.json, the tofu workdirs, HOME (cloud CLI,
		// kube and helm config, the per-job provider plugin cache) and TMPDIR (buildChildEnv). Without
		// it, a stage that owns image files — under rootless podman keep-id it IS the image's runner
		// uid — could rewrite the image's binaries and its baked provider cache for the rest of its run.
		// No --tmpfs is added: TMPDIR moves every temp file into the workdir, and nothing the stage
		// runs writes a fixed path outside it. podman still mounts its own tmpfs at /tmp, /var/tmp and
		// /run by default (--read-only-tmpfs); docker does not.
		"--read-only",
	}
	// The container uid the engine maps onto the runner's own host uid (stage_user.go), so the
	// capability-less stage owns its workdir and the credential files it was given.
	if c.Userns != "" {
		args = append(args, "--userns", c.Userns)
	}
	if c.User != "" {
		args = append(args, "--user", c.User)
	}
	if c.PidsLimit > 0 {
		args = append(args, "--pids-limit", fmt.Sprintf("%d", c.PidsLimit))
	}
	if c.MemLimit != "" {
		args = append(args, "--memory", c.MemLimit)
	}

	// Network: an explicit no-egress stage gets --network none; otherwise use the
	// configured (egress-filtered) net, or the runtime default.
	switch {
	case spec.NoEgress, c.perJobEgress(spec):
		// A per-job-egress stage reaches the network only through its socket.
		args = append(args, "--network", "none")
	case c.Network != "":
		args = append(args, "--network", c.Network)
	}

	// RW: the per-job workdir at its identical absolute path (stage.json / result.json /
	// tofu workdir / child HOME all live under it).
	args = append(args, "-v", fmt.Sprintf("%s:%s:rw", spec.WorkDir, spec.WorkDir))

	// RO: the parent-activated cred dirs, at identical absolute paths. Mount DIRECTORIES
	// (not files) so the parent's atomic-rename token refresh is visible in the child.
	for _, dir := range credMountDirs(childEnv, spec.WorkDir) {
		args = append(args, "-v", fmt.Sprintf("%s:%s:ro", dir, dir))
	}

	// RO: the operator's OpenTofu CLI configuration file, the FILE alone (not its directory, which
	// may hold other host configuration), at its identical absolute path.
	if f := cliConfigFileMount(childEnv, spec.WorkDir); f != "" {
		args = append(args, "-v", fmt.Sprintf("%s:%s:ro", f, f))
	}

	// RO: one verified engine version's directory from the runner's engine cache, at its identical
	// absolute path, never the cache root (provideEngine). Read-only, so a job cannot replace the
	// binary a later job on this host runs.
	if engineDir != "" {
		args = append(args, "-v", fmt.Sprintf("%s:%s:ro", engineDir, engineDir))
	}

	// A process command line is world-readable (/proc/<pid>/cmdline, `ps auxww`) and, with
	// the docker runtime, is persisted by the daemon and echoed by `docker inspect`. So a
	// secret-VALUED key crosses by NAME only — `--env KEY` tells the runtime to inherit the
	// value from its own environment (set on cmd.Env in Run), keeping the plaintext off the
	// argv entirely. Non-secret keys (PATH, proxy, HOME, the ALETHIA_STAGE_WORKDIR/trigger)
	// keep `--env KEY=VALUE`: nothing sensitive, and the explicit value avoids depending on
	// the runtime CLI's own environment for them (#2041).
	for _, kv := range childEnv {
		if i := strings.IndexByte(kv, '='); i > 0 && isSecretValueEnvKey(kv[:i]) {
			args = append(args, "--env", kv[:i])
			continue
		}
		args = append(args, "--env", kv)
	}

	args = append(args, c.Image)
	return args
}

// secretValueEnvKeys are the allowlisted keys whose VALUE is sensitive: the per-job tofu
// state-backend password, live cloud API tokens, BYO repo credentials, add-on secret
// plaintext, and the Fabric admin talosconfig. Their values must never appear on the
// runtime CLI's argv — buildArgs passes them by name and Run puts the value on cmd.Env for
// the runtime to inherit. (TF_HTTP_USERNAME, the ARM_/AZURE_ client+tenant+subscription IDs
// and the *_FILE path keys are identifiers/paths, not secrets, so they stay on argv.)
var secretValueEnvKeys = map[string]bool{
	"TF_HTTP_PASSWORD":            true,
	"HCLOUD_TOKEN":                true,
	"DIGITALOCEAN_ACCESS_TOKEN":   true,
	"DIGITALOCEAN_TOKEN":          true,
	"CIVO_TOKEN":                  true,
	"ALETHIA_STAGE_GIT_TOKEN":     true,
	"ALETHIA_STAGE_GIT_TOKENS":    true,
	"ALETHIA_STAGE_ADDON_SECRETS": true,
	"ALETHIA_STAGE_TALOS_CONFIG":  true,
}

func isSecretValueEnvKey(key string) bool { return secretValueEnvKeys[key] }

// secretEnvPairs returns the `KEY=VALUE` entries of childEnv whose key is secret-valued —
// the ones buildArgs passes by name. Run appends these to the runtime CLI's own environment
// so `--env KEY` inheritance carries the value without ever placing it on the argv.
func secretEnvPairs(childEnv []string) []string {
	var out []string
	for _, kv := range childEnv {
		if i := strings.IndexByte(kv, '='); i > 0 && isSecretValueEnvKey(kv[:i]) {
			out = append(out, kv)
		}
	}
	return out
}

// stageSecretEnvKeys is the allowlist of Spec.Secrets keys that may cross into the child —
// exactly the per-job secrets the re-exec'd stage reads back (agent.stageSecretsFromEnv).
// Every one is also in secretValueEnvKeys, so its value only ever travels on cmd.Env, never
// the argv (a test pins the subset). Any other Spec.Secrets key is dropped.
var stageSecretEnvKeys = map[string]bool{
	EnvStateToken:   true,
	EnvGitToken:     true,
	EnvGitTokens:    true,
	EnvAddonSecrets: true,
	EnvTalosConfig:  true,
}

// droppedSecretKeys returns, sorted, the Spec.Secrets keys outside stageSecretEnvKeys —
// the ones buildChildEnv refuses to carry. Run names them in a warning (never the values).
func droppedSecretKeys(secrets map[string]string) []string {
	var out []string
	for k := range secrets {
		if !stageSecretEnvKeys[k] {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

// runtimeEnv is the runtime CLI's own environment: the runner's env with every stage-secret
// key removed (the runner's env is never a source of per-job secrets — a stale value there
// would otherwise reach every job), plus THIS job's secret-valued pairs for `--env KEY`
// inheritance. exec keeps the last of duplicate keys, but removing them is explicit.
func runtimeEnv(parentEnv, childEnv []string) []string {
	out := make([]string, 0, len(parentEnv)+len(stageSecretEnvKeys))
	for _, kv := range parentEnv {
		if i := strings.IndexByte(kv, '='); i > 0 && stageSecretEnvKeys[kv[:i]] {
			continue
		}
		out = append(out, kv)
	}
	return append(out, secretEnvPairs(childEnv)...)
}

// credAllowKeys is the exact set of NON-ALETHIA env vars allowed into the untrusted
// child: the cloud-auth vars the activators set (file paths + non-secret ids) plus the
// token-cloud provider tokens (secrets, but required by the tofu provider) and a minimal
// toolchain. Everything else is dropped; ALETHIA_* is denied except the explicit stage
// keys injected in buildChildEnv.
var credAllowKeys = map[string]bool{
	// AWS (file-based OIDC profile; NO static AWS_ACCESS_KEY_ID/SECRET)
	"AWS_CONFIG_FILE": true, "AWS_PROFILE": true, "AWS_SDK_LOAD_CONFIG": true, "AWS_REGION": true,
	// The shared-credentials file a self-operated runner hands its stage (self_credentials.go), and
	// the switch that keeps the SDK off the instance metadata service. Both reach every tool the
	// stage starts, including a kubectl exec plugin started through AllowlistedEnv.
	"AWS_SHARED_CREDENTIALS_FILE": true, "AWS_EC2_METADATA_DISABLED": true,
	// GCP
	"GOOGLE_APPLICATION_CREDENTIALS": true, "GOOGLE_PROJECT": true, "GCLOUD_PROJECT": true, "CLOUDSDK_CORE_PROJECT": true,
	// Azure
	"ARM_USE_OIDC": true, "ARM_CLIENT_ID": true, "ARM_TENANT_ID": true, "ARM_SUBSCRIPTION_ID": true, "ARM_OIDC_TOKEN_FILE_PATH": true,
	"AZURE_CLIENT_ID": true, "AZURE_TENANT_ID": true, "AZURE_SUBSCRIPTION_ID": true, "AZURE_FEDERATED_TOKEN_FILE": true,
	// Alibaba
	"ALIBABA_CLOUD_ROLE_ARN": true, "ALIBABA_CLOUD_OIDC_PROVIDER_ARN": true, "ALIBABA_CLOUD_OIDC_TOKEN_FILE": true, "ALIBABA_CLOUD_ROLE_SESSION_NAME": true,
	// token clouds (secrets, but the tofu provider needs them)
	"HCLOUD_TOKEN": true, "DIGITALOCEAN_ACCESS_TOKEN": true, "DIGITALOCEAN_TOKEN": true, "CIVO_TOKEN": true,
	// egress forward-proxy (Step 3b: managed fleet default-deny netns + domain-allowlist
	// squid). The child routes ALL outbound through the proxy; every tool it runs (tofu
	// providers / helm / aws|gcloud|az|kubectl) honors these. NOT secrets. NO_PROXY is kept
	// minimal by the fleet (localhost only — NEVER the 169.254.169.254 metadata IP, which
	// must not bypass the proxy; see hcloud.ts renderCloudInit). Both cases: net/http honors
	// lowercase, tofu/helm honor uppercase.
	"HTTP_PROXY": true, "HTTPS_PROXY": true, "NO_PROXY": true,
	"http_proxy": true, "https_proxy": true, "no_proxy": true,
	// toolchain / locale (NOT KUBECONFIG/TF_PLUGIN_CACHE_DIR/HOME — the child sets those
	// to writable per-job paths; TF_HTTP_* is injected explicitly below)
	"PATH": true, "LANG": true, "LC_ALL": true, "TZ": true,
	// The operator's engine and provider sources (docs/design/iac-engine-selection.md §6), read
	// from the runner's own environment, never from a job: where the stage's `tofu` may download
	// an engine from, and OpenTofu's CLI configuration file (a provider mirror). Not secrets. The
	// file is RO-mounted at its own path by cliConfigFileMount.
	engineSourceEnvKey: true, cliConfigFileEnvKey: true,
}

const (
	// engineSourceEnvKey is ALETHIA_ENGINE_SOURCE, the one ALETHIA_* runner setting a stage reads.
	engineSourceEnvKey = "ALETHIA_ENGINE_SOURCE"
	// cliConfigFileEnvKey is OpenTofu's CLI configuration file setting.
	cliConfigFileEnvKey = "TF_CLI_CONFIG_FILE"
)

// credFilePathKeys are allowlisted env vars whose VALUE is an absolute file path; the
// container RO-mounts each value's parent directory so the file (and its atomic-rename
// refreshes) resolve inside the child.
var credFilePathKeys = []string{
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"ARM_OIDC_TOKEN_FILE_PATH",
	"AZURE_FEDERATED_TOKEN_FILE",
	"ALIBABA_CLOUD_OIDC_TOKEN_FILE",
}

// buildChildEnv projects the parent env down to the allowlist and injects the explicit
// stage env: the exec-stage trigger, the workdir, a writable HOME under the workdir, and
// THIS job's secrets (Spec.Secrets, filtered to stageSecretEnvKeys). The per-job secrets
// come ONLY from `secrets` — never from parentEnv, which is the runner's process-wide env:
// nothing sets them there, and anything that did would hand one job's secret to every
// other job the process runs (#5151).
// CapacityRetryScheduleEnv names the capacity-retry schedule the deploy stage reads
// (packages/core/provisioner/capacity.go, which takes the name from here). It is the one ALETHIA_*
// setting that crosses into the child: a schedule, not a secret.
const CapacityRetryScheduleEnv = "ALETHIA_CAPACITY_RETRY_SCHEDULE"

func buildChildEnv(parentEnv []string, workDir string, secrets map[string]string) []string {
	get := func(key string) (string, bool) {
		p := key + "="
		for _, kv := range parentEnv {
			if strings.HasPrefix(kv, p) {
				return kv[len(p):], true
			}
		}
		return "", false
	}

	var out []string
	for k := range credAllowKeys {
		if v, ok := get(k); ok {
			out = append(out, k+"="+v)
		}
	}
	// State proxy username (Step 2): not a secret. The password is the per-job state token
	// and crosses with the other per-job secrets below.
	if v, ok := get("TF_HTTP_USERNAME"); ok {
		out = append(out, "TF_HTTP_USERNAME="+v)
	}

	// The operator's capacity-retry schedule (provisioner.CapacityRetryScheduleEnv) is a setting of
	// the deploy that runs in the child, not a secret, so it crosses when the runner has one.
	if v, ok := get(CapacityRetryScheduleEnv); ok && v != "" {
		out = append(out, CapacityRetryScheduleEnv+"="+v)
	}
	out = append(out,
		"ALETHIA_RUNNER_EXEC_STAGE=1",
		"ALETHIA_STAGE_WORKDIR="+workDir,
		"HOME="+stageHome(workDir),
		// The image's root filesystem is read-only (--read-only), so every temp file — Go's
		// os.MkdirTemp/CreateTemp, tofu, helm and the cloud CLIs all honour TMPDIR — goes here.
		"TMPDIR="+stageTmp(workDir),
	)
	// Per-job secrets: the state token, BYO git token(s), add-on secret plaintext (#640) and
	// the hetzner-talos admin talosconfig (#1389). Only the allowlisted keys cross; an empty
	// value is omitted (the child reads an absent key as empty).
	for k, v := range secrets {
		if stageSecretEnvKeys[k] && v != "" {
			out = append(out, k+"="+v)
		}
	}
	sort.Strings(out)
	return out
}

// AllowlistedEnv returns the entries of parentEnv a job may see — the cloud credential settings,
// the egress proxy settings and the toolchain (credAllowKeys) — plus any extraKeys the caller names.
// It is for a tool the runner starts outside a job container that talks to a tenant's systems (a
// kubectl against the tenant's cluster): that tool gets the job's credentials and nothing of the
// runner's own environment. Never pass a runner secret's name as an extra key.
func AllowlistedEnv(parentEnv []string, extraKeys ...string) []string {
	extra := make(map[string]bool, len(extraKeys))
	for _, k := range extraKeys {
		extra[k] = true
	}
	var out []string
	for _, kv := range parentEnv {
		k, _, ok := strings.Cut(kv, "=")
		if ok && (credAllowKeys[k] || extra[k]) {
			out = append(out, kv)
		}
	}
	sort.Strings(out)
	return out
}

// credMountDirs returns the deduped set of absolute directories to RO-bind-mount: the
// parent of every allowlisted file-path env value that is NOT already under the RW
// workdir mount.
func credMountDirs(childEnv []string, workDir string) []string {
	envMap := map[string]string{}
	for _, kv := range childEnv {
		if i := strings.IndexByte(kv, '='); i > 0 {
			envMap[kv[:i]] = kv[i+1:]
		}
	}
	seen := map[string]bool{}
	var dirs []string
	for _, k := range credFilePathKeys {
		v := envMap[k]
		if v == "" {
			continue
		}
		dir := filepath.Dir(v)
		if dir == "" || dir == "/" || dir == "." {
			continue
		}
		if strings.HasPrefix(dir+string(filepath.Separator), workDir+string(filepath.Separator)) || dir == workDir {
			continue // already covered by the RW workdir mount
		}
		if !seen[dir] {
			seen[dir] = true
			dirs = append(dirs, dir)
		}
	}
	sort.Strings(dirs)
	return dirs
}

// cliConfigFileMount returns the TF_CLI_CONFIG_FILE path to RO-mount into the child, or "" when it
// is unset, not absolute, or already under the RW workdir mount.
func cliConfigFileMount(childEnv []string, workDir string) string {
	p := cliConfigFileEnvKey + "="
	for _, kv := range childEnv {
		if !strings.HasPrefix(kv, p) {
			continue
		}
		f := filepath.Clean(kv[len(p):])
		if !filepath.IsAbs(f) || f == "/" {
			return ""
		}
		if strings.HasPrefix(f, workDir+string(filepath.Separator)) {
			return ""
		}
		return f
	}
	return ""
}

// assertNoSecrets is the fail-closed guard: it refuses if any denylisted secret would
// reach the child. It runs on the FINAL child env, so a coding mistake that widens the
// allowlist is caught before the container starts.
func assertNoSecrets(childEnv []string) error {
	for _, kv := range childEnv {
		i := strings.IndexByte(kv, '=')
		if i <= 0 {
			continue
		}
		key := kv[:i]
		if isDeniedEnvKey(key) {
			return fmt.Errorf("denylisted secret %q must not reach the sandbox (fail-closed)", key)
		}
	}
	return nil
}

// isDeniedEnvKey reports whether an env key is a theft-target that must never enter the
// untrusted child. ALETHIA_* is denied wholesale (covers RUNNER_ID/TOKEN, BOOTSTRAP_TOKEN,
// STORAGE_*, RECEIPT_SIGNING_KEY) EXCEPT the explicit stage keys, the operator's
// ALETHIA_ENGINE_SOURCE and the capacity-retry schedule (neither is a secret); static AWS keys are
// denied so only the file-based OIDC profile is used.
func isDeniedEnvKey(key string) bool {
	if key == "ALETHIA_RUNNER_EXEC_STAGE" || key == engineSourceEnvKey || key == CapacityRetryScheduleEnv || strings.HasPrefix(key, "ALETHIA_STAGE_") {
		return false
	}
	if strings.HasPrefix(key, "ALETHIA_") {
		return true
	}
	switch key {
	case "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN":
		return true
	}
	return false
}

// readStageResultFile returns the bytes of workDir/result.json, the file the stage writes
// for the parent. The stage runs in a container that shares workDir, so the parent reads
// the file only when it is a regular file at that name: a symbolic link (or anything else)
// there is refused rather than followed. The name is checked with Lstat before opening and
// the opened file is checked to be that same file afterwards, so a link swapped in between
// the two is refused too.
//
// This is a local copy of the runner's helper of the same name
// (apps/runner/internal/agent/stage.go): packages/core must not import the runner. Keep the
// two in step, or move this one to a shared core package the runner imports.
func readStageResultFile(workDir string) ([]byte, error) {
	return readRegularFile(filepath.Join(workDir, "result.json"), os.Open)
}

// readRegularFile reads path only when it is a regular file, opening it with open (os.Open
// in production). The name is checked with Lstat, and the opened file must be that same
// file; a non-regular file, or one that is not the file that was checked, is refused.
func readRegularFile(path string, open func(string) (*os.File, error)) ([]byte, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, fmt.Errorf("stage result %s is not a regular file (mode %s); refusing to read it", path, before.Mode().Type())
	}
	f, err := open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(before, opened) {
		return nil, fmt.Errorf("stage result %s changed while it was being opened; refusing to read it", path)
	}
	return io.ReadAll(f)
}

// readStageError reads result.json from the workdir and returns its Error field (empty
// if the file is missing/unparsable or the stage succeeded). The file is read through
// readStageResultFile, so a result.json that is not a regular file is an error.
func readStageError(workDir string) (string, error) {
	b, err := readStageResultFile(workDir)
	if err != nil {
		return "", err
	}
	var r struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(b, &r); err != nil {
		return "", err
	}
	return r.Error, nil
}

func envTrue(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

// stageHome is the stage's HOME: a directory under the per-job workdir, the one writable mount.
func stageHome(workDir string) string { return filepath.Join(workDir, "home") }

// stageTmp is the stage's TMPDIR: a directory under the per-job workdir, the one writable mount.
func stageTmp(workDir string) string { return filepath.Join(workDir, "tmp") }

// prepareStageDirs creates the stage's HOME and TMPDIR under the workdir before the container
// starts, owner-only and owned by the runner, so they exist before the first write and no process
// in the stage has to create them on a read-only root filesystem.
func prepareStageDirs(workDir string) error {
	for _, d := range []string{stageHome(workDir), stageTmp(workDir)} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return fmt.Errorf("create the stage directory %s: %w", d, err)
		}
	}
	return nil
}

// dropEnvKey returns env without any entry for key.
func dropEnvKey(env []string, key string) []string {
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, key+"=") {
			out = append(out, kv)
		}
	}
	return out
}
