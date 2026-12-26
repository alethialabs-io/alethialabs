// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	goversion "github.com/hashicorp/go-version"
	"github.com/hashicorp/terraform-exec/tfexec"
	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

var lookPath = exec.LookPath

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
	// applyStream, when set, makes Apply and Destroy run with -json and write to it instead of
	// stdout (SetApplyStream).
	applyStream ApplyStream
	// stdout is the configured lifecycle log writer (plan/apply/destroy stream here).
	// Output() temporarily redirects the tofu process off this writer to io.Discard so
	// un-redacted `output -json` values (kubeconfig, talosconfig, DB passwords, tokens)
	// never reach the job log, then restores it. See Output() for the leak details.
	stdout io.Writer
}

// NewTofuCLI builds a CLI on exactly OpenTofu tfVersion (DefaultIaCVersion when empty). It does not
// resolve anything: an environment's job resolves its engine first (Resolve) and builds the CLI with
// NewTofuCLIResolved. This form is for the runner's own infra path and for tests.
func NewTofuCLI(ctx context.Context, tfVersion, workDir string, stdout, stderr io.Writer) (*TofuCLI, error) {
	if tfVersion == "" {
		tfVersion = DefaultIaCVersion
	}
	v := normalizeVersion(tfVersion)
	return NewTofuCLIResolved(ctx, Resolution{Requested: v, Resolved: v}, workDir, stdout, stderr)
}

// NewTofuCLIResolved builds a CLI on the resolver's answer: the binary for exactly res.Resolved, with
// the resolution (requested, step, reason, warnings) recorded on its Engine and written to the job
// log.
func NewTofuCLIResolved(ctx context.Context, res Resolution, workDir string, stdout, stderr io.Writer) (*TofuCLI, error) {
	engine, err := ensureBinary(ctx, res.Resolved)
	if err != nil {
		return nil, fmt.Errorf("failed to ensure OpenTofu binary: %w", err)
	}
	if res.Resolved != "" {
		engine.Resolved = normalizeVersion(res.Resolved)
	} else {
		engine.Resolved = engine.Requested // ensureBinary's: the default
	}
	if res.Requested != "" {
		engine.Requested = res.Requested
	}
	engine.Step = res.Step
	engine.Reason = res.Reason
	engine.Raised = res.Raised
	engine.Warnings = res.Warnings
	tfVersion := engine.Resolved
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

	// State the engine for this run in the job log — what was asked for, what runs and why — and
	// each of the resolver's warnings and notices, where the run is read, not only in the receipt.
	fmt.Fprintln(resolvedStdout, engine.LogLine())
	for _, line := range engine.WarningLines() {
		fmt.Fprintln(resolvedStdout, line)
	}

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

// ApplyStream receives the output of `tofu apply -json` and `tofu destroy -json`: it logs each
// event's sentence and records the per-resource progress (jobctl.TofuStream). Under -json, tofu
// prints its error diagnostics on stdout, so the stream hands them back for the command's error,
// where the failure classifiers (ClassifyApplyError, ClassifyCapacityError) read them.
type ApplyStream interface {
	io.Writer
	Flush()
	Diagnostics() string
}

// SetApplyStream makes the next Apply and Destroy run with -json, writing to s. Nil restores the
// plain output. A TofuCLI is used serially within one job, so this is not guarded.
func (t *TofuCLI) SetApplyStream(s ApplyStream) {
	t.applyStream = s
}

// withJSON inserts -json after the subcommand when an apply stream is set.
func (t *TofuCLI) withJSON(args []string) []string {
	if t.applyStream == nil {
		return args
	}
	return append([]string{args[0], "-json"}, args[1:]...)
}

// Apply runs `tofu apply` on a saved plan. A cancelled ctx interrupts it gracefully and waits for
// it to exit (runStateWriting).
func (t *TofuCLI) Apply(ctx context.Context, planFile string) error {
	fmt.Println("Applying OpenTofu plan...")
	// The argv terraform-exec's Apply(DirOrPlan) builds with its defaults (apply.go
	// buildApplyArgs), kept identical so moving off it changes nothing tofu sees — plus
	// forgetTolerantArgs, which only a destroy-mode plan reacts to.
	args := []string{"apply", "-no-color", "-auto-approve", "-input=false",
		"-lock=true", "-parallelism=10", "-refresh=true"}
	args = append(args, t.forgetTolerantArgs()...)
	args = append(args, planFile)
	return t.runStateWriting(ctx, t.withJSON(args)...)
}

// forgetTolerantMinVersion is the first OpenTofu release with both `lifecycle { destroy = false }`
// and the `-suppress-forget-errors` flag on `destroy` and `apply` (OpenTofu 1.12.0 CHANGELOG).
const forgetTolerantMinVersion = "1.12.0"

// supportsSuppressForgetErrors reports whether OpenTofu version v accepts `-suppress-forget-errors`.
// An unparseable version answers false: passing an unknown flag fails the whole command, so the
// safe direction for an engine we cannot read is to leave the flag off.
func supportsSuppressForgetErrors(v string) bool {
	got, err := goversion.NewVersion(normalizeVersion(v))
	if err != nil {
		return false
	}
	return got.GreaterThanOrEqual(goversion.Must(goversion.NewVersion(forgetTolerantMinVersion)))
}

// forgetTolerantArgs returns the flags that let a teardown succeed when the configuration hands an
// object OUT of state instead of deleting it (`lifecycle { destroy = false }`).
//
// Without the flag, `tofu destroy` — and `tofu apply` of a saved `plan -destroy` — forgets such an
// object correctly and then EXITS 1 ("Destroy was successful but left behind forgotten
// instances"). The Hetzner template declares exactly that on its shared Talos image cache entry
// (infra/templates/project/hetzner/image.tf): the snapshot one environment built is the image
// every other environment in the project boots from, so destroying the builder must forget it,
// not delete it. Reading that designed outcome as a failed destroy would leave the job red with
// every resource gone. The objects are still listed as forgotten in the job log, which is what the
// error existed to say.
//
// Only on an engine that has the flag (OpenTofu >= 1.12.0). On a non-destroy apply it is inert.
func (t *TofuCLI) forgetTolerantArgs() []string {
	if supportsSuppressForgetErrors(t.version) {
		return []string{"-suppress-forget-errors"}
	}
	return nil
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
	args = append(args, t.forgetTolerantArgs()...)
	return t.runStateWriting(ctx, t.withJSON(args)...)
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
	// errText is what the command's error carries: its stderr, plus — under -json — the error
	// diagnostics tofu printed on stdout instead.
	errText := func() string { return errBuf.String() }
	if s := t.applyStream; s != nil {
		cmd.Stdout = s
		errText = func() string { s.Flush(); return errBuf.String() + s.Diagnostics() }
	}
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
		return stateWritingResult(err, errText())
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
	return fmt.Errorf("tofu %s cancelled: %w", args[0], errors.Join(ctx.Err(), stateWritingResult(exitErr, errText())))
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

// ShowStateJSON decodes the workspace's current state (`tofu show -json` with no plan file). It is
// SILENCED for the reason StateResources is: state JSON carries every attribute and output value
// in plaintext, so it must never reach the lifecycle writer.
func (t *TofuCLI) ShowStateJSON(ctx context.Context) (*tfjson.State, error) {
	defer t.silenceStdout()()
	return t.tf.Show(ctx)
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

// Engine binary locations (docs/design/iac-engine-selection.md §5.1). Each holds <version>/tofu.
const (
	// EngineDirEnv overrides where the runner image bakes its engines.
	EngineDirEnv = "ALETHIA_ENGINE_DIR"
	// DefaultEngineDir is where the runner image bakes its engines.
	DefaultEngineDir = "/opt/alethia/engines/tofu"
	// EngineCacheDirEnv overrides the runner host's engine cache.
	EngineCacheDirEnv = "ALETHIA_ENGINE_CACHE_DIR"
)

// loadCatalog returns the opentofu engine catalog ensureBinary checks the denylist against. A
// seam so tests can deny a release.
var loadCatalog = func() (compat.EngineCatalog, error) {
	m, err := compat.Load()
	if err != nil {
		return compat.EngineCatalog{}, err
	}
	return m.OpenTofu()
}

// ensureBinary returns a `tofu` binary for EXACTLY version, never "whatever is on PATH". In order:
//
//  1. a denied release is refused (defence in depth: the resolver refused it first);
//  2. baked: $ALETHIA_ENGINE_DIR/<version>/tofu (default /opt/alethia/engines/tofu);
//  3. PATH, but only a `tofu` whose probed version is exactly version;
//  4. the engine cache: $ALETHIA_ENGINE_CACHE_DIR/<version>/tofu (default ~/.alethia/engines/tofu),
//     when it runs and reports exactly version, and the engine source is not baked-only;
//  5. a verified download into the engine cache (download.go: the SUMS file's cosign signature
//     first, then the archive's line in it), when the engine source allows downloading. In a
//     sandboxed stage (StageEngineCacheDirEnv set) there is no download: the stage returns an
//     EngineNeededError and the runner provides the version (engine_cache.go);
//  6. otherwise it refuses, naming what it looked for.
//
// A denied release is refused before anything is downloaded. The old SHA256-only cache
// (~/.alethia/bin/tofu_<v>) is not read.
func ensureBinary(ctx context.Context, version string) (Engine, error) {
	v := normalizeVersion(version)
	if v == "" {
		v = DefaultIaCVersion
	}
	cat, catErr := loadCatalog()
	if catErr == nil {
		if rule, denied := cat.Denied(v); denied {
			return Engine{}, deniedError(v, rule, cat.Default)
		}
	}

	bakedDir := bakedEngineDir()
	if p := filepath.Join(bakedDir, v, "tofu"); isExecutableFile(p) {
		eng := Engine{Requested: v, Path: p, Source: EngineSourceBaked}
		// The probe is evidence, not a gate: a baked binary that reports another version is
		// logged as a warning (LogLine), because the image says what it carries.
		if ran, err := probeVersion(ctx, p); err == nil {
			eng.Ran = ran
		}
		return eng, nil
	}

	if p, err := lookPath("tofu"); err == nil {
		if ran, perr := probeVersion(ctx, p); perr == nil && SameVersion(v, ran) {
			return Engine{Requested: v, Ran: ran, Path: p, Source: EngineSourcePath}, nil
		}
	}

	// baked-only means the image's engines and nothing else, so the cache is not read either; a
	// source that does not parse reads nothing beyond the image and PATH (fail closed).
	src, srcErr := engineSource()
	if cacheDir := engineCacheDir(); cacheDir != "" && srcErr == nil && src.ReadsCache() {
		p := filepath.Join(cacheDir, v, "tofu")
		if cachedBinaryUsable(ctx, p) {
			if ran, err := probeVersion(ctx, p); err == nil && SameVersion(v, ran) {
				return Engine{Requested: v, Ran: ran, Path: p, Source: EngineSourceCache}, nil
			}
		}
	}

	// A sandboxed stage never downloads (engine_cache.go, §5.5): the runner owns the cache, so the
	// stage asks it for the version, or refuses as step 6 does when the source allows no download.
	if stageEngineCacheDir() != "" {
		if _, source, allowed := downloadBase(cat); catErr != nil || !allowed || srcErr != nil || !src.ReadsCache() {
			return Engine{}, notAvailableError(v, bakedDir, source)
		}
		return Engine{}, &EngineNeededError{Version: v}
	}

	// A catalog that cannot be read cannot say what identity a release is signed with, nor
	// whether it is denied, so nothing is downloaded without one.
	return downloadEngine(ctx, v, cat, catErr, bakedDir)
}

// engineCacheDir is the engine cache: in a sandboxed stage the host cache root the runner named
// (StageEngineCacheDirEnv), otherwise the runner host's own, or "" when neither the setting nor a
// home directory is available.
func engineCacheDir() string {
	if d := stageEngineCacheDir(); d != "" {
		return d
	}
	if d := strings.TrimSpace(os.Getenv(EngineCacheDirEnv)); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".alethia", "engines", "tofu")
}

// isExecutableFile reports whether path is a regular, non-empty, executable file.
func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0 && info.Mode().Perm()&0o111 != 0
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
