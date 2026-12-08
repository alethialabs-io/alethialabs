// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/hashicorp/terraform-exec/tfexec"
	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

var (
	lookPath = exec.LookPath
	httpGet  = defaultHTTPGet
)

// DefaultIaCVersion is the OpenTofu version the runner provisions with when a project
// snapshot doesn't pin one. OpenTofu (MPL-2.0) replaces Terraform (BUSL); it is
// state- and CLI-compatible with the Terraform 1.6 line, so terraform-exec drives
// it unchanged.
//
// SSOT: packages/core/compat/matrix.json → static_couplings[tofu].value. This const and the
// apps/runner/Dockerfile.base ARG TOFU_VERSION must both equal that value; the compat couplings
// drift test asserts it (#1214).
const DefaultIaCVersion = "1.13.11"

// IaCVersionEnv overrides DefaultIaCVersion for the runner-lifecycle provisioning path — deploy /
// destroy of the runner infra ITSELF, which carries no project snapshot to pin a version. Project
// deploys pin the version via ProjectConfig.IacVersion; this env is the single knob for the
// runner-own path, so deploy and destroy always resolve the SAME version (a divergence writes state
// with one OpenTofu and tears it down with another).
const IaCVersionEnv = "ALETHIA_IAC_VERSION"

// ResolvedIaCVersion returns the OpenTofu version to provision the runner's own infra with:
// ALETHIA_IAC_VERSION when set, else DefaultIaCVersion. Never returns a hardcoded per-call literal.
func ResolvedIaCVersion() string {
	if v := strings.TrimSpace(os.Getenv(IaCVersionEnv)); v != "" {
		return v
	}
	return DefaultIaCVersion
}

// DefaultCancelGracePeriod is the grace window between the graceful SIGINT and the
// hard SIGKILL when a running tofu command's context is cancelled (a mid-flight job
// cancel). terraform-exec sends SIGINT to the `tofu` child the instant ctx is done
// (its cmd.Cancel = Signal(os.Interrupt)); WaitDelay bounds how long the stdlib then
// waits before force-killing the child. tofu traps the FIRST SIGINT and finishes the
// in-flight resource, writes state, and releases the lock — a clean stop — so this
// window must be long enough to let a single resource's cloud API call complete
// (killing mid-resource is what orphans infra + strands the state lock). Tunable via
// ALETHIA_CANCEL_GRACE_SECONDS. Default is deliberately generous: 0 (WaitDelay unset)
// would wait forever, a too-short window truncates the graceful stop into an orphan.
const DefaultCancelGracePeriod = 120 * time.Second

// cancelGracePeriod resolves the SIGINT→SIGKILL grace window from
// ALETHIA_CANCEL_GRACE_SECONDS, falling back to DefaultCancelGracePeriod. A value of 0
// is honored (immediate SIGKILL after SIGINT — pre-apply stages only, never a real apply).
func cancelGracePeriod() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ALETHIA_CANCEL_GRACE_SECONDS")); v != "" {
		if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
			return time.Duration(secs) * time.Second
		}
	}
	return DefaultCancelGracePeriod
}

type TofuCLI struct {
	tf      *tfexec.Terraform
	version string
	// engine is what ensureBinary resolved: requested vs ran, and why they differ.
	engine Engine
	// execPath and workDir are what the state-writing commands (Apply, Destroy) exec directly —
	// see runStateWriting for why those two do not go through terraform-exec.
	execPath string
	workDir  string
	// stderr is the configured lifecycle error writer.
	stderr io.Writer
	// grace is the SIGINT→SIGKILL window for a cancelled state-writing command.
	grace time.Duration
	// stdout is the configured lifecycle log writer (plan/apply/destroy stream here).
	// Output() temporarily redirects the tofu process off this writer to io.Discard so
	// un-redacted `output -json` values (kubeconfig, talosconfig, DB passwords, tokens)
	// never reach the job log, then restores it. See Output() for the leak details.
	stdout io.Writer
}

func NewTofuCLI(ctx context.Context, tfVersion, workDir string, stdout, stderr io.Writer) (*TofuCLI, error) {
	if tfVersion == "" {
		tfVersion = DefaultIaCVersion
	}
	engine, err := ensureBinary(ctx, tfVersion)
	if err != nil {
		return nil, fmt.Errorf("failed to ensure OpenTofu binary: %w", err)
	}
	execPath := engine.Path

	ensurePluginCache()

	tf, err := tfexec.NewTerraform(workDir, execPath)
	if err != nil {
		return nil, fmt.Errorf("failed to initialize OpenTofu: %w", err)
	}

	resolvedStdout := stdout
	if resolvedStdout == nil {
		resolvedStdout = os.Stdout
	}
	tf.SetStdout(resolvedStdout)
	resolvedStderr := stderr
	if resolvedStderr == nil {
		resolvedStderr = os.Stderr
	}
	tf.SetStderr(resolvedStderr)

	// State the engine for this run in the job log — "requested X, running Y" — so a request
	// the runner did not honour is visible where the run is read, not only in the receipt.
	fmt.Fprintln(resolvedStdout, engine.LogLine())

	// Stage-aware graceful cancellation. terraform-exec always SIGINTs the `tofu`
	// child when ctx is cancelled; setting WaitDelay makes the stdlib escalate to
	// SIGKILL only after the grace window, so a mid-apply cancel lets tofu finish the
	// in-flight resource, persist state, and release the state lock before dying.
	// (SetWaitDelay only errors on Windows, where graceful cancel is unsupported — the
	// runner is Linux/macOS, so the error is intentionally ignored.)
	grace := cancelGracePeriod()
	_ = tf.SetWaitDelay(grace)

	return &TofuCLI{
		tf:       tf,
		version:  tfVersion,
		engine:   engine,
		stdout:   resolvedStdout,
		execPath: execPath,
		workDir:  workDir,
		stderr:   resolvedStderr,
		grace:    grace,
	}, nil
}

// Engine returns the engine this CLI runs: the requested version, the version of the binary
// that actually runs, and the reason when they differ. The provisioner returns it on
// PlanResult.Engine so the runner can record it in the job's metadata.
func (t *TofuCLI) Engine() Engine {
	return t.engine
}

func (t *TofuCLI) Init(ctx context.Context, backendConfig map[string]string, upgrade bool) error {
	fmt.Println("Initializing OpenTofu...")
	opts := []tfexec.InitOption{tfexec.Reconfigure(true)}
	for k, v := range backendConfig {
		opts = append(opts, tfexec.BackendConfig(k+"="+v))
	}
	if upgrade {
		opts = append(opts, tfexec.Upgrade(true))
	}
	return t.initWithRetry(ctx, opts...)
}

// InitNoBackend runs `tofu init -backend=false`: it installs the module's required
// providers and any LOCAL child modules WITHOUT configuring or authenticating to a state
// backend. Used by the bring-your-own-IaC scan so `tofu validate` can resolve provider
// schemas without touching remote state. It still fetches provider plugins, so it needs
// network egress (unlike a purely local render).
func (t *TofuCLI) InitNoBackend(ctx context.Context) error {
	fmt.Println("Initializing OpenTofu (no backend)...")
	return t.initWithRetry(ctx, tfexec.Reconfigure(true), tfexec.Backend(false))
}

// Validate runs `tofu validate` over the initialized module and returns the structured
// result (Valid + Diagnostics). It checks configuration consistency (types, references,
// provider schema) and mutates nothing.
func (t *TofuCLI) Validate(ctx context.Context) (*tfjson.ValidateOutput, error) {
	fmt.Println("Validating OpenTofu configuration...")
	return t.tf.Validate(ctx)
}

// InitWithBackendFile runs tofu init using a backend config file (e.g. backend.hcl).
func (t *TofuCLI) InitWithBackendFile(ctx context.Context, backendFile string, upgrade bool) error {
	fmt.Println("Initializing OpenTofu...")
	opts := []tfexec.InitOption{
		tfexec.Reconfigure(true),
		tfexec.BackendConfig(backendFile),
	}
	if upgrade {
		opts = append(opts, tfexec.Upgrade(true))
	}
	return t.initWithRetry(ctx, opts...)
}

// initRetryDelays is the wait before each RE-try of a `tofu init` that failed on a transient
// provider-registry error — so len+1 attempts in all. A package var so tests can zero it.
var initRetryDelays = []time.Duration{5 * time.Second, 15 * time.Second}

// initWithRetry runs `tofu init` and re-runs it when — and only when — it failed on a
// transient network error while talking to a provider or module registry.
//
// Why: a cold `init` must reach the registry for every provider the lock file pins, and one
// slow answer fails the whole job before anything is planned. The azure nightly of 2026-12-03
// (#8563) died exactly so: `Could not resolve provider hashicorp/kubernetes: could not query
// provider registry … context deadline exceeded`, four of five providers already installed.
// A customer's runner pays the same price on the same blip. `init -reconfigure` is idempotent
// (providers already installed into .terraform are reused), so a retry cannot double-apply
// anything; every other init failure — a bad backend, an auth error, a syntax error — is
// returned at once, unretried.
func (t *TofuCLI) initWithRetry(ctx context.Context, opts ...tfexec.InitOption) error {
	var err error
	for attempt := 0; ; attempt++ {
		err = t.tf.Init(ctx, opts...)
		if err == nil || attempt >= len(initRetryDelays) || !isTransientRegistryError(err) {
			return err
		}
		delay := initRetryDelays[attempt]
		fmt.Fprintf(t.stdout, "OpenTofu init hit a transient registry error (attempt %d of %d); retrying in %s\n",
			attempt+1, len(initRetryDelays)+1, delay)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return err
		case <-timer.C:
		}
	}
}

// registryPhaseMarkers are the OpenTofu diagnostics that place an init failure in the
// provider/module DOWNLOAD phase — as opposed to backend configuration or HCL parsing.
var registryPhaseMarkers = []string{
	"provider registry",
	"Failed to resolve provider packages",
	"Failed to query available provider packages",
	"Failed to install provider",
	"Failed to download module",
}

// transientNetworkMarkers are the error texts of a network failure that a later attempt can
// plausibly not hit: timeouts, resets, and the registry's own 5xx answers. A 4xx, a checksum
// mismatch or an unknown host is deliberately absent — retrying those only delays the error.
var transientNetworkMarkers = []string{
	"context deadline exceeded",
	"Client.Timeout",
	"i/o timeout",
	"TLS handshake timeout",
	"connection reset by peer",
	"connection refused",
	"unexpected EOF",
	"500 Internal Server Error",
	"502 Bad Gateway",
	"503 Service Unavailable",
	"504 Gateway Timeout",
}

// isTransientRegistryError reports whether an init error is a network blip in the registry
// download phase: it must name BOTH the phase and a transient network failure.
func isTransientRegistryError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return containsAny(msg, registryPhaseMarkers) && containsAny(msg, transientNetworkMarkers)
}

// containsAny reports whether s contains at least one of subs.
func containsAny(s string, subs []string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func (t *TofuCLI) Plan(ctx context.Context, varFile, planOutFile string) (bool, error) {
	fmt.Println("Running OpenTofu plan...")
	opts := []tfexec.PlanOption{
		tfexec.Out(planOutFile),
	}
	if varFile != "" {
		opts = append(opts, tfexec.VarFile(varFile))
	}
	return t.tf.Plan(ctx, opts...)
}

// PlanRefreshOnly runs `tofu plan -refresh-only` — it reconciles state with the
// live cloud and reports drift WITHOUT proposing config changes, isolating true
// drift from pending changes. Used by DETECT_DRIFT jobs to compute drift posture.
func (t *TofuCLI) PlanRefreshOnly(ctx context.Context, varFile, planOutFile string) (bool, error) {
	fmt.Println("Running OpenTofu plan (refresh-only)...")
	opts := []tfexec.PlanOption{
		tfexec.Out(planOutFile),
		tfexec.RefreshOnly(true),
	}
	if varFile != "" {
		opts = append(opts, tfexec.VarFile(varFile))
	}
	return t.tf.Plan(ctx, opts...)
}

// PlanDestroy runs `tofu plan -destroy` — it proposes the teardown WITHOUT performing
// it, so the caller can inspect what a destroy would do (via ShowPlanJSON) before, or
// instead of, running one. Destroy is the only lifecycle op with no read-only form:
// Plan proposes an apply and Destroy performs a teardown, leaving "what would a
// teardown change" unanswerable. The day-2 offer gate (test/e2e/t2_day2_offer.go) asks
// exactly that — does a teardown go cleanly to zero — and asking it by running a real
// destroy would defeat the purpose.
func (t *TofuCLI) PlanDestroy(ctx context.Context, varFile, planOutFile string) (bool, error) {
	fmt.Println("Running OpenTofu plan (destroy)...")
	opts := []tfexec.PlanOption{
		tfexec.Out(planOutFile),
		tfexec.Destroy(true),
	}
	if varFile != "" {
		opts = append(opts, tfexec.VarFile(varFile))
	}
	return t.tf.Plan(ctx, opts...)
}

// Apply runs `tofu apply` on a saved plan. A cancelled ctx interrupts it gracefully and waits for
// it to exit (runStateWriting).
func (t *TofuCLI) Apply(ctx context.Context, planFile string) error {
	fmt.Println("Applying OpenTofu plan...")
	// The argv terraform-exec's Apply(DirOrPlan) builds with its defaults (apply.go
	// buildApplyArgs), kept identical so moving off it changes nothing tofu sees.
	return t.runStateWriting(ctx, "apply", "-no-color", "-auto-approve", "-input=false",
		"-lock=true", "-parallelism=10", "-refresh=true", planFile)
}

// Destroy runs `tofu destroy`. A cancelled ctx interrupts it gracefully and waits for it to exit
// (runStateWriting).
func (t *TofuCLI) Destroy(ctx context.Context, varFile string) error {
	fmt.Println("Running OpenTofu destroy...")
	// The argv terraform-exec's Destroy builds with its defaults (destroy.go buildDestroyArgs).
	args := []string{"destroy", "-no-color", "-auto-approve", "-input=false", "-lock-timeout=0s"}
	if varFile != "" {
		args = append(args, "-var-file="+varFile)
	}
	args = append(args, "-lock=true", "-parallelism=10", "-refresh=true")
	return t.runStateWriting(ctx, args...)
}

// stateWritingIODrain bounds how long a state-writing command's output is still drained after the
// tofu process itself has exited. A provider plugin that outlives tofu keeps the inherited pipe
// open, and without a bound that would hold Wait (golang/go#23019). It never kills a running tofu.
const stateWritingIODrain = 10 * time.Second

// startedHook, when set, observes a state-writing command right after it starts. Tests only.
var startedHook func(*exec.Cmd)

// runStateWriting runs a `tofu` subcommand that WRITES STATE (apply, destroy) and owns its
// cancellation: on ctx cancel it sends SIGINT, waits up to the grace window for tofu to finish the
// resource in flight, push its state and release the lock, and only then kills it. Whatever path
// is taken, it returns only after the tofu process has exited (#7290).
//
// Why not terraform-exec: its runTerraformCmd checks ctx.Err() right after cmd.Start() and, if the
// context was cancelled while the process was being started, RETURNS WITHOUT WAITING — while the
// os/exec context watcher has already sent the SIGINT. tofu then runs its graceful shutdown with
// nobody waiting: Apply has already reported context.Canceled, the runner posts CANCELLED, the
// console releases the state lock, and tofu's final state push is refused — the orphan #7290 is
// about. Plan, init and the read-only commands write no state and stay on terraform-exec.
//
// terraform-exec's Pdeathsig is deliberately not copied: Linux delivers it when the forking OS
// THREAD exits, not the process, which can SIGKILL a healthy apply mid-write.
func (t *TofuCLI) runStateWriting(ctx context.Context, args ...string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var errBuf strings.Builder
	cmd := exec.Command(t.execPath, args...) // not CommandContext: cancellation is handled below
	cmd.Dir = t.workDir
	cmd.Env = stateWritingEnv(os.Environ())
	cmd.Stdout = t.stdout
	cmd.Stderr = io.MultiWriter(t.stderr, &errBuf)
	cmd.WaitDelay = stateWritingIODrain
	setOwnProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start tofu %s: %w", args[0], err)
	}
	if startedHook != nil {
		startedHook(cmd)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	select {
	case err := <-exited:
		return stateWritingResult(err, errBuf.String())
	case <-ctx.Done():
	}

	// Cancelled. Interrupt, then wait — through the grace window, then through the kill.
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		killProcessGroup(cmd) // no graceful interrupt on this platform (Windows)
	}
	grace := time.NewTimer(t.grace)
	defer grace.Stop()
	var exitErr error
	select {
	case exitErr = <-exited:
	case <-grace.C:
		killProcessGroup(cmd)
		exitErr = <-exited
	}
	return fmt.Errorf("tofu %s cancelled: %w", args[0], errors.Join(ctx.Err(), stateWritingResult(exitErr, errBuf.String())))
}

// stateWritingResult turns a state-writing command's Wait error into the error Apply/Destroy
// return, carrying tofu's stderr like terraform-exec does. Output still being drained when the
// drain bound expired is not a failure of a tofu that exited cleanly.
func stateWritingResult(err error, stderr string) error {
	if err == nil || errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	return fmt.Errorf("%w\n%s", err, stderr)
}

// stateWritingEnv is the environment terraform-exec's buildEnv gives a command when no SetEnv is
// in use (this package never calls it — see ensurePluginCache): the process environment, logging
// forced off so it cannot pollute the output, automation mode on, and TF_WORKSPACE dropped.
func stateWritingEnv(environ []string) []string {
	drop := map[string]bool{
		"TF_LOG": true, "TF_LOG_CORE": true, "TF_LOG_PATH": true, "TF_LOG_PROVIDER": true,
		"TF_IN_AUTOMATION": true, "TF_WORKSPACE": true,
	}
	env := make([]string, 0, len(environ)+6)
	for _, kv := range environ {
		k, _, _ := strings.Cut(kv, "=")
		if !drop[k] {
			env = append(env, kv)
		}
	}
	return append(env, "TF_LOG=", "TF_LOG_CORE=", "TF_LOG_PATH=", "TF_LOG_PROVIDER=", "TF_IN_AUTOMATION=1")
}

// Output runs `tofu output -json` and returns the parsed output map.
//
// SECURITY (follow-up to B2.2 #457): `tofu output -json` emits every output value —
// including SENSITIVE ones (kubeconfig, talosconfig, RDS/DB passwords, cloud tokens) —
// UN-redacted. terraform-exec's runTerraformCmdJSON tees the child process's stdout into
// BOTH an internal parse buffer AND the configured cmd.Stdout (mergeWriters), so whatever
// lifecycle writer this CLI was built with (in deploy/drift that is the job-log stream)
// would receive the raw secrets. Redirect ONLY this subcommand to io.Discard and restore
// the lifecycle writer afterwards: the values still reach the caller via the returned map
// (decoded from the internal buffer), but they NEVER hit the log / execution_metadata.
// A single TofuCLI is used serially within one job, so swapping the writer here is safe.
func (t *TofuCLI) Output(ctx context.Context) (map[string]interface{}, error) {
	fmt.Println("Getting OpenTofu outputs...")
	defer t.silenceStdout()()

	outputMap, err := t.tf.Output(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get OpenTofu output: %w", err)
	}

	outputs := make(map[string]interface{})
	for k, v := range outputMap {
		var val interface{}
		if err := json.Unmarshal(v.Value, &val); err != nil {
			outputs[k] = string(v.Value)
		} else {
			outputs[k] = val
		}
	}
	return outputs, nil
}

// silenceStdout redirects the lifecycle writer to io.Discard and returns the restore func, for the
// duration of ONE terraform-exec subcommand that parses JSON.
//
// Every such subcommand goes through runTerraformCmdJSON, which tees the child's stdout into both an
// internal parse buffer and the configured cmd.Stdout (mergeWriters, cmd.go:213-215) — so the raw
// payload reaches whatever writer this CLI was built with. In deploy/drift that writer is the job's
// log stream, which lands in the console job log and execution_metadata.
//
// Extracted rather than hand-copied a third time. Output() had this inline, ShowPlanJSON needed it
// (#2025), and StateResources needs the same (#2026) — three copies of a security-critical two-liner
// is how one of them silently stops matching the others. A single TofuCLI is used serially within
// one job, so swapping the writer is safe.
//
// Usage: `defer t.silenceStdout()()` — the first call swaps, the deferred second restores.
func (t *TofuCLI) silenceStdout() func() {
	t.tf.SetStdout(io.Discard)
	return func() { t.tf.SetStdout(t.stdout) }
}

// ShowPlanJSON decodes a saved plan file. The returned plan reaches the caller from the internal
// parse buffer; the raw JSON never touches the lifecycle writer.
//
// Plan JSON carries every resource's planned attribute values in plaintext — DB passwords,
// kubeconfigs, cloud tokens, and the decrypted connector secrets categories.Compose merges in. It
// was being streamed to the job log on EVERY deploy (deploy.go calls this each time, drift.go too),
// which is also why deploy.go writes the very same bytes to disk with utils.WriteSecretFile: they
// were already published to the log before that precaution ran (#2025).
func (t *TofuCLI) ShowPlanJSON(ctx context.Context, planFile string) (*tfjson.Plan, error) {
	fmt.Println("Generating plan JSON...")
	defer t.silenceStdout()()
	return t.tf.ShowPlanFile(ctx, planFile)
}

// ProvidersSchema returns the schema of every provider the workdir uses. The workdir must
// already be initialised — this is a local plugin RPC against the downloaded provider
// binaries, so it costs no network egress and no cloud API call.
//
// The output is SILENCED for the same reason ShowPlanJSON's is, plus one of its own: an
// azurerm schema dump is hundreds of megabytes of JSON. Streamed to the lifecycle writer it
// would land in the console job log and in execution_metadata, which is how a job log stops
// being readable at all. The decoded value reaches the caller from terraform-exec's internal
// parse buffer; the raw JSON never touches the writer.
//
// It is not fast — multi-second on a large provider — so callers should invoke it at most
// once per run and treat a failure as "no schema" rather than as a failure of the run.
func (t *TofuCLI) ProvidersSchema(ctx context.Context) (*tfjson.ProviderSchemas, error) {
	fmt.Println("Reading provider schemas...")
	defer t.silenceStdout()()
	return t.tf.ProvidersSchema(ctx)
}

func OverrideTfvarsFromMap(dir string, tfvars map[string]interface{}) (string, error) {
	tfvarsPath := filepath.Join(dir, "tofu.tfvars.json")

	tfvarsData, err := json.MarshalIndent(tfvars, "", "  ")
	if err != nil {
		return "", fmt.Errorf("failed to encode tfvars: %w", err)
	}

	// tfvars can carry decrypted connector secrets + the runner token (categories.Compose merges
	// them in) — write owner-only so a co-located uid on a shared runner host can't read them.
	if err := utils.WriteSecretFile(tfvarsPath, append(tfvarsData, '\n')); err != nil {
		return "", fmt.Errorf("failed to write tfvars file: %w", err)
	}

	return tfvarsPath, nil
}

// ensurePluginCache makes OpenTofu reuse a shared provider-plugin cache instead of
// re-downloading providers on every `init` (the dominant job-start cost). It honors an
// existing TF_PLUGIN_CACHE_DIR — e.g. the cache pre-populated into the runner image —
// and otherwise defaults to ~/.alethia/plugin-cache so self-host/local runs warm on the
// first job. The directory must exist or OpenTofu silently skips the cache, so we
// MkdirAll it. It is published via the process environment (NOT tfexec.SetEnv): the child
// `tofu` inherits os.Environ() at exec time, and deploy.go suspends/restores AWS creds in
// os.Environ around init — pinning the env via SetEnv would break that.
func ensurePluginCache() {
	dir := os.Getenv("TF_PLUGIN_CACHE_DIR")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return // best-effort: no cache; init still works, just slower
		}
		dir = filepath.Join(home, ".alethia", "plugin-cache")
		_ = os.Setenv("TF_PLUGIN_CACHE_DIR", dir)
	}
	_ = os.MkdirAll(dir, 0o755)
}

// ensureBinary resolves the `tofu` binary for a run and says which version it is. It prefers
// one already on PATH (e.g. baked into the runner image), then a cached download, then
// fetching + SHA256-verifying the release from the OpenTofu GitHub releases.
//
// A PATH binary is used whatever its version — that is unchanged — but its version is now READ
// and compared with the request (IAC-P0a, #9053). A mismatch is not an error until per-version
// selection exists: the returned Engine carries both versions and the reason, which NewTofuCLI
// logs and the provisioner hands to the runner for the job's metadata. The cache and download paths are
// keyed by the requested version, so the engine they return is the requested one by
// construction.
func ensureBinary(ctx context.Context, tfVersion string) (Engine, error) {
	if path, err := lookPath("tofu"); err == nil {
		eng := Engine{Requested: tfVersion, Path: path, Source: EngineSourcePath}
		ran, perr := probeVersion(ctx, path)
		switch {
		case perr != nil:
			eng.Reason = unknownVersionReason(tfVersion, perr)
		default:
			eng.Ran = ran
			if !SameVersion(tfVersion, ran) {
				eng.Reason = mismatchReason(tfVersion, ran)
			}
		}
		return eng, nil
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return Engine{}, fmt.Errorf("failed to get home directory: %w", err)
	}

	installDir := filepath.Join(home, ".alethia", "bin")
	cachedPath := filepath.Join(installDir, fmt.Sprintf("tofu_%s", tfVersion))
	if cachedBinaryUsable(ctx, cachedPath) {
		return Engine{Requested: tfVersion, Ran: normalizeVersion(tfVersion), Path: cachedPath, Source: EngineSourceCache}, nil
	}

	if err := os.MkdirAll(installDir, 0755); err != nil {
		return Engine{}, fmt.Errorf("failed to create install directory: %w", err)
	}

	fmt.Printf("Downloading OpenTofu v%s...\n", tfVersion)
	if err := downloadTofu(ctx, tfVersion, cachedPath); err != nil {
		return Engine{}, err
	}
	fmt.Println("OpenTofu downloaded successfully.")
	return Engine{Requested: tfVersion, Ran: normalizeVersion(tfVersion), Path: cachedPath, Source: EngineSourceDownload}, nil
}

// cachedBinaryProbeTimeout bounds the `<cached tofu> version` liveness probe below. A
// healthy binary answers in milliseconds; the ceiling only exists so a wedged image can
// never hang a job at start-up.
const cachedBinaryProbeTimeout = 30 * time.Second

// cachedBinaryUsable reports whether path holds a complete, runnable `tofu` binary.
//
// The probe deliberately demands more than existence: a bare os.Stat blesses whatever is
// at the cache path forever, so one interrupted extraction would brick OpenTofu on the
// host — every later call would hand terraform-exec a truncated image and the code's own
// recovery path (re-download) would be unreachable. It therefore requires a regular,
// non-empty, executable file AND that the file actually runs, which is the only check a
// truncated-but-non-empty image cannot satisfy.
func cachedBinaryUsable(ctx context.Context, path string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Mode().Perm()&0o111 == 0 {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, cachedBinaryProbeTimeout)
	defer cancel()
	return exec.CommandContext(probeCtx, path, "version").Run() == nil
}

// downloadTofu fetches the OpenTofu release zip for the current OS/arch, verifies
// its SHA256 against the release SHA256SUMS, extracts the `tofu` binary, and
// writes it to dst (0755) ATOMICALLY — dst either does not exist or is a complete
// binary, never a partially-extracted one. (Cosign verification of the SUMS is a future hardening;
// the SUMS are fetched over HTTPS from the OpenTofu releases.)
func downloadTofu(ctx context.Context, ver, dst string) error {
	asset := fmt.Sprintf("tofu_%s_%s_%s.zip", ver, runtime.GOOS, runtime.GOARCH)
	base := fmt.Sprintf("https://github.com/opentofu/opentofu/releases/download/v%s", ver)

	zipBytes, err := httpGet(ctx, base+"/"+asset)
	if err != nil {
		return fmt.Errorf("failed to download %s: %w", asset, err)
	}

	sums, err := httpGet(ctx, fmt.Sprintf("%s/tofu_%s_SHA256SUMS", base, ver))
	if err != nil {
		return fmt.Errorf("failed to download SHA256SUMS: %w", err)
	}
	want, err := sha256For(string(sums), asset)
	if err != nil {
		return err
	}
	if got := fmt.Sprintf("%x", sha256.Sum256(zipBytes)); got != want {
		return fmt.Errorf("checksum mismatch for %s: got %s, want %s", asset, got, want)
	}

	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return fmt.Errorf("failed to open release zip: %w", err)
	}
	for _, f := range zr.File {
		if filepath.Base(f.Name) != "tofu" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		defer rc.Close()
		// Extract through a temp file in dst's OWN directory and rename it into place only
		// after the copy, the chmod and the close have all succeeded. Streaming straight
		// into dst leaves a TRUNCATED executable there whenever the copy dies part-way
		// (disk full, a zip CRC mismatch, a killed process), which ensureBinary's cache
		// probe would then hand to terraform-exec forever. The temp file must share dst's
		// directory: os.Rename is only atomic within one filesystem.
		tmp, err := os.CreateTemp(filepath.Dir(dst), ".tofu-download-*")
		if err != nil {
			return fmt.Errorf("failed to create temp file for %s: %w", dst, err)
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName) // a no-op once the rename below has consumed it
		_, copyErr := io.Copy(tmp, rc)
		chmodErr := tmp.Chmod(0o755) // CreateTemp makes 0600; the binary must be executable
		closeErr := tmp.Close()
		if err := errors.Join(copyErr, chmodErr, closeErr); err != nil {
			return fmt.Errorf("failed to extract `tofu` from %s: %w", asset, err)
		}
		return os.Rename(tmpName, dst)
	}
	return fmt.Errorf("`tofu` binary not found in %s", asset)
}

func defaultHTTPGet(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: status %d", url, resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

// sha256For returns the checksum for asset from a SHA256SUMS body (lines of
// "<hex>  <filename>").
func sha256For(sums, asset string) (string, error) {
	for _, line := range strings.Split(sums, "\n") {
		if fields := strings.Fields(line); len(fields) == 2 && fields[1] == asset {
			return fields[0], nil
		}
	}
	return "", fmt.Errorf("no checksum for %s in SHA256SUMS", asset)
}

// ── Orphan reconciliation primitives (issue #526) ────────────────────────────────────────────
//
// A FAILED apply can leave a real cloud resource OUTSIDE tofu state: the cloud accepts the create,
// then fails it asynchronously (capacity/quota/policy), so tofu's create errors and never records
// it. The environment is then PERMANENTLY WEDGED — every later apply dies with
//
//	a resource with the ID "…" already exists - to be managed via Terraform this resource needs to
//	be imported into the State
//
// The provider names the remedy itself: IMPORT. Import is also the only remedy that is SAFE on a
// live environment — a delete/force-destroy could take out a resource a customer depends on, and
// the existing break-glass `orphan_clean` action (a cross-cloud force-destroy, shipped inert) is
// the wrong shape for this entirely: it targets leftovers of an env that is already GONE.
//
// These are the primitives the STATE_SURGERY repair needs; the wrapper had neither.

// Import brings an existing cloud resource under tofu management: `tofu import <address> <id>`.
//
// Both halves of the pair come straight out of the failed apply — provisioner.ClassifyApplyError
// parses the address and the cloud ID from the provider's own error. After a successful import the
// environment is UNWEDGED: the next plan/apply sees the resource in state and can update, replace
// or destroy it normally.
//
// Callers must hold the tofu state lock (STATE_SURGERY jobs flow through claim_next_job → the
// state lock/backend, so fencing is intact).
func (t *TofuCLI) Import(ctx context.Context, address, id string) error {
	if strings.TrimSpace(address) == "" || strings.TrimSpace(id) == "" {
		return fmt.Errorf("import requires both a resource address and a cloud id (got address=%q id=%q)", address, id)
	}
	fmt.Printf("Importing %s (cloud id %s) into tofu state...\n", address, id)
	return t.tf.Import(ctx, address, id)
}

// StateResources returns every resource ADDRESS currently tracked in tofu state.
//
// This is the "what do we manage?" half of an orphan diff: anything the cloud reports under the
// run's sweep handle (alethia:project-id / alethia_project-id, stamped on every resource by
// classification_tags) that does NOT appear here is unmanaged — i.e. an orphan. It is also how a
// STATE_SURGERY import is verified: the imported address must appear afterwards.
//
// packages/core/drift cannot answer this question — a refresh-only plan is blind to resources that
// are not in state (Unmanaged=0, UnmanagedKnown=false), which is precisely why the wedge went
// undetected.
func (t *TofuCLI) StateResources(ctx context.Context) ([]string, error) {
	// Only the resource ADDRESSES are wanted, but tf.Show goes through the same runTerraformCmdJSON
	// tee as Output and ShowPlanJSON, so the whole state document would reach the lifecycle writer
	// as a side effect. State JSON is the least redacted artifact in the system — every resource
	// attribute plus every output value in plaintext (kubeconfig, talosconfig, RDS passwords, cloud
	// tokens) — and state_import.go builds this CLI with the STATE_SURGERY job's stdout (#2026).
	defer t.silenceStdout()()

	state, err := t.tf.Show(ctx)
	if err != nil {
		return nil, fmt.Errorf("reading tofu state: %w", err)
	}
	if state == nil || state.Values == nil || state.Values.RootModule == nil {
		return nil, nil // no state yet — nothing is managed.
	}

	var addrs []string
	var walk func(m *tfjson.StateModule)
	walk = func(m *tfjson.StateModule) {
		if m == nil {
			return
		}
		for _, r := range m.Resources {
			addrs = append(addrs, r.Address)
		}
		for _, child := range m.ChildModules {
			walk(child)
		}
	}
	walk(state.Values.RootModule)
	return addrs, nil
}
