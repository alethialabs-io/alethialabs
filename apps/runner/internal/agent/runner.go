// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/runner/internal/obs"
	"github.com/alethialabs-io/alethialabs/apps/runner/internal/version"
	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/jobctl"
	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

type Config struct {
	Operator    string   // "managed" or "self"
	Providers   []string // cloud providers this runner can run (per-cloud routing); empty = any
	AlethiaURL  string
	RunnerID    string
	RunnerToken string
}

type Runner struct {
	config Config
	api    JobAPI
	// sandbox is the isolation boundary a job's work runs through, chosen by selectSandbox
	// (sandbox_select.go): a per-job container on every hosted runner, in-process only on a
	// self-operated runner that opts in. Never nil.
	sandbox sandbox.Sandbox
	// cancels tracks in-flight jobs so a cancel event pushed over the wake stream can
	// tear down the right job mid-flight (and mark it CANCELLED, not FAILED).
	cancels *cancelRegistry
}

func New(cfg Config) *Runner {
	client := NewRunnerAPIClient(cfg.AlethiaURL, cfg.RunnerID, cfg.RunnerToken)
	client.providers = cfg.Providers
	return &Runner{config: cfg, api: client, sandbox: selectSandbox(cfg), cancels: newCancelRegistry()}
}

func NewWithAPI(cfg Config, api JobAPI) *Runner {
	return &Runner{config: cfg, api: api, sandbox: selectSandbox(cfg), cancels: newCancelRegistry()}
}

// stateBackend mints a per-job tofu-state token and returns the console http
// state-backend config for project provisioning. The token authorizes state I/O
// for this job only and reaches tofu via TF_HTTP_PASSWORD (never a workdir file),
// so no storage master credential touches the untrusted project path.
func (w *Runner) stateBackend(jobID string) (*cloud.HTTPBackendConfig, error) {
	token, err := w.api.FetchStateToken(jobID)
	if err != nil {
		return nil, fmt.Errorf("failed to fetch tofu state token: %w", err)
	}
	return &cloud.HTTPBackendConfig{
		ConsoleURL: w.config.AlethiaURL,
		JobID:      jobID,
		Token:      token,
	}, nil
}

// Timing constants of the runner's background loops. They are package vars rather than
// consts purely so a test can shorten them; production never reassigns them, and the
// values are the ones the loops have always used.
var (
	// heartbeatInterval is the period of the liveness heartbeat.
	heartbeatInterval = 30 * time.Second
	// shutdownGracePeriod is how long a draining runner may keep finishing its current
	// job after SIGINT/SIGTERM before the root context is force-cancelled.
	shutdownGracePeriod = 10 * time.Minute
	// safetyInterval is the period of claimLoop's fallback poll — the only thing that
	// still drives a claim drain while the wake stream is down.
	safetyInterval = 30 * time.Second
	// wakeBackoffBase / wakeMaxBackoff bound the wake-stream reconnect backoff.
	wakeBackoffBase = time.Second
	wakeMaxBackoff  = 30 * time.Second
)

func (w *Runner) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var draining atomic.Bool

	// Bind runner_id onto the process-wide operational logger for every job-less line.
	InitAgentLogger(w.config.RunnerID)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		Log().Info("received shutdown signal, finishing current job")
		draining.Store(true)
		time.AfterFunc(shutdownGracePeriod, func() {
			Log().Warn("grace period expired, forcing shutdown")
			cancel()
		})
	}()

	go w.heartbeatLoop(ctx)

	Log().Info("runner started",
		"operator", w.config.Operator,
		"version", version.Version,
		"alethia_url", w.config.AlethiaURL)

	return w.claimLoop(ctx, &draining)
}

func (w *Runner) heartbeatLoop(ctx context.Context) {
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()

	if cancelled, err := w.api.Heartbeat(); err != nil {
		Log().Error("initial heartbeat failed", "err", err.Error())
		captureError(err, map[string]string{"op": "heartbeat", "runner_id": w.config.RunnerID})
	} else {
		w.applyHeartbeatCancels(cancelled)
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if cancelled, err := w.api.Heartbeat(); err != nil {
				Log().Error("heartbeat failed", "err", err.Error())
				captureError(err, map[string]string{"op": "heartbeat", "runner_id": w.config.RunnerID})
			} else {
				w.applyHeartbeatCancels(cancelled)
			}
		}
	}
}

// applyHeartbeatCancels is the fallback cancel path: for each job the console reports as ended
// under this runner, tear it down IF it's still running here. This catches a cancel that was missed
// on the wake stream (its pg_notify dropped because the SSE was reconnecting), and a job stale-job
// recovery failed while this runner was alive but stalled (#9468), which has no wake event at all.
// Both are torn down as a cancel is, so a mid-apply teardown posts orphan_risk. cancelIfRunning is a
// no-op for jobs this runner isn't running, so re-reporting the same id each tick is harmless.
func (w *Runner) applyHeartbeatCancels(jobIDs []string) {
	for _, jobID := range jobIDs {
		if w.cancels.cancelIfRunning(jobID) {
			Log().Warn("cancelling job via heartbeat fallback (wake-stream cancel was missed)",
				"job_id", jobID)
		}
	}
}

// claimLoop reacts to push wakes (and a slow safety poll) by draining claimable
// jobs. The wake stream gives sub-second pickup; the safety poll is the fallback if
// the stream drops. Each tick drains the queue until nothing is left for this runner.
func (w *Runner) claimLoop(ctx context.Context, draining *atomic.Bool) error {
	wakeCh := make(chan struct{}, 1)
	trigger := func() {
		select {
		case wakeCh <- struct{}{}:
		default: // a wake is already pending; coalesce
		}
	}

	go w.wakeLoop(ctx, func(ev WakeEvent) { w.dispatchWakeEvent(ev, trigger) })

	safety := time.NewTicker(safetyInterval)
	defer safety.Stop()

	trigger() // drain any backlog on startup

	for {
		if draining.Load() {
			Log().Info("draining: no more jobs will be claimed, exiting")
			return nil
		}

		select {
		case <-ctx.Done():
			return nil
		case <-safety.C:
		case <-wakeCh:
		}

		// Drain: claim and run jobs until the queue has nothing for us.
		for !draining.Load() {
			if ctx.Err() != nil {
				return nil
			}
			claim, err := w.api.ClaimJob()
			if err != nil {
				Log().Error("failed to claim job", "err", err.Error())
				captureError(err, map[string]string{"op": "claim", "runner_id": w.config.RunnerID})
				break
			}
			if claim.Job == nil {
				break
			}

			traceID := traceIDFromTraceparent(claim.Job.Traceparent)
			LogWith(w.config.RunnerID, traceID, claim.Job.ID).Info("claimed job",
				"job_type", claim.Job.JobType)
			// PLAN/DEPLOY/DESTROY provision real infra, so they keep a long timeout.
			jobTimeout := 2 * time.Hour
			jobCtx, jobCancel := context.WithTimeout(ctx, jobTimeout)
			// Register the cancel function so a cancel event over the wake stream can
			// tear THIS job down mid-flight; reap the registry entry once it's done.
			w.cancels.register(claim.Job.ID, jobCancel)
			if err := w.executeJob(jobCtx, claim); err != nil {
				LogWith(w.config.RunnerID, traceID, claim.Job.ID).Error("job failed",
					"err", err.Error())
			}
			jobCancel()
			w.cancels.reap(claim.Job.ID)
		}
	}
}

// dispatchWakeEvent routes a push-dispatch event: a wake triggers a claim drain; a cancel
// tears down the targeted in-flight job (a no-op if it isn't running on this runner — e.g. a
// QUEUED job the console cancelled DB-only, or one already finished).
func (w *Runner) dispatchWakeEvent(ev WakeEvent, trigger func()) {
	switch ev.Type {
	case "cancel":
		if ev.JobID != "" {
			if w.cancels.cancel(ev.JobID) {
				Log().Info("cancel signal received; tearing down job", "job_id", ev.JobID)
			}
		}
	default: // "wake"
		trigger()
	}
}

// wakeLoop maintains the push-dispatch SSE connection, reconnecting with backoff.
// Each event is dispatched via onEvent (wake → claim attempt; cancel → job teardown).
func (w *Runner) wakeLoop(ctx context.Context, onEvent func(WakeEvent)) {
	backoff := wakeBackoffBase
	maxBackoff := wakeMaxBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		err := w.api.StreamWake(ctx, onEvent)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			Log().Warn("wake stream disconnected; reconnecting",
				"err", err.Error(), "backoff", backoff.String())
		}
		sleepCtx(ctx, backoff)
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (w *Runner) executeJob(ctx context.Context, claim *ClaimResponse) (retErr error) {
	job := claim.Job
	traceparent := job.Traceparent
	traceID := traceIDFromTraceparent(traceparent)
	// Operational logger for this job's lifetime — structured JSON to stderr carrying
	// the correlation ids so a runner line joins the console trace.
	jlog := LogWith(w.config.RunnerID, traceID, job.ID)

	// Anchor this job's work to the traceparent minted at enqueue, then open the runner's
	// per-job span. The console started the root at enqueue and stamped the traceparent on
	// the job; by re-anchoring to the SAME traceparent here, this span (and the provisioner
	// stage spans nested under it via ctx) share ONE trace-id with the console spans — the
	// console↔runner JOIN. No-op when no OTLP endpoint is configured. job_id lives as a span
	// ATTRIBUTE (fine — spans are high-cardinality), never as a metric label.
	provider := ""
	if claim.CloudIdentity != nil {
		provider = claim.CloudIdentity.Provider
	}
	ctx = obs.ContextFromTraceparent(ctx, traceparent)
	ctx, span := obs.Tracer().Start(ctx, "job.execute",
		trace.WithAttributes(
			attribute.String("alethia.job_id", job.ID),
			attribute.String("alethia.job_type", job.JobType),
			attribute.String("provider", provider),
		))
	defer func() {
		if retErr != nil {
			span.RecordError(retErr)
			span.SetStatus(codes.Error, retErr.Error())
		}
		span.End()
	}()

	// Customer-facing job streams (STDOUT/STDERR) — trace-stamped so each log line
	// correlates. SYSTEM ships the runner's OPERATIONAL failures to the console (they
	// would otherwise die on the runner's stderr).
	stdoutLogger := NewJobLoggerWithTrace(w.api, job.ID, "STDOUT", traceparent)
	stderrLogger := NewJobLoggerWithTrace(w.api, job.ID, "STDERR", traceparent)
	sysLogger := NewSystemLogger(w.api, job.ID, traceparent)
	defer stdoutLogger.Close()
	defer stderrLogger.Close()
	defer sysLogger.Close()

	// The job's structured progress (Jobs S6, S8): phase markers on SYSTEM, and the apply record
	// merged into execution_metadata. The work reports both as control lines on its stdout.
	phases := newPhaseLog(sysLogger)
	phases.mark(jobctl.PhasePrepare, time.Now())
	applyPush := newApplyPusher(func(doc json.RawMessage) error {
		return w.postMetadataWithRetry(job.ID, map[string]any{"apply_result": doc})
	})
	defer applyPush.close()
	stdoutLogger.WatchControl(func(c jobctl.Control) {
		switch c.Kind {
		case jobctl.KindPhase:
			phases.mark(c.Phase, c.At)
		case jobctl.KindApplyResult:
			applyPush.offer(c.ApplyResult)
		}
	})
	// Registered after the loggers' Close, so it runs before them: the end marker is written once,
	// whatever path the job leaves by.
	defer func() { phases.end(jobOutcome(retErr, w.cancels.wasCancelled(job.ID))) }()

	// Emit immediately so the user sees activity within ~100ms of claim — before
	// credential setup and tofu init — instead of waiting on the first real step.
	fmt.Fprintln(stdoutLogger, "▸ Job claimed — preparing workspace…")

	if err := w.api.UpdateJobStatus(job.ID, "PROCESSING", "", nil); err != nil {
		// A REFUSED claim is not a transient failure: the console already gave this job to someone
		// else (stale-job recovery requeued it), so running it here would be a second, unowned run
		// (#5162). Stop before any credential or stage work. Any other error keeps the old
		// behaviour — the job still runs and the failure is reported below.
		if errors.Is(err, ErrJobNotOwned) {
			jlog.Error("refusing to run a job this runner no longer owns", "err", err.Error())
			captureError(err, map[string]string{
				"op": "update_status", "runner_id": w.config.RunnerID, "job_id": job.ID, "trace_id": traceID,
			})
			return err
		}
		jlog.Error("failed to update job status to PROCESSING", "err", err.Error())
		fmt.Fprintf(sysLogger, "Failed to update job status to PROCESSING: %v\n", err)
		captureError(err, map[string]string{
			"op": "update_status", "runner_id": w.config.RunnerID, "job_id": job.ID, "trace_id": traceID,
		})
	}

	if claim.CloudIdentity != nil {
		// #3348: the record/process disagreement is reported HERE, at claim time, rather than
		// inferred from an IMDS 404 after a doomed credential refresh. A refusal is only raised
		// when the claim's own payload PROVES the job cannot work (a keyless connection handed to
		// a runner that cannot federate); otherwise this is a warning in front of the reader and
		// the real credential call still returns the verdict. See operator_credentials.go.
		if finding, ok := cloudIdentityPreflight(claim.CloudIdentity, w.config.Operator); ok {
			fmt.Fprintln(stderrLogger, finding.Message)
			if finding.Refuse {
				jlog.Error("refusing job at claim time: operator cannot use this cloud identity",
					"operator", w.config.Operator, "provider", claim.CloudIdentity.Provider)
				_ = w.postTerminal(jlog, job.ID, "FAILED", finding.Message, nil) // logged inside; this path already returns its error
				return fmt.Errorf("operator %q cannot use the %s cloud identity this job was claimed with",
					w.config.Operator, claim.CloudIdentity.Provider)
			}
		}

		switch types.CloudProvider(claim.CloudIdentity.Provider) {
		case types.CloudProviderAws:
			// Managed runners have NO ambient AWS identity (the Hetzner fleet injects no keys), so they
			// federate in KEYLESSLY via DIRECT OIDC: AssumeRoleWithWebIdentity straight into the customer
			// role (which trusts the Alethia issuer), auto-refreshing — no platform AWS account, no
			// ExternalId. Self-hosted runners run in the customer's cloud with their own creds, so they keep
			// the direct AssumeRole path.
			if w.config.Operator == "managed" {
				fmt.Fprintf(stdoutLogger, "Activating keyless AWS federation into %s (account %s)...\n", claim.CloudIdentity.RoleArn, claim.CloudIdentity.AccountID)
				cleanup, err := ActivateAwsFederated(ctx, w.api, claim.CloudIdentity.RoleArn, job.ID)
				if err != nil {
					errMsg := fmt.Sprintf("Failed to activate AWS federation: %v", err)
					fmt.Fprintln(stderrLogger, errMsg)
					_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
					return err
				}
				defer cleanup()
			} else {
				fmt.Fprintf(stdoutLogger, "Assuming role %s into account %s...\n", claim.CloudIdentity.RoleArn, claim.CloudIdentity.AccountID)
				sessionName := fmt.Sprintf("runner-%s", shortID(job.ID, 8))
				if err := AssumeRole(ctx, claim.CloudIdentity.RoleArn, claim.CloudIdentity.ExternalID, sessionName); err != nil {
					// #3348: say WHICH credential path this is and why it had nothing to read. The
					// SDK's own message names EC2 IMDS, which is its last source, not the cause.
					errMsg := ambientCredentialFailure("Failed to assume role", "aws", w.config.Operator, err)
					fmt.Fprintln(stderrLogger, errMsg)
					_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
					return err
				}
				defer ClearAssumedCredentials()
			}
		case types.CloudProviderGcp:
			// Managed runners federate GCP KEYLESSLY via DIRECT OIDC — a minted JWT via a token file, no AWS
			// hop. (The legacy AWS-hub path is retired.) Self-hosted runners rely on their own ambient GCP
			// credentials (ADC / metadata).
			if w.config.Operator == "managed" {
				if !isOidcWifJSON(claim.CloudIdentity.WifConfig) {
					errMsg := "This GCP connection uses the retired AWS-hub setup. Reconnect it (Connectors → GCP) to migrate to direct-OIDC."
					fmt.Fprintln(stderrLogger, errMsg)
					_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
					return fmt.Errorf("%s", errMsg)
				}
				fmt.Fprintf(stdoutLogger, "Activating keyless GCP OIDC for project %s (SA: %s)...\n", claim.CloudIdentity.ProjectID, claim.CloudIdentity.ServiceAccountEmail)
				cleanup, err := ActivateGcpOIDC(ctx, w.api, claim.CloudIdentity.WifConfig, claim.CloudIdentity.ProjectID, job.ID)
				if err != nil {
					errMsg := fmt.Sprintf("Failed to activate GCP OIDC: %v", err)
					fmt.Fprintln(stderrLogger, errMsg)
					_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
					return err
				}
				defer cleanup()
			} else {
				fmt.Fprintf(stdoutLogger, "Activating WIF for project %s (SA: %s)...\n", claim.CloudIdentity.ProjectID, claim.CloudIdentity.ServiceAccountEmail)
				cleanup, err := ActivateGcpWIF(claim.CloudIdentity.WifConfig, claim.CloudIdentity.ProjectID)
				if err != nil {
					// #3348, the GCP half: ADC exhaustion reads the same way as the AWS IMDS 404.
					errMsg := ambientCredentialFailure("Failed to activate GCP WIF", "gcp", w.config.Operator, err)
					fmt.Fprintln(stderrLogger, errMsg)
					_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
					return err
				}
				defer cleanup()
			}
		case types.CloudProviderAzure:
			fmt.Fprintf(stdoutLogger, "Activating Azure federated identity for tenant %s (subscription: %s)...\n", claim.CloudIdentity.TenantID, claim.CloudIdentity.SubscriptionID)
			if rg := strings.TrimSpace(claim.CloudIdentity.ResourceGroup); rg != "" {
				fmt.Fprintf(stdoutLogger, "The connection is scoped to resource group %s: the project deploys into it and creates nothing outside it.\n", rg)
			}
			cleanup, err := ActivateAzureFederated(ctx, w.api, claim.CloudIdentity.TenantID, claim.CloudIdentity.ClientID, claim.CloudIdentity.SubscriptionID, job.ID)
			if err != nil {
				errMsg := fmt.Sprintf("Failed to activate Azure federated identity: %v", err)
				fmt.Fprintln(stderrLogger, errMsg)
				_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
				return err
			}
			defer cleanup()
		case types.CloudProviderDigitalocean, types.CloudProviderHetzner, types.CloudProviderCivo:
			fmt.Fprintf(stdoutLogger, "Activating %s API token...\n", claim.CloudIdentity.Provider)
			cleanup, err := ActivateTokenCloud(claim.CloudIdentity.Provider, claim.CloudIdentity.APIToken, claim.CloudIdentity.SelfManaged)
			if err != nil {
				errMsg := fmt.Sprintf("Failed to activate %s token: %v", claim.CloudIdentity.Provider, err)
				fmt.Fprintln(stderrLogger, errMsg)
				_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
				return err
			}
			defer cleanup()
			// Hetzner Object Storage: export the (optional) S3 key pair for the minio provider.
			if types.CloudProvider(claim.CloudIdentity.Provider) == types.CloudProviderHetzner &&
				claim.CloudIdentity.S3AccessKey != "" && claim.CloudIdentity.S3SecretKey != "" {
				fmt.Fprintln(stdoutLogger, "Activating Hetzner Object Storage S3 credentials...")
				s3Cleanup := ActivateHetznerS3(claim.CloudIdentity.S3AccessKey, claim.CloudIdentity.S3SecretKey)
				defer s3Cleanup()
			}
		case types.CloudProviderOvh:
			fmt.Fprintf(stdoutLogger, "Activating OVHcloud service account for project %s...\n", claim.CloudIdentity.ProjectID)
			cleanup, err := ActivateOVH(OVHCredentials{
				ClientID:     claim.CloudIdentity.ClientID,
				ClientSecret: claim.CloudIdentity.ClientSecret,
				Endpoint:     claim.CloudIdentity.OVHEndpoint,
				ProjectID:    claim.CloudIdentity.ProjectID,
			}, claim.CloudIdentity.SelfManaged)
			if err != nil {
				errMsg := fmt.Sprintf("Failed to activate OVHcloud credentials: %v", err)
				fmt.Fprintln(stderrLogger, errMsg)
				_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
				return err
			}
			defer cleanup()
		case types.CloudProviderAlibaba:
			// Keyless: the alicloud provider runs an anonymous AssumeRoleWithOIDC from a token file — no
			// AccessKey on the runner (the retired platform RAM key).
			fmt.Fprintf(stdoutLogger, "Activating keyless Alibaba OIDC for role %s...\n", claim.CloudIdentity.RoleArn)
			cleanup, err := ActivateAlibabaOIDC(ctx, w.api, claim.CloudIdentity.RoleArn, claim.CloudIdentity.OidcProviderArn, job.ID)
			if err != nil {
				errMsg := fmt.Sprintf("Failed to activate Alibaba OIDC: %v", err)
				fmt.Fprintln(stderrLogger, errMsg)
				_ = w.postTerminal(jlog, job.ID, "FAILED", errMsg, nil) // logged inside; this path already returns its error
				return err
			}
			defer cleanup()
		}
	}

	var execErr error
	// Switch on the generated types.JobType so `exhaustive` (golangci-lint) forces a
	// case for every provision_job_type value — adding a job type here is mandatory,
	// and removing one from the enum SSOT makes the missing constant a compile error.
	switch types.JobType(job.JobType) {
	case types.JobTypePlan:
		execErr = w.executePlan(ctx, job, provider, claim.CloudIdentity, claim.ConnectorCredentials, stdoutLogger, stderrLogger)
	case types.JobTypeDeploy:
		execErr = w.executeDeploy(ctx, job, provider, claim.CloudIdentity, claim.ConnectorCredentials, stdoutLogger, stderrLogger)
	case types.JobTypeDestroy:
		execErr = w.executeDestroy(ctx, job, provider, claim.CloudIdentity, claim.ConnectorCredentials, stdoutLogger, stderrLogger)
	case types.JobTypeDeployRunner, types.JobTypeUpdateRunner:
		execErr = w.executeDeployRunner(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeDestroyRunner:
		execErr = w.executeDestroyRunner(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeAnalyzeRepo:
		execErr = w.executeAnalyzeRepo(ctx, job, stdoutLogger, stderrLogger)
	case types.JobTypeDetectDrift:
		execErr = w.executeDriftDetection(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeAudit:
		execErr = w.executeAudit(ctx, job, stdoutLogger, stderrLogger)
	case types.JobTypeChartScan:
		execErr = w.executeChartScan(ctx, job, claim.ConnectorCredentials, stdoutLogger, stderrLogger)
	case types.JobTypeIacScan:
		execErr = w.executeIacScan(ctx, job, stdoutLogger, stderrLogger)
	case types.JobTypeStateSurgery:
		// Break-glass privileged state surgery — ships INERT (fail-closed); performs no state
		// mutation. See state_surgery.go.
		execErr = w.executeStateSurgery(ctx, job, stdoutLogger, stderrLogger)
	case types.JobTypeProbeCluster:
		// Live cluster-alive probe (BYOC B2) — see probe.go. This case used to fail closed with
		// "not yet implemented (B2.2)" while the console dispatched probes on a schedule AND from
		// the canvas Run menu, so every probe job failed and environment_probes was never written:
		// a cluster whose API server had died still read "Live" on the board.
		execErr = w.executeProbeCluster(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeBuild:
		// W2 image build & push — schedules kaniko Jobs in the customer's own cluster and
		// reports the per-service digest map on execution_metadata.build_result. See build.go.
		execErr = w.executeBuild(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeMintKubeconfig:
		// Short-lived kubeconfig mint (#5250, #5283) — see kubeconfig_mint.go. The result goes back
		// over its own one-shot channel, sealed to the client's key; never execution_metadata.
		execErr = w.executeMintKubeconfig(ctx, job, provider, claim.CloudIdentity, stdoutLogger, stderrLogger)
	case types.JobTypeDesignFile:
		// Render or plan an alethia.yaml from the reads frozen into the snapshot at enqueue (#6877) — see
		// design_file.go. No cloud identity and no connector credential: its claim grants only its own
		// bundle, when the snapshot references one.
		execErr = w.executeDesignFile(ctx, job, claim.DesignFileBundle, stdoutLogger, stderrLogger)
	default:
		execErr = fmt.Errorf("unknown job type: %s", job.JobType)
	}
	// The work has returned: post its last apply record before the terminal status, which the
	// console would otherwise see first and then refuse the late PROCESSING merge.
	applyPush.close()

	if execErr != nil {
		// A user cancel surfaces as a context-cancelled error from the stage. Post
		// CANCELLED (not FAILED) so the terminal state reflects the intent, and flag
		// orphan risk when the teardown killed a mid-apply (cloud resources may exist
		// outside tofu state → an operator must reconcile; see markOrphanRisk).
		if w.cancels.wasCancelled(job.ID) {
			jlog.Info("job cancelled", "job_type", job.JobType)
			var meta map[string]any
			if w.cancels.orphanRisk(job.ID) {
				meta = map[string]any{
					"orphan_risk":        true,
					"orphan_risk_reason": "apply was interrupted by a cancel; cloud resources may exist outside tofu state and need reconciliation",
				}
				fmt.Fprintln(stderrLogger, "Cancelled during apply — cloud resources may have been left outside tofu state (orphan risk). An operator should reconcile.")
			}
			fmt.Fprintln(stdoutLogger, "▸ Job cancelled — teardown complete.")
			stderrLogger.Close()
			_ = w.postTerminal(jlog, job.ID, "CANCELLED", "Cancelled by user", meta) // logged inside; this path already returns its error
			return execErr
		}
		// Ownership was lost mid-run (#5162): the console refused one of this job's posts because
		// recovery handed the job to someone else. There is nothing to report TO — a terminal post
		// would be refused the same way — and the job must not be read as completed here. Say so
		// loudly on the runner's own log and stop.
		if errors.Is(execErr, ErrJobNotOwned) {
			jlog.Error("job stopped: this runner lost ownership of it mid-run; no terminal status posted",
				"job_type", job.JobType, "err", execErr.Error())
			captureError(execErr, map[string]string{
				"op": "ownership_lost", "job_type": job.JobType, "job_id": job.ID,
				"trace_id": traceID, "runner_id": w.config.RunnerID,
			})
			return execErr
		}
		jlog.Error("job execution failed", "job_type", job.JobType, "err", execErr.Error())
		// The real provisioning-failure capture (credential-activation + per-job-type errors all
		// funnel here). Guarded above by wasCancelled, so a user cancel is never reported as an error.
		captureError(execErr, map[string]string{
			"job_type":  job.JobType,
			"job_id":    job.ID,
			"trace_id":  traceID,
			"runner_id": w.config.RunnerID,
		})
		fmt.Fprintf(stderrLogger, "Error: %v\n", execErr)
		// A non-cancel mid-apply interruption that this process still gets to observe — the 2h
		// jobCtx deadline, or a shutdown-drain that cancels the root ctx after the grace period —
		// fails rather than cancels, but may have left cloud resources outside tofu state. When the
		// deploy path flagged that (see shouldMarkOrphanRisk), attach the SAME orphan_risk signal
		// the cancel path posts so the terminal metadata honestly records that an operator must
		// reconcile. reap() runs only after executeJob returns (claimLoop), and UpdateJobStatus
		// posts context-free, so the flag survives a drain here. NOTE: a HARD kill (SIGKILL / panic)
		// mid-apply never reaches this code, so it can't be flagged here — the server-side stale-job
		// reconciler (recover_stale_jobs) is the backstop for that. It cannot read the runner-local
		// phase marker, but since #5162 it reads the `apply_started_at` that watchApplyStart posts
		// from it: a job carrying that is failed with orphan_risk set, never requeued.
		var failMeta map[string]any
		if w.cancels.orphanRisk(job.ID) {
			failMeta = map[string]any{
				"orphan_risk":        true,
				"orphan_risk_reason": "apply was interrupted (timeout or runner shutdown) before tofu state was persisted; cloud resources may exist outside tofu state and need reconciliation",
			}
			fmt.Fprintln(stderrLogger, "Apply interrupted — cloud resources may have been left outside tofu state (orphan risk). An operator should reconcile.")
		} else if f, ok := applyOrphanFinding(execErr); ok {
			// A FAILED (not interrupted) apply that carried POSITIVE evidence of a resource left
			// outside tofu state — issue #526. Previously this reported orphan_risk=false on exactly
			// the failure that PERMANENTLY WEDGES the environment: every later apply dies with
			// `already exists ... needs to be imported`, and nothing told the customer why.
			//
			// The metadata names the resource, its cloud id and its tofu address, so the operator
			// gets an importable pair (STATE_SURGERY `tofu import <address> <id>`) rather than an
			// inscrutable failure. Ordinary failures carry no evidence and still land here unflagged.
			failMeta = map[string]any{
				"orphan_risk":        true,
				"orphan_risk_reason": f.Reason,
			}
			if f.Address != "" {
				failMeta["orphan_resource_address"] = f.Address
			}
			if f.CloudID != "" {
				failMeta["orphan_resource_cloud_id"] = f.CloudID
			}
			fmt.Fprintf(stderrLogger, "ORPHAN RISK (%s) — %s\n", f.Evidence, f.Reason)
		} else if code, ok := planBindingRefusal(execErr); ok {
			// The apply was refused before it started because it could not be shown to run its
			// reviewed plan. The code lets the console say which rule refused it.
			failMeta = map[string]any{planBindingMetadataKey: string(code)}
		}
		failMeta = withCapacityFailure(failMeta, execErr)
		failMeta = withAccountSetupFailure(failMeta, execErr)
		failMeta = withPermissionFailure(failMeta, execErr)
		stderrLogger.Close()
		_ = w.postTerminal(jlog, job.ID, "FAILED", execErr.Error(), failMeta) // logged inside; this path already returns its error
		return execErr
	}

	// The SUCCESS post is what makes the job complete. When it is refused, the job is NOT complete
	// from anyone's point of view but this process's, so it must not be logged or returned as one
	// (#5162: "job completed successfully" was logged over a refused post, and the same job id was
	// claimed again 2 ms later).
	if err := w.postTerminal(jlog, job.ID, "SUCCESS", "", nil); err != nil {
		return fmt.Errorf("the job ran but its SUCCESS was not recorded: %w", err)
	}
	jlog.Info("job completed successfully")
	return nil
}

// postTerminal posts a job's terminal status and, when the console refuses or cannot be reached,
// logs it on the runner's own operational log and to Sentry instead of discarding it. It returns
// the error so a caller whose outcome depends on the post (SUCCESS) can act on it; the failure
// paths, which are already returning an error, may ignore it. A refusal because ownership was lost
// (ErrJobNotOwned) is named as such — it is the #5162 signature, not a network blip.
func (w *Runner) postTerminal(jlog *slog.Logger, jobID, status, errMsg string, metadata map[string]any) error {
	err := w.api.UpdateJobStatus(jobID, status, errMsg, metadata)
	if err == nil {
		return nil
	}
	msg := "failed to post terminal job status"
	if errors.Is(err, ErrJobNotOwned) {
		msg = "terminal job status REFUSED: this runner no longer owns the job"
	}
	jlog.Error(msg, "status", status, "err", err.Error())
	captureError(err, map[string]string{"op": "update_status_terminal", "status": status, "job_id": jobID, "runner_id": w.config.RunnerID})
	return err
}

func resolveProjectTemplatesDir() string {
	candidates := []string{
		"/home/runner/project-templates",
		"project-templates",
		"../../infra/templates/project",
	}
	for _, d := range candidates {
		if info, err := os.Stat(d); err == nil && info.IsDir() {
			return d
		}
	}
	return ""
}

// resolveCategoriesTemplatesDir locates the composable per-category modules
// (infra/templates/categories) — a sibling of the project templates dir.
func resolveCategoriesTemplatesDir() string {
	candidates := []string{
		"/home/runner/category-templates",
		"category-templates",
		"../../infra/templates/categories",
	}
	for _, d := range candidates {
		if info, err := os.Stat(d); err == nil && info.IsDir() {
			return d
		}
	}
	return ""
}

// toCoreConnectorCreds converts the runner's claim-response credentials into
// the core types used by the provisioner/composer.
func toCoreConnectorCreds(creds []ConnectorCredential) []types.ConnectorCredential {
	if len(creds) == 0 {
		return nil
	}
	out := make([]types.ConnectorCredential, 0, len(creds))
	for _, c := range creds {
		out = append(out, types.ConnectorCredential{
			Category:    c.Category,
			Slug:        c.Slug,
			Credentials: c.Credentials,
		})
	}
	return out
}

func (w *Runner) executeDeploy(ctx context.Context, job *Job, provider string, identity *CloudIdentity, connectorCreds []ConnectorCredential, stdout, stderr *JobLogger) error {
	vc, err := snapshotToProjectConfig(job.ConfigSnapshot)
	if err != nil {
		return fmt.Errorf("failed to parse config snapshot: %w", err)
	}
	if provider == "" {
		provider = string(vc.Provider)
	}
	if provider == "" {
		provider = "aws"
	}
	bindCloudAccount(vc, identity, provider)
	vc.ConnectorCredentials = toCoreConnectorCreds(connectorCreds)

	// E0 boundary: BYO IaC executes untrusted customer tofu — refuse on a managed runner
	// unless the egress-enforced container sandbox is active. Fail-closed, before any work.
	if err := w.byoManagedGate(vc, "DEPLOY"); err != nil {
		return err
	}

	// A job that names a plan applies that plan and no other, and only when it carries the plan's
	// digest (plan_binding.go). Checked before any token is minted or workdir created, so a refusal
	// costs nothing. A job that names no plan is a system re-apply and plans afresh below.
	binding, planBound, err := jobPlanBinding(job)
	if err != nil {
		return err
	}
	if planBound {
		fmt.Fprintf(stdout, "Validating against plan job %s...\n", binding.planJobID)
		if err := w.checkPlanJob(job, binding); err != nil {
			return err
		}
		fmt.Fprintln(stdout, "Plan job validated.")
	}

	// One token per repo the deploy clones or pushes, each requested for that repo by name (the
	// console picks the provider from that repo, validated against the job): the apps repo's goes
	// to GitAccessToken, the BYO IaC module's and each BYO git chart's to GitRepoTokens. Resolved
	// here in the parent — the values cross the sandbox boundary as secrets.
	gitToken, gitTokens, gitProviders, appRepos := w.deployGitTokens(job.ID, vc, stderr)
	vc.GitProviders = gitProviders

	// Add-on secret-knob values (W4.5 #640): the config snapshot carries only a SecretRef
	// per add-on (name/namespace/keys — never values); the plaintext is fetched HERE, over
	// the same authenticated job channel as the git token, and crosses the sandbox as a
	// stage secret so it never touches the persisted payload. Fetched only when some
	// add-on actually declares a ref (most deploys skip the round-trip).
	var addonSecrets map[string]map[string]string
	for i := range vc.AddOns {
		if vc.AddOns[i].SecretRef == nil {
			continue
		}
		if fetched, fetchErr := w.api.FetchAddonSecrets(job.ID); fetchErr != nil {
			// Fail-safe direction: the deploy proceeds; the affected chart surfaces the
			// missing Secret on ITS Application rather than the whole deploy dying here.
			fmt.Fprintf(stderr, "Warning: failed to fetch add-on secrets: %v\n", fetchErr)
		} else {
			addonSecrets = fetched
		}
		break
	}

	stateBackend, err := w.stateBackend(job.ID)
	if err != nil {
		return err
	}

	workDir, err := newJobWorkDir(job.ID)
	if err != nil {
		return fmt.Errorf("create workdir: %w", err)
	}
	defer os.RemoveAll(workDir)

	// Download the reviewed plan into the workdir (mounted into the sandbox) so the child can read
	// it. It is handed on only once its digest equals the one the job carries, and a job bound to a
	// plan never falls back to computing a new one.
	planFile := ""
	if planBound {
		planFile, err = w.fetchReviewedPlan(binding, workDir)
		if err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Using the reviewed plan from plan job %s (digest %s).\n", binding.planJobID, shortDigest(binding.digest))
	}

	// The apply path normally skips Infracost (cost is estimated on the PLAN job). But when a
	// cost ceiling is configured (ALETHIA_COST_CEILING_MONTHLY_USD > 0), the ceiling gate needs an
	// estimate on THIS apply's own plan — so pass the Infracost token to make RunDeployV2 price the
	// plan at its verify seam. No ceiling ⇒ "" ⇒ apply behaviour is unchanged (no Infracost run).
	deployInfracostToken := ""
	if costCeilingFromEnv() > 0 {
		deployInfracostToken = os.Getenv("INFRACOST_API_KEY")
	}
	// A REFUSED override is not the same as an absent one, and the difference has to reach the
	// operator. Both builders fail closed on a malformed waiver, and until this line said so the
	// only symptom was the gate's own message — "…or supply an authorized override to proceed" —
	// telling someone who HAD supplied one to supply one. stdout is the job log, which is where
	// they are already looking when an apply blocks.
	verifyOverride, verifyRefusal := buildVerifyOverride(job.VerifyOverride)
	compatOverride, compatRefusal := buildCompatOverride(job.CompatOverride)
	for _, refusal := range []string{verifyRefusal, compatRefusal} {
		if refusal != "" {
			fmt.Fprintf(stdout, "Override REFUSED and the gate stays closed: %s\n", refusal)
		}
	}

	// The plan hash the runner computed itself, from a plan file it holds: the reviewed plan it just
	// fetched and hashed, or (an untrusted module run out of process, with no reviewed plan) the plan
	// a plan-only pass hands back below. An untrusted stage's receipt is signed only when it names
	// this hash (signStageReceipt).
	recordedPlanSHA := ""
	if planBound {
		if bundledTemplatesOnly(vc) {
			recordedPlanSHA = binding.digest
		} else {
			// An untrusted apply is signed only against a reviewed plan whose own receipt this runner's
			// key signed over the same digest (plan_receipt.go).
			recordedPlanSHA = w.verifiedReviewedPlanDigest(binding.planJobID, binding.digest, stdout)
		}
	} else if !bundledTemplatesOnly(vc) && stageRunsOutOfProcess(w.sandbox) {
		planFile, recordedPlanSHA, err = w.planBeforeApply(ctx, job.ID, vc, provider, workDir,
			stageSecrets{GitTokens: gitTokens, StateToken: stateBackend.Token}, stateBackend,
			deployInfracostToken, verifyOverride, compatOverride, stdout, stderr)
		if err != nil {
			return err
		}
	}

	payload := buildDeployPayload(vc, provider, false, planFile,
		filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir(),
		deployInfracostToken, verifyOverride, compatOverride,
		w.config.AlethiaURL, job.ID)
	// The GitHub repos ArgoCD reads get an in-cluster refresher, so their one-hour installation tokens
	// do not stop GitOps an hour after this deploy (#9423). Registered before the stage so the stage
	// can render it; the cluster's keys are registered after.
	payload.GitRefresher = w.registerGitopsBinding(job.ID, appRepos, stderr)
	// A failed registration leaves the refresher an earlier deploy wired in place (#9446); only a
	// deploy with no GitHub App repo at all removes it.
	payload.GitRefresherHold = payload.GitRefresher == nil && len(appRepos) > 0
	stage, err := newStage(sandbox.StageDeploy, payload)
	if err != nil {
		return err
	}
	// hetzner-talos placement (#1389): fetch the Fabric's PERSISTED admin talosconfig so the stage can
	// mint a fresh short-lived kubeconfig from it. See placementTalosconfig.
	talosConfig, err := placementTalosconfig(w.api, job.ID, provider, vc.PlacementMode)
	if err != nil {
		return err
	}

	sec := stageSecrets{GitToken: gitToken, GitTokens: gitTokens, StateToken: stateBackend.Token, AddonSecrets: addonSecrets, TalosConfig: talosConfig}

	// Tell the console the moment the apply starts (#5162), so stale-job recovery never requeues
	// — and so never re-applies — a DEPLOY that may already have changed the customer's cloud. The
	// watcher also stops the stage if the console refuses that post because the job was already
	// requeued out from under this runner: the next claim runs it, and two applies of one
	// environment must not race. stageCtx is what the watcher cancels.
	stageCtx, stopStage := context.WithCancel(ctx)
	defer stopStage()
	watch := w.watchApplyStart(stageCtx, stopStage, job.ID, workDir, stderr)

	// Run the untrusted provisioning work through the isolation seam. Passthrough runs
	// runDeployStage in-process; the container backend re-execs it in a per-job container.
	runErr := w.sandbox.Run(stageCtx, sandbox.Spec{
		Kind: "deploy", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: bundledTemplatesOnly(vc),
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: bundledTemplatesOnly(vc), State: stateBackend}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDeployStage(ctx, payload, sec, workDir, stdout, stderr)
	})
	// Stop the watcher and learn whether it lost ownership BEFORE reading the outcome: a stage the
	// watcher cancelled surfaces as a plain ctx error, and must be reported as the ownership loss
	// it is rather than as a timeout.
	stopStage()
	lost := watch.wait()
	if lost != nil {
		fmt.Fprintf(stderr, "Apply stopped: this runner no longer owns the job (%v). It was requeued; whoever claims it next runs it. Cloud resources the interrupted apply started may need reconciling.\n", lost)
		return fmt.Errorf("deploy stopped at apply start: %w", lost)
	}
	// Whether the stage succeeded or not, a refresher it applied needs the cluster's keys recorded.
	w.completeGitopsBinding(job.ID, payload.GitRefresher, workDir, w.clusterKeyReaderFor(ctx, job.ID, provider, vc, stdout, stderr), stderr)
	if err := runErr; err != nil {
		// On a mid-flight interruption, decide whether the killed work had reached the apply
		// (state-mutating) phase. RunDeployV2 writes "apply" to workDir/phase just before
		// `tofu apply`; if we were torn down at or after that point, orphaned cloud resources
		// may exist. The interruption may be an explicit user cancel OR a non-cancel cause —
		// the 2h jobCtx deadline (line ~232) or the shutdown-drain cancelling the root ctx
		// (line ~123-126) — all of which surface here as ctx.Err()!=nil. A plain `tofu apply`
		// failure leaves ctx live, so it stays (correctly) unflagged. Read the marker BEFORE
		// the deferred RemoveAll(workDir) so it is still there.
		if shouldMarkOrphanRisk(readDeployPhase(workDir), w.cancels.wasCancelled(job.ID), ctx.Err()) {
			w.cancels.markOrphanRisk(job.ID)
		}
		// A GitOps-wiring hard-fail still writes a PARTIAL PlanResult into result.json
		// (carrying gitops_status: which step died + a sanitized message — issue #574).
		// Post it so the console can show WHY GitOps isn't wired, not just a failed job.
		// The PROCESSING post only jsonb-merges metadata; the caller's FAILED transition
		// is untouched. Read BEFORE the deferred RemoveAll(workDir). A refusal because ownership
		// was lost outranks the stage error: it is why nothing else will be recorded (#5162).
		if postErr := w.postDeployMetadata(job.ID, workDir, bundledTemplatesOnly(vc), recordedPlanSHA, stdout, stderr); errors.Is(postErr, ErrJobNotOwned) {
			return fmt.Errorf("%w (stage error: %v)", postErr, err)
		}
		return err
	}

	// The metadata carries the SIGNED EVIDENCE RECEIPT for the plan that was just applied. It is
	// the only record of what changed the customer's cloud, so a post that did not land fails the
	// deploy rather than reporting SUCCESS without it (#5162: the receipt of a 116-resource apply
	// was discarded here and a later re-run's receipt stored in its place).
	if err := w.postDeployMetadata(job.ID, workDir, bundledTemplatesOnly(vc), recordedPlanSHA, stdout, stderr); err != nil {
		return fmt.Errorf("the apply finished but its execution metadata (evidence receipt) was not recorded: %w", err)
	}
	// hetzner-talos (#1389): after a successful DEDICATED apply, persist the Fabric's admin talosconfig
	// (from the Talos-emitted output) so future namespace/vcluster placements onto this Fabric can mint
	// kube access. Only on a dedicated apply — placements run no tofu and emit no talosconfig. The
	// plaintext crosses the authenticated channel to the console, which encrypts it at rest; it is NOT
	// placed in execution_metadata (both the runner and console scrub any `talosconfig`-named key there).
	if provider == "hetzner" && !isTalosPlacementMode(vc.PlacementMode) {
		w.writeBackTalosconfig(job.ID, workDir, stderr)
	}
	return nil
}

// isTalosPlacementMode reports whether a placement mode runs NO tofu on an existing shared Fabric
// (namespace/vcluster) — the modes that must mint kube access from the persisted talosconfig, vs a
// dedicated apply (empty or "dedicated") that provisions the Fabric and emits its own kubeconfig.
func isTalosPlacementMode(pm types.PlacementMode) bool {
	return pm == types.PlacementModeNamespace || pm == types.PlacementModeVcluster
}

// placementTalosconfig returns the Fabric's persisted admin talosconfig when the job is a hetzner
// namespace/vcluster placement — its DEPLOY or its DESTROY — and "" for every other job. The value is
// fetched server-decrypted over the authenticated job channel (like the add-on secrets) and reaches the
// stage only through stageSecrets, from which the stage builds TalosKubeconfig; a dedicated apply emits
// its own `kubeconfig` output and a dedicated destroy runs tofu, so neither needs it. A placement whose
// fetch fails is refused here, before any stage runs.
func placementTalosconfig(api JobAPI, jobID, provider string, pm types.PlacementMode) (string, error) {
	if provider != "hetzner" || !isTalosPlacementMode(pm) {
		return "", nil
	}
	return fetchPlacementTalosconfig(api, jobID)
}

// fetchPlacementTalosconfig fetches the Fabric's persisted admin talosconfig for a hetzner
// namespace/vcluster placement and fails the placement CLOSED, naming the real cause, when it cannot.
//
// Talos has no cloud API to re-mint kube access, so without this credential the placement cannot reach
// its Fabric at all. It used to warn and proceed, and the stage then failed much later in
// mintClusterOutputs with "none was provided — this is a runner wiring bug", which named neither the
// failed fetch nor the Fabric that never persisted a talosconfig (#845, run 36626677124). The talosconfig
// itself is never placed in either error.
func fetchPlacementTalosconfig(api JobAPI, jobID string) (string, error) {
	fetched, err := api.FetchFabricTalosconfig(jobID)
	if err != nil {
		return "", fmt.Errorf("hetzner placement cannot reach its Fabric: fetching the Fabric's persisted admin talosconfig failed: %w", err)
	}
	if strings.TrimSpace(fetched) == "" {
		return "", fmt.Errorf("hetzner placement cannot reach its Fabric: the Fabric has no persisted admin talosconfig — the dedicated deploy that provisioned it did not write it back (look for %q in that deploy's log); redeploying the Fabric persists it", talosWriteBackFailedMarker)
	}
	return fetched, nil
}

// talosWriteBackFailedMarker opens the line a dedicated hetzner deploy logs when the Fabric's admin
// talosconfig could not be persisted. A placement that finds no talosconfig quotes it, so the reader is
// sent to the deploy that actually failed.
const talosWriteBackFailedMarker = "ERROR: the Fabric's admin talosconfig was NOT persisted"

// writeBackTalosconfig reads the completed dedicated apply's talosconfig output and persists it to the
// console (encrypted at rest there). A missing output is silent (not every hetzner apply is a Talos
// Fabric). A failed post does NOT fail the deploy, deliberately: the console refuses the write-back with a
// 409 for an environment not (yet) linked to a Fabric (createProject inserts fabric_id NULL and a backfill
// links it later), and such an environment has no placements to protect, so failing it would turn a
// working deploy red. Instead it logs an unmistakable ERROR naming the consequence, and a later placement
// that finds no talosconfig quotes that line (fetchPlacementTalosconfig) instead of failing obscurely.
func (w *Runner) writeBackTalosconfig(jobID, workDir string, stderr *JobLogger) {
	result, err := readPlanResult(workDir)
	if err != nil || result == nil {
		return
	}
	talos := talosOutputString(result.Outputs, "talosconfig")
	if talos == "" {
		return
	}
	if err := w.api.PutFabricTalosconfig(jobID, talos); err != nil {
		fmt.Fprintf(stderr, "%s (%v): every namespace/vcluster placement onto this Fabric will fail until a redeploy persists it\n", talosWriteBackFailedMarker, err)
	}
}

// talosOutputString reads a string tofu output, tolerating both the `{"value": ...}` wrapper and a bare
// string (mirrors packages/core/cloud.outputString, kept runner-local to avoid exporting it).
func talosOutputString(outputs map[string]interface{}, key string) string {
	val, ok := outputs[key]
	if !ok {
		return ""
	}
	if m, ok := val.(map[string]interface{}); ok {
		if s, ok := m["value"].(string); ok {
			return s
		}
		return ""
	}
	if s, ok := val.(string); ok {
		return s
	}
	return ""
}

// postDeployMetadata reads the sandbox's result.json (which exists on success AND on a
// mid-deploy failure — writeStageResult marshals any non-nil partial result), assembles
// the execution_metadata blob, scrubs it, and posts it to the console. A missing/unreadable
// result just logs a warning and returns nil (there is nothing to lose). A post that does not
// land is retried on transient failure (see postMetadataWithRetry) and otherwise RETURNED — it
// carries the signed evidence receipt, and discarding it is how #5162 lost one.
func (w *Runner) postDeployMetadata(jobID, workDir string, trusted bool, recordedPlanSHA string, stdout, stderr *JobLogger) error {
	result, err := readPlanResult(workDir)
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not read stage result: %v\n", err)
	}
	if result == nil {
		return nil
	}
	signStageReceipt(result, trusted, recordedPlanSHA, stdout)
	metadata := buildDeployMetadata(result)
	// Defense-in-depth over the WHOLE assembled blob: even if buildDeployMetadata regresses
	// (a re-added top-level secret) or a new tofu output shape carries credential material,
	// scrubMetadataTree walks every nested key against the denylist and drops any match BEFORE
	// the metadata crosses into the console Postgres. A non-empty drop list means a regression
	// the backstop caught — surface it loudly in the job log.
	if dropped := scrubMetadataTree(metadata); len(dropped) > 0 {
		fmt.Fprintf(stderr, "Warning: dropped %d secret-bearing metadata key(s) before posting: %v\n", len(dropped), dropped)
	}
	if len(metadata) == 0 {
		return nil
	}
	if err := w.postMetadataWithRetry(jobID, metadata); err != nil {
		fmt.Fprintf(stderr, "ERROR: this deploy's execution metadata (including its evidence receipt) was NOT recorded: %v\n", err)
		return err
	}
	return nil
}

// metadataPostRetryDelays are the waits between attempts to post a deploy's execution metadata.
// A var so tests can shorten it. Bounded on purpose: the job's own 2h context is not consulted, so
// the total wait must stay small.
var metadataPostRetryDelays = []time.Duration{2 * time.Second, 5 * time.Second, 15 * time.Second}

// postMetadataWithRetry posts a PROCESSING execution_metadata merge, retrying a transient failure
// (network, 5xx) a bounded number of times. A refusal because this runner no longer owns the job
// (ErrJobNotOwned) is returned at once — retrying a lost claim cannot succeed.
func (w *Runner) postMetadataWithRetry(jobID string, metadata map[string]any) error {
	err := w.api.UpdateJobStatus(jobID, "PROCESSING", "", metadata)
	for _, d := range metadataPostRetryDelays {
		if err == nil || errors.Is(err, ErrJobNotOwned) {
			return err
		}
		time.Sleep(d)
		err = w.api.UpdateJobStatus(jobID, "PROCESSING", "", metadata)
	}
	return err
}

// buildDeployMetadata assembles the execution_metadata the runner persists to the console
// (Postgres) from a completed deploy's PlanResult. Extracted as a pure function so the
// secret-non-leakage regression test can assert directly on the persisted surface: the
// full cluster credentials (kubeconfigs / client keys) in `result.Outputs` are consumed
// in-process by the deploy pipeline, but only a SCRUBBED copy may cross into the console
// metadata (which lands in DB backups/replicas and is readable by cross-tenant support
// staff). See scrubSensitiveOutputs + docs/compliance/security-e2e-matrix.md (CC6.7).
//
// The ArgoCD admin password is intentionally NOT assembled here (and no longer exists on
// PlanResult): it is retrieved on-demand from the cluster's `argocd-initial-admin-secret`
// Secret, never stored as plaintext. The caller additionally runs scrubMetadataTree over the
// whole returned blob as a denylist backstop before posting.
func buildDeployMetadata(result *provisioner.PlanResult) map[string]any {
	metadata := map[string]any{}
	if result.ClusterName != "" {
		metadata["cluster_name"] = result.ClusterName
	}
	if result.ClusterEndpoint != "" {
		metadata["cluster_endpoint"] = result.ClusterEndpoint
	}
	if result.ClusterReady {
		// The reachability gate confirmed the API server answered + nodes are Ready —
		// "SUCCESS" means a working cluster, not just that `tofu apply` exited 0.
		metadata["cluster_ready"] = true
	}
	if result.ArgocdURL != "" {
		metadata["argocd_url"] = result.ArgocdURL
	}
	// NOTE: the ArgoCD admin password is deliberately never persisted — it is retrieved
	// on-demand from the cluster's argocd-initial-admin-secret. Re-adding a
	// metadata["argocd_admin_password"] = … line here is a secret leak; the whole-blob
	// scrubMetadataTree backstop + secret_nonleak_test guard against it.
	// Persist outputs to the console, but scrub credential-bearing outputs (full
	// kubeconfigs / client keys — e.g. Alibaba/Hetzner emit a cluster-admin `kubeconfig`)
	// so they never land in execution_metadata (console Postgres). The pipeline already
	// consumed the full outputs in-process above.
	if scrubbed := scrubSensitiveOutputs(result.Outputs); len(scrubbed) > 0 {
		metadata["outputs"] = scrubbed
	}
	if result.VerifyReport != nil {
		metadata["verify_result"] = result.VerifyReport
	}
	if result.VerifyReceipt != nil {
		metadata["verify_receipt"] = result.VerifyReceipt
	}
	if result.CompatReport != nil {
		metadata["compat_result"] = result.CompatReport
	}
	if len(result.CapacityRetries) > 0 {
		// Attempts that failed on cloud capacity before the retry succeeded (#9543), each with the
		// receipt of the plan it applied — that plan changed the cloud too.
		metadata["capacity_retries"] = result.CapacityRetries
	}
	if result.Engine != nil {
		// Requested vs running OpenTofu engine (#9053), UNSIGNED: kept out of the receipt until
		// every receipt verifier tolerates fields it does not know.
		metadata["iac_engine"] = result.Engine
	}
	if len(result.AddOnStatus) > 0 {
		metadata["addon_status"] = result.AddOnStatus
	}
	if len(result.DataEndpoints) > 0 {
		// In-cluster data-service endpoints (Hetzner database/cache/queue). Carries the Service DNS
		// name + port + a credential REFERENCE ("<ns>/<secret>") — never a credential value, so the
		// A0.0 secret-scrub denylist has nothing to strip here (the #427 precedent).
		metadata["data_endpoints"] = result.DataEndpoints
	}
	if len(result.InfraServices) > 0 {
		// Honest per-cloud infra-service install/skip decisions (reasons + statuses).
		// Non-sensitive, safe to persist to the console alongside addon_status.
		metadata["infra_services"] = result.InfraServices
	}
	if len(result.KeylessBindings) > 0 {
		// Per-binding keyless DB-auth decisions (#1511): wired, or failed CLOSED with the cell's
		// reason. This is the ONLY positive trace keyless leaves — before it, a working keyless
		// binding recorded nothing at all, so "no warning" and "never attempted" were the same
		// observation. Names, a state and product copy; nothing for the metadata scrub to strip.
		metadata["keyless_bindings"] = result.KeylessBindings
	}
	if result.SecurityPosture != nil {
		metadata["security_report"] = result.SecurityPosture
	}
	if result.GitopsStatus != nil {
		// GitOps wiring outcome + apps-Application health snapshot (issue #574). On a
		// wiring hard-fail this is the only channel telling the console WHICH step died;
		// the error text is token-sanitized at the source (argocd.SanitizeGitopsError).
		metadata["gitops_status"] = result.GitopsStatus
	}
	return metadata
}

func (w *Runner) executePlan(ctx context.Context, job *Job, provider string, identity *CloudIdentity, connectorCreds []ConnectorCredential, stdout, stderr *JobLogger) error {
	if job.DestroyPlan {
		return w.executeDestroyPlan(ctx, job, provider, identity, connectorCreds, stdout, stderr)
	}
	vc, err := snapshotToProjectConfig(job.ConfigSnapshot)
	if err != nil {
		return fmt.Errorf("failed to parse config snapshot: %w", err)
	}
	if provider == "" {
		provider = string(vc.Provider)
	}
	if provider == "" {
		provider = "aws"
	}
	bindCloudAccount(vc, identity, provider)
	vc.ConnectorCredentials = toCoreConnectorCreds(connectorCreds)

	// E0 boundary: BYO IaC executes untrusted customer tofu — refuse on a managed runner
	// unless the egress-enforced container sandbox is active. Fail-closed, before any work.
	if err := w.byoManagedGate(vc, "PLAN"); err != nil {
		return err
	}

	infracostKey := os.Getenv("INFRACOST_API_KEY")

	// A plan clones only the BYO IaC module (GitOps wiring is apply-only), so the only token it
	// needs is that module repo's own, requested by name.
	planGitTokens, planGitProviders := w.iacRepoTokens(job.ID, vc, stderr)
	vc.GitProviders = planGitProviders

	stateBackend, err := w.stateBackend(job.ID)
	if err != nil {
		return err
	}

	workDir, err := newJobWorkDir(job.ID)
	if err != nil {
		return fmt.Errorf("create workdir: %w", err)
	}
	defer os.RemoveAll(workDir)

	payload := buildDeployPayload(vc, provider, true, "",
		filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir(),
		infracostKey, nil, nil, w.config.AlethiaURL, job.ID)
	stage, err := newStage(sandbox.StagePlan, payload)
	if err != nil {
		return err
	}
	sec := stageSecrets{GitTokens: planGitTokens, StateToken: stateBackend.Token}

	// A progress marker: a transient failure costs only the progress line, but a refusal means the
	// job was requeued out from under this runner and the plan must not run unowned (#5162).
	if err := w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{
		"phase": "tofu_plan", "progress": "Running OpenTofu plan...",
	}); err != nil {
		if errors.Is(err, ErrJobNotOwned) {
			return err
		}
		fmt.Fprintf(stderr, "Warning: failed to post plan progress: %v\n", err)
	}

	// Run the untrusted plan through the isolation seam (Passthrough in-process / container re-exec).
	if err := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: "plan", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: bundledTemplatesOnly(vc),
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: bundledTemplatesOnly(vc), State: stateBackend}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDeployStage(ctx, payload, sec, workDir, stdout, stderr)
	}); err != nil {
		return err
	}

	result, err := readPlanResult(workDir)
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not read stage result: %v\n", err)
	}
	// A plan job records the hash of the plan file it uploads, computed here from the bytes the stage
	// handed back; the receipt is signed only when it names that hash.
	planRecorded := ""
	if result != nil && len(result.PlanFileBytes) > 0 {
		planRecorded = verify.PlanSHA256(result.PlanFileBytes)
	}
	signStageReceipt(result, bundledTemplatesOnly(vc), planRecorded, stdout)

	metadata := map[string]any{"plan_completed": true}
	if result != nil {
		if result.PlanJSON != nil {
			// Only what the plan's readers use is persisted (applyPlanChanges), never the plan
			// document itself.
			if rc, ok := result.PlanJSON["resource_changes"]; ok {
				metadata["plan_result"] = map[string]any{"resource_changes": applyPlanChanges(rc)}
			} else {
				// OpenTofu omits resource_changes when nothing changes. The format_version alone
				// says "this is a plan, with nothing to change" to the console's plan summary.
				fmt.Fprintln(stdout, "Warning: PlanJSON has no resource_changes key")
				metadata["plan_result"] = noChangePlanResult(result.PlanJSON)
			}
		} else {
			fmt.Fprintln(stdout, "Warning: PlanJSON is nil — tofu show may have failed")
		}
		if result.CostBreakdown != nil {
			metadata["cost_breakdown"] = result.CostBreakdown
			if result.CostBreakdown.Summary != nil {
				metadata["cost_summary"] = result.CostBreakdown.Summary
			}
		}
		if result.CostEstimate != nil {
			// Whether the plan was priced and, when not, why — so the console can say "no pricing
			// key on the runner" instead of a bare "not priced" (provisioner/plan_cost.go).
			metadata["cost_estimate"] = result.CostEstimate
		}
		if result.VerifyReport != nil {
			metadata["verify_result"] = result.VerifyReport
		}
		if result.VerifyReceipt != nil {
			metadata["verify_receipt"] = result.VerifyReceipt
		}
		if result.CompatReport != nil {
			metadata["compat_result"] = result.CompatReport
		}
		if result.Engine != nil {
			// Requested vs running OpenTofu engine (#9053), unsigned — see buildDeployMetadata.
			metadata["iac_engine"] = result.Engine
		}
	}

	if result != nil && len(result.PlanFileBytes) > 0 {
		tmpPlan := filepath.Join(os.TempDir(), fmt.Sprintf("plan-%s.out", job.ID))
		if err := utils.WriteSecretFile(tmpPlan, result.PlanFileBytes); err == nil {
			if uploadErr := w.api.UploadPlanArtifact(job.ID, tmpPlan); uploadErr != nil {
				fmt.Fprintf(stderr, "Warning: failed to upload plan artifact: %v\n", uploadErr)
			} else {
				fmt.Fprintln(stdout, "Plan artifact uploaded to storage.")
				metadata["plan_file_key"] = fmt.Sprintf("%s/tofu.plan.out", job.ID)
			}
			os.Remove(tmpPlan)
		}
	}

	// The plan result IS the plan job's output (the DEPLOY that follows reads it), so a post that
	// did not land fails the job instead of reporting a SUCCESS with nothing recorded.
	if err := w.postMetadataWithRetry(job.ID, metadata); err != nil {
		return fmt.Errorf("the plan finished but its result was not recorded: %w", err)
	}

	return nil
}

func (w *Runner) executeDestroy(ctx context.Context, job *Job, provider string, identity *CloudIdentity, connectorCreds []ConnectorCredential, stdout, stderr *JobLogger) error {
	vc, err := snapshotToProjectConfig(job.ConfigSnapshot)
	if err != nil {
		return fmt.Errorf("failed to parse config snapshot: %w", err)
	}
	if provider == "" {
		provider = string(vc.Provider)
	}
	if provider == "" {
		provider = "aws"
	}
	bindCloudAccount(vc, identity, provider)
	vc.ConnectorCredentials = toCoreConnectorCreds(connectorCreds)

	// E0 boundary: BYO IaC executes untrusted customer tofu — refuse on a managed runner
	// unless the egress-enforced container sandbox is active. Fail-closed, before any work.
	if err := w.byoManagedGate(vc, "DESTROY"); err != nil {
		return err
	}

	// A DESTROY that names a destroy plan tears down exactly that plan, and only when it carries the
	// plan's digest (plan_binding.go) — the same rule as a DEPLOY. Checked before any token is minted
	// or workdir created. A DESTROY that consumed an approval must be bound; one that names no plan
	// and consumed none (a person's click, the ephemeral reap) runs `tofu destroy` as before.
	binding, planBound, err := jobPlanBinding(job)
	if err != nil {
		return err
	}
	if planBound {
		fmt.Fprintf(stdout, "Validating against destroy plan job %s...\n", binding.planJobID)
		if err := w.checkPlanJob(job, binding); err != nil {
			return err
		}
		fmt.Fprintln(stdout, "Destroy plan job validated.")
	}

	stateBackend, err := w.stateBackend(job.ID)
	if err != nil {
		return err
	}

	workDir, err := newJobWorkDir(job.ID)
	if err != nil {
		return fmt.Errorf("create workdir: %w", err)
	}
	defer os.RemoveAll(workDir)

	payload := buildDestroyPayload(vc, provider,
		filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir(),
		w.config.AlethiaURL, job.ID)
	if planBound {
		// Handed on only once its digest equals the one the job carries; a bound DESTROY never falls
		// back to `tofu destroy`.
		planFile, err := w.fetchReviewedPlan(binding, workDir)
		if err != nil {
			return err
		}
		payload.PlanFile = planFile
		fmt.Fprintf(stdout, "Using the reviewed destroy plan from plan job %s (digest %s).\n", binding.planJobID, shortDigest(binding.digest))
	}
	stage, err := newStage(sandbox.StageDestroy, payload)
	if err != nil {
		return err
	}
	// A hetzner namespace/vcluster TEARDOWN reaches its Fabric exactly as the deploy did: through a
	// kubeconfig minted from the persisted talosconfig. Without it runDestroyStage builds a nil
	// TalosKubeconfig and the deregister fails in mintClusterOutputs (#845, run 36646962419).
	talosConfig, err := placementTalosconfig(w.api, job.ID, provider, vc.PlacementMode)
	if err != nil {
		return err
	}
	sec := stageSecrets{StateToken: stateBackend.Token, TalosConfig: talosConfig}

	// Run the (untrusted-class, for BYO) teardown through the isolation seam, like
	// deploy/plan — Passthrough runs it in-process; the container backend re-execs it.
	if err := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: "destroy", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: bundledTemplatesOnly(vc),
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: bundledTemplatesOnly(vc), State: stateBackend}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDestroyStage(ctx, payload, sec, workDir, stdout, stderr)
	}); err != nil {
		return err
	}

	// Best-effort: purge the now-empty state object (tofu's http backend leaves it behind).
	if err := w.api.PurgeProjectState(job.ID, stateBackend.Token); err != nil {
		fmt.Fprintf(stderr, "Warning: failed to purge tofu state: %v\n", err)
	}
	return nil
}

// destroyPlanFileName is where the stage saves the destroy plan under the job workdir
// (RunDestroyPlan's PlanOutFile) before handing its bytes back in result.json.
const destroyPlanFileName = "tofu.destroy.plan"

// executeDestroyPlan runs a destroy-mode PLAN job (#7455): `tofu plan -destroy` over the same
// workdir a DESTROY builds, through the same sandbox seam, nothing applied. It records what an apply
// plan records — the plan JSON's resource changes, the saved plan file as the job's plan artifact,
// and that file's SHA-256 — so a later DESTROY can be bound to it exactly as a DEPLOY is bound to an
// apply plan. The digest is posted only after the artifact is stored, and a plan whose artifact
// could not be stored fails: a destroy plan is only useful as the file a DESTROY applies.
func (w *Runner) executeDestroyPlan(ctx context.Context, job *Job, provider string, identity *CloudIdentity, connectorCreds []ConnectorCredential, stdout, stderr *JobLogger) error {
	vc, err := snapshotToProjectConfig(job.ConfigSnapshot)
	if err != nil {
		return fmt.Errorf("failed to parse config snapshot: %w", err)
	}
	if provider == "" {
		provider = string(vc.Provider)
	}
	if provider == "" {
		provider = "aws"
	}
	bindCloudAccount(vc, identity, provider)
	vc.ConnectorCredentials = toCoreConnectorCreds(connectorCreds)

	// E0 boundary, as for every plan: BYO IaC is untrusted customer tofu.
	if err := w.byoManagedGate(vc, "PLAN"); err != nil {
		return err
	}

	stateBackend, err := w.stateBackend(job.ID)
	if err != nil {
		return err
	}

	workDir, err := newJobWorkDir(job.ID)
	if err != nil {
		return fmt.Errorf("create workdir: %w", err)
	}
	defer os.RemoveAll(workDir)

	payload := buildDestroyPayload(vc, provider,
		filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir(),
		w.config.AlethiaURL, job.ID)
	payload.DryRun = true
	payload.PlanOutFile = filepath.Join(workDir, destroyPlanFileName)
	stage, err := newStage(sandbox.StageDestroy, payload)
	if err != nil {
		return err
	}
	sec := stageSecrets{StateToken: stateBackend.Token}

	if err := w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{
		"phase": "tofu_plan", "progress": "Running OpenTofu destroy plan...",
	}); err != nil {
		if errors.Is(err, ErrJobNotOwned) {
			return err
		}
		fmt.Fprintf(stderr, "Warning: failed to post plan progress: %v\n", err)
	}

	if err := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: "plan", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: bundledTemplatesOnly(vc),
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: bundledTemplatesOnly(vc), State: stateBackend}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDestroyStage(ctx, payload, sec, workDir, stdout, stderr)
	}); err != nil {
		return err
	}

	// The saved plan comes back as bytes in result.json (never as a path the stage chose), is
	// hashed here in the parent, and is stored from a file the parent writes itself.
	result, err := readPlanResult(workDir)
	if err != nil || result == nil || len(result.PlanFileBytes) == 0 {
		return fmt.Errorf("the destroy plan finished but returned no saved plan file (stage result: %v)", err)
	}
	digest := verify.PlanSHA256(result.PlanFileBytes)
	tmpPlan := filepath.Join(os.TempDir(), fmt.Sprintf("destroy-plan-%s.out", job.ID))
	if err := utils.WriteSecretFile(tmpPlan, result.PlanFileBytes); err != nil {
		return fmt.Errorf("the destroy plan finished but its plan file could not be written for upload: %w", err)
	}
	uploadErr := w.api.UploadPlanArtifact(job.ID, tmpPlan)
	_ = os.Remove(tmpPlan)
	if uploadErr != nil {
		return fmt.Errorf("the destroy plan finished but its plan file could not be stored: %w", uploadErr)
	}
	fmt.Fprintf(stdout, "Destroy plan artifact uploaded to storage (digest %s).\n", shortDigest(digest))

	metadata := map[string]any{
		"plan_completed":   true,
		"destroy_plan":     true,
		"plan_file_key":    fmt.Sprintf("%s/tofu.plan.out", job.ID),
		"plan_file_sha256": digest,
		// No resource_changes key is how tofu reports a teardown of empty state.
		"plan_result": map[string]any{"resource_changes": destroyPlanChanges(result.PlanJSON["resource_changes"])},
	}

	// The plan result IS the plan job's output (the DESTROY that follows is bound to its digest), so
	// a post that did not land fails the job instead of reporting a SUCCESS with nothing recorded.
	if err := w.postMetadataWithRetry(job.ID, metadata); err != nil {
		return fmt.Errorf("the destroy plan finished but its result was not recorded: %w", err)
	}
	return nil
}

// destroyPlanChanges reduces a destroy plan's resource_changes to what a reviewer reads: each
// resource's identity and its actions. A teardown's `before` is the resource's whole current state —
// every attribute, sensitive ones included — and none of it is needed to say what will be removed, so
// none of it is copied into the persisted job metadata. The saved plan file, which the DESTROY
// applies, is stored as the plan artifact like an apply plan's.
func destroyPlanChanges(raw any) []any {
	list, ok := raw.([]any)
	if !ok {
		return []any{}
	}
	out := make([]any, 0, len(list))
	for _, el := range list {
		rc, ok := el.(map[string]any)
		if !ok {
			continue
		}
		kept := planChangeIdentity(rc)
		kept["change"] = map[string]any{"actions": planChangeActions(rc)}
		out = append(out, kept)
	}
	return out
}

func getSnapshotString(snapshot map[string]any, key string) string {
	if v, ok := snapshot[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// consoleOnlySnapshotKeys — keys the console writes onto a job's `config_snapshot` that
// types.ProjectConfig deliberately does NOT hold, keyed by the object path they appear at
// ("" is the snapshot root). Each row is a DECISION, not an accident: adding one requires a
// reason, because the alternative — the lenient decode this replaces — dropped console keys
// silently on every real deploy (#1962).
//
// The remedy for an unlisted key is almost always the OTHER one: give types.ProjectConfig the
// field. Only add a row here when the runner genuinely must not read the key.
var consoleOnlySnapshotKeys = map[string][]string{
	"": {
		// org_id — zero readers in either language. The runner's own Job struct (api.go) has no
		// OrgID field at all: tenancy travels on the `jobs.org_id` COLUMN, which the atomic claim
		// and the RLS policies use. Forensic only.
		"org_id",
		// slug — zero readers. It reached the snapshot through buildConfigSnapshot's `...project`
		// DB-row spread; the runner addresses a project by `id`, never by slug.
		"slug",
		// fabric_name — zero readers: `grep -rn "fabric_name\|FabricName" --include='*.go' .`
		// returns nothing. The per-Fabric tofu state is keyed on `fabric_id` (a UUID, regex
		// validated) and it is keyed in TYPESCRIPT — apps/console/lib/storage/tofu-state.ts,
		// `stateKeyForJob`, called by the state-token mint route. The runner never chooses the
		// state key. Go's only `fabric_id` use is TF_VAR_alethia_fabric_id on the BYO-IaC path.
		"fabric_name",
		// compat — the config-time compatibility report (#1218). Forensic only, by design: the
		// canvas re-runs the same pure engine client-side (apps/console/lib/compat/addon.ts) and
		// the apply gate re-evaluates independently in Go from the RESOLVED config
		// (packages/core/provisioner/deploy.go, `compat.Evaluate`). NOT to be confused with
		// `classification`, which IS a ProjectConfig field and IS consumed.
		"compat",
		// created_at / updated_at / estimated_monthly_cost — `projects` DB-row columns that the
		// old `...project` spread put on every production snapshot (they are absent from the
		// committed fixture only because its mocked row omits them). The console now emits an
		// explicit pick instead, so NEW snapshots do not carry them — but reconcile, drift, probe
		// and reap re-dispatch a STORED snapshot verbatim into a new job (lib/reconcile/reap.ts,
		// lib/drift/dispatch.ts, lib/probes/dispatch.ts), so a pre-pick snapshot keeps arriving
		// here indefinitely. Dropping these rows would fail those jobs.
		"created_at",
		"updated_at",
		"estimated_monthly_cost",
	},
	"cluster": {
		// cluster_endpoint — written by buildConfigSnapshot for the CONSOLE's day-2 surfaces. The
		// runner acquires kubeconfig from the provider by cluster NAME (ConfigureKubeconfig) and
		// reads an endpoint back out of `execution_metadata`, never off the snapshot.
		"cluster_endpoint",
	},
}

// legacyComponentBookkeepingKeys — the bookkeeping columns every `project_*` table carries.
// (Three tables have no `estimated_monthly_cost`; naming it for all ten is harmless, because
// trimming an absent key is a no-op, and it keeps this one list instead of ten near-copies.)
var legacyComponentBookkeepingKeys = []string{
	"id", "project_id", "environment_id",
	"status", "status_message", "estimated_monthly_cost",
	"created_at", "updated_at",
}

// legacyComponentRowKeys — per component list, the `project_*` DB-row columns that a PRE-#1974
// console spread into every element, keyed by the list's snapshot key.
//
// Until #1974 these ten lists were exempted from the check below wholesale (by a
// `dbRowSpreadSnapshotKeys` list), because `buildConfigSnapshot` spread whole DB rows (`...d`) into
// them, so every element was guaranteed to carry unknown keys. The console now emits an explicit
// pick — exactly the json tags of the matching struct in packages/core/types/project_config.go —
// so NEW snapshots carry none of these, and DisallowUnknownFields covers the component elements.
//
// The list survives for the same reason the root's `created_at`/`updated_at` row does: reconcile,
// drift, probe, reap and retry re-dispatch a STORED snapshot VERBATIM into a new job
// (apps/console/app/server/actions/reconcile.ts, canvas-jobs.ts, jobs.ts), so every project that
// has ever deployed has a pre-pick snapshot that keeps arriving here indefinitely. Dropping these
// would fail those jobs on the first drift run after this ships — an outage, not a migration.
//
// It is deliberately a CLOSED list of columns that existed at the time of the pick, not a blanket
// exemption: a NEW `project_*` column reaching the snapshot still fails here, which is the whole
// point of closing the spread.
var legacyComponentRowKeys = map[string][]string{
	// Write-back columns (filled by finalizeDeployment AFTER a deploy) and the Hetzner-only size
	// knobs, which reach the runner through `addons[]` rather than the component array.
	"databases": {"storage_gb", "replicas", "endpoint", "reader_endpoint", "provider_outputs"},
	"caches":    {"storage_gb", "endpoint", "reader_endpoint"},
	"queues":    {"storage_gb", "endpoint", "provider_outputs"},
	"topics":    {},
	// provider_config here has no producer AND no consumer (nosql does not route through
	// mergeProviderConfig).
	"nosql_tables": {"provider_config"},
	"secrets":      {},
	// repository_url has no writer anywhere: the runner resolves registry URLs from the tofu
	// output map at BUILD time.
	"container_registries": {"repository_url"},
	"helm_registries":      {},
	"storage_buckets":      {},
	"services":             {},
}

// assertNoUnknownSnapshotKeys fails when the console's config_snapshot carries a key that
// types.ProjectConfig has no field for and consoleOnlySnapshotKeys does not name. It strips the
// allowlisted paths from a COPY of the snapshot and then strict-decodes what is left, so the
// allowlist stays a written decision rather than an unstructured decoder error.
//
// Only "unknown field" is reported here; a type mismatch is left to the real decode below, which
// has always surfaced it, so this check adds exactly one new failure mode and no others.
func assertNoUnknownSnapshotKeys(snapshot map[string]any) error {
	checked := make(map[string]any, len(snapshot))
	for k, v := range snapshot {
		checked[k] = v
	}
	for path, keys := range consoleOnlySnapshotKeys {
		if path == "" {
			for _, k := range keys {
				delete(checked, k)
			}
			continue
		}
		nested, ok := checked[path].(map[string]any)
		if !ok {
			continue
		}
		trimmed := make(map[string]any, len(nested))
		for k, v := range nested {
			trimmed[k] = v
		}
		for _, k := range keys {
			delete(trimmed, k)
		}
		checked[path] = trimmed
	}
	// Component lists: trim the legacy DB-row columns off a COPY of each element, so a
	// re-dispatched pre-pick snapshot still decodes while a NEW unmodelled column still fails.
	for path, extra := range legacyComponentRowKeys {
		list, ok := checked[path].([]any)
		if !ok {
			continue
		}
		trimmedList := make([]any, len(list))
		for i, el := range list {
			row, ok := el.(map[string]any)
			if !ok {
				trimmedList[i] = el
				continue
			}
			trimmedRow := make(map[string]any, len(row))
			for k, v := range row {
				trimmedRow[k] = v
			}
			for _, k := range legacyComponentBookkeepingKeys {
				delete(trimmedRow, k)
			}
			for _, k := range extra {
				delete(trimmedRow, k)
			}
			trimmedList[i] = trimmedRow
		}
		checked[path] = trimmedList
	}

	data, err := json.Marshal(checked)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var probe types.ProjectConfig
	if err := dec.Decode(&probe); err != nil && strings.Contains(err.Error(), "unknown field") {
		return fmt.Errorf(
			"config_snapshot carries a key the runner contract does not model (%s). Either add the "+
				"field to types.ProjectConfig (packages/core/types/project_config.go), or — if the "+
				"runner genuinely must not read it — record it in consoleOnlySnapshotKeys "+
				"(apps/runner/internal/agent/runner.go) with the reason it stays console-only",
			err,
		)
	}
	return nil
}

// snapshotToProjectConfig decodes a job's frozen console `config_snapshot` into the runner's
// ProjectConfig contract, failing closed on any key the console writes that the contract has no
// field for and consoleOnlySnapshotKeys does not name (#1962).
func snapshotToProjectConfig(snapshot map[string]any) (*types.ProjectConfig, error) {
	if err := assertNoUnknownSnapshotKeys(snapshot); err != nil {
		return nil, err
	}

	data, err := json.Marshal(snapshot)
	if err != nil {
		return nil, err
	}

	var vc types.ProjectConfig
	if err := json.Unmarshal(data, &vc); err != nil {
		return nil, err
	}

	return &vc, nil
}

// bindCloudAccount sets the account a job deploys into from the connection: the account/project/
// subscription id (or, for a runner with no stored identity, the ambient one), and for a
// resource-group-scoped Azure connection the one resource group its role reaches. The resource group
// comes from the connection — a design cannot name it. A runner with NO stored identity authenticates
// from its operator's own environment, and takes the group from there too
// (ALETHIA_AZURE_RESOURCE_GROUP, beside ARM_SUBSCRIPTION_ID): the operator scoped that credential, so
// the operator names its group. That is how the e2e leg runs as a group-scoped identity.
func bindCloudAccount(vc *types.ProjectConfig, identity *CloudIdentity, provider string) {
	if identity != nil {
		vc.CloudAccountID = resolveAccountID(identity)
		if identity.Provider == "azure" {
			vc.CloudResourceGroup = strings.TrimSpace(identity.ResourceGroup)
		}
	} else if provider == "azure" {
		vc.CloudResourceGroup = strings.TrimSpace(os.Getenv("ALETHIA_AZURE_RESOURCE_GROUP"))
	}
	if vc.CloudAccountID == "" {
		vc.CloudAccountID = resolveAmbientAccountID(provider)
	}
}

// resolveAccountID returns the provider-specific account identifier for an identity, or "" when
// the identity is nil (all current callers guard nil, but the guard keeps the helper safe for any
// future caller — #989).
func resolveAccountID(identity *CloudIdentity) string {
	if identity == nil {
		return ""
	}
	switch identity.Provider {
	case "gcp":
		return identity.ProjectID
	case "azure":
		return identity.SubscriptionID
	default:
		return identity.AccountID
	}
}

// resolveAmbientAccountID derives the provider account identifier from the ambient environment
// for a self-operator runner that has NO stored CloudIdentity (identity == nil) — a registered
// BYO runner authenticating from ambient cloud credentials, and the T2 real-cloud harness. It
// mirrors the ambient-CREDENTIAL path those same runners already use (AWS_*, GOOGLE_APPLICATION_
// CREDENTIALS, ARM_*): the account identifier is read from the well-known SDK/tooling env vars.
// Without it, ProviderTfvars emits an empty account/project/subscription, which breaks GCP (an
// empty project_id fails every module) and AWS account-scoped ARNs (IRSA, ECR, RDS-IAM, the
// DynamoDB assume-role). Returns "" when nothing is set, preserving prior behavior for callers
// that legitimately have no account (e.g. hetzner, which is account-less at the tofu layer).
func resolveAmbientAccountID(provider string) string {
	switch provider {
	case "gcp":
		for _, k := range []string{"GOOGLE_PROJECT", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT"} {
			if v := strings.TrimSpace(os.Getenv(k)); v != "" {
				return v
			}
		}
	case "azure":
		return strings.TrimSpace(os.Getenv("ARM_SUBSCRIPTION_ID"))
	case "aws":
		return strings.TrimSpace(os.Getenv("AWS_ACCOUNT_ID"))
	}
	return ""
}

// deployPhaseFile is the path RunDeployV2 writes the provisioning phase to (under the
// per-job workdir, so it survives the container-sandbox boundary). Kept in one place so
// the writer (stage.go → DeployParams.PhaseFile) and reader agree.
func deployPhaseFile(workDir string) string {
	return filepath.Join(workDir, "phase")
}

// applyPhasePollInterval is how often watchApplyStart reads the phase marker. A var so tests can
// shorten it. It bounds how far into `tofu apply` the console learns the apply started, and how far
// an unowned apply gets before it is stopped.
var applyPhasePollInterval = time.Second

// applyStartWatch is a running watchApplyStart. wait blocks until the watcher has exited and returns
// the ownership refusal it hit (wrapping ErrJobNotOwned), or nil.
type applyStartWatch struct {
	done chan struct{}
	lost error
}

// wait blocks until the watcher exits and reports whether it lost ownership of the job.
func (a *applyStartWatch) wait() error {
	<-a.done
	return a.lost
}

// watchApplyStart polls the deploy's phase marker and, the first time it reads "apply" (or
// "applied", when the apply was quicker than one poll), posts `apply_started_at` into the job's
// execution_metadata. That key is the console's ONLY evidence that the apply started:
// recover_stale_jobs refuses to requeue a job carrying it and fails it for reconciliation instead,
// because a requeue would run the apply a second time (#5162). A transient post failure is retried on
// the next tick. A REFUSAL (ErrJobNotOwned) means the job was requeued before the apply began and
// will be run by whoever claims it next, so the watcher records it and calls stop, which cancels the
// stage: letting this apply continue unowned would race that one. The watcher exits when ctx ends.
func (w *Runner) watchApplyStart(ctx context.Context, stop context.CancelFunc, jobID, workDir string, stderr *JobLogger) *applyStartWatch {
	a := &applyStartWatch{done: make(chan struct{})}
	go func() {
		defer close(a.done)
		t := time.NewTicker(applyPhasePollInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			if phase := readDeployPhase(workDir); phase != "apply" && phase != "applied" {
				continue
			}
			err := w.api.UpdateJobStatus(jobID, "PROCESSING", "", map[string]any{
				"apply_started_at": time.Now().UTC().Format(time.RFC3339),
			})
			if err == nil {
				return
			}
			if errors.Is(err, ErrJobNotOwned) {
				a.lost = err
				stop()
				return
			}
			fmt.Fprintf(stderr, "Warning: could not record that the apply started (will retry): %v\n", err)
		}
	}()
	return a
}

// shouldMarkOrphanRisk decides whether a mid-flight deploy interruption may have left orphaned
// cloud resources (state-mutating `tofu apply` had started but its state was never persisted).
// It is fail-safe: it flags orphan risk on ANY interruption at/after the apply phase, whether
// the interruption was an explicit user cancel (wasCancelled) or a non-cancel context
// cancellation (ctxErr != nil — the 2h jobCtx deadline or a shutdown-drain SIGTERM cancelling
// the root ctx). A pre-apply interruption (phase != "apply") never mutated cloud state, so it is
// not flagged.
//
// CORRECTION (issue #526). This comment used to end: "A plain apply failure leaves the context live
// (ctxErr == nil) and is NOT a cancel, so it stays unflagged — normal failures do not over-alert."
// The instinct was right but the conclusion was WRONG: a plain apply FAILURE can orphan a resource
// too. Clouds accept a create and then fail it asynchronously (capacity/quota/policy), so the
// resource exists while tofu never records it — and the environment is then PERMANENTLY WEDGED,
// every later apply dying with `already exists ... needs to be imported`. Reproduced on real Azure.
//
// The fix is NOT to flag every failure (that really would over-alert). It is to flag on POSITIVE
// EVIDENCE, which provisioner.ClassifyApplyError extracts from the provider's own error text and
// carries in a *provisioner.ApplyOrphanError. So a failed apply is now flagged iff it arrived with
// that evidence — see applyOrphanFinding below. An ordinary failure (validation, a quota rejection
// BEFORE create) still carries none, and is still not flagged.
func shouldMarkOrphanRisk(phase string, wasCancelled bool, ctxErr error) bool {
	if phase != "apply" {
		return false
	}
	return wasCancelled || ctxErr != nil
}

// failureClassKey and failureHintKey name a failed job's class and the user's next step in
// execution_metadata. A cloud-capacity failure (#9543), a cloud account not set up for a service or
// blocked at account level (restricted, or at a quota), and a refused cloud permission set them.
const (
	failureClassKey = "failure_class"
	failureHintKey  = "failure_hint"
)

// withCapacityFailure adds the cloud-capacity class to a failed job's metadata when execErr is a
// deploy that failed because the cloud had no capacity for the requested size (#9543), so the
// console and the e2e nightly can tell "the region is full" from a product failure without parsing
// prose. It keeps whatever the orphan and plan-binding branches already recorded: a capacity failure
// can also have left a resource behind. The error crosses the container sandbox as text, which
// provisioner.CapacityFailureOf reads.
func withCapacityFailure(meta map[string]any, execErr error) map[string]any {
	f, ok := provisioner.CapacityFailureOf(execErr)
	if !ok {
		return meta
	}
	if meta == nil {
		meta = map[string]any{}
	}
	meta[failureClassKey] = provisioner.CapacityFailureClass
	meta[failureHintKey] = f.Hint()
	return meta
}

// withAccountSetupFailure adds the cloud-account-setup class to a failed job's metadata when execErr is
// a deploy refused because the ACCOUNT was never set up for a service the template uses — an Alibaba
// account without ACK activated (ErrorNotEnabled) or without ACK's service roles
// (provisioner.ClassifyAccountSetupError) — or one an account-level block refused: a region or size
// the subscription may not use, an account held by risk control (cloud_account_restricted), a quota or
// resource limit (cloud_quota) — so the job page says what to set up or whom to ask instead of showing
// the SDK error. Widening the connected role would not fix any of them, which is why it is decided
// before the permission class. A class another branch already recorded wins.
func withAccountSetupFailure(meta map[string]any, execErr error) map[string]any {
	if _, classed := meta[failureClassKey]; classed {
		return meta
	}
	f, ok := provisioner.AccountSetupFailureOf(execErr)
	if !ok {
		return meta
	}
	if meta == nil {
		meta = map[string]any{}
	}
	meta[failureClassKey] = f.Class
	meta[failureHintKey] = f.Hint()
	return meta
}

// withPermissionFailure adds the cloud-permission class to a failed job's metadata when execErr is a
// failure on an action the connected cloud identity was refused (provisioner.ClassifyPermissionError),
// so the job page can say "the connected role is missing iam:TagPolicy" instead of showing forty
// copies of the provider's error. A class another branch already recorded wins: a capacity failure
// is the more specific diagnosis, and it is decided from what the provisioner concluded.
func withPermissionFailure(meta map[string]any, execErr error) map[string]any {
	if _, classed := meta[failureClassKey]; classed {
		return meta
	}
	f, ok := provisioner.PermissionFailureOf(execErr)
	if !ok {
		return meta
	}
	if meta == nil {
		meta = map[string]any{}
	}
	meta[failureClassKey] = provisioner.PermissionFailureClass
	meta[failureHintKey] = f.Hint()
	return meta
}

// applyOrphanFinding returns the orphan evidence a failed DEPLOY carried, if any.
//
// The deploy path wraps an apply failure in *provisioner.ApplyOrphanError ONLY when it has positive
// evidence that a cloud resource was left outside tofu state (issue #526). Lifting it here via
// errors.As — rather than re-parsing the error text at this layer — keeps the classification in one
// place and lets the terminal metadata name the exact resource, its cloud id and its tofu address,
// so the operator gets a diagnosis and an importable pair instead of an inscrutable failure.
func applyOrphanFinding(err error) (provisioner.OrphanFinding, bool) {
	var oe *provisioner.ApplyOrphanError
	if errors.As(err, &oe) {
		return oe.Finding, true
	}
	return provisioner.OrphanFinding{}, false
}

// readDeployPhase returns the provisioning phase RunDeployV2 recorded ("apply" once the
// state-mutating apply started), or "" if none was written (pre-apply, or a non-deploy stage).
func readDeployPhase(workDir string) string {
	b, err := os.ReadFile(deployPhaseFile(workDir))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func sleepCtx(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

// byoManagedGate is the E0 isolation boundary for bring-your-own IaC on a MANAGED-operator
// runner. BYO PLAN/DEPLOY/DESTROY/DETECT_DRIFT execute UNTRUSTED customer OpenTofu — an RCE
// surface: provider plugins run at init/validate/plan, and `local-exec`/`remote-exec`
// provisioners + `external` data sources run arbitrary commands. A managed runner federates
// into customer clouds AND sits in the platform account, so that untrusted code must NEVER
// run outside an egress-enforced container sandbox — otherwise it reaches 169.254.169.254
// and recovers the fleet's storage master key + bootstrap token (the metadata firehose).
//
// The gate has two separable halves:
//   - the "is this untrusted BYO?" decision (a non-nil IacSource) lives HERE, and
//   - the "managed requires an egress-enforced container" enforcement lives in
//     requireManagedContainerSandbox, so the SAME enforcement can be applied by callers
//     whose job is untrusted-BYO by definition and carries no ProjectConfig (IAC_SCAN).
//
// SELF operators run BYO IaC in the customer's OWN cloud with their own creds — their risk
// boundary — so they are always allowed. A nil IacSource (trusted Alethia templates) is
// unaffected. When the gate PASSES, the untrusted work still runs THROUGH the container
// sandbox (the deploy/plan/destroy/drift paths all call w.sandbox.Run) — the gate guarantees
// that backend is the active one, so managed BYO IaC can never execute outside the container.
func (w *Runner) byoManagedGate(vc *types.ProjectConfig, kind string) error {
	if vc == nil || vc.IacSource == nil {
		return nil // trusted (non-BYO) template path — unaffected
	}
	return w.requireManagedContainerSandbox(kind)
}

// requireManagedContainerSandbox is the enforcement half of the E0 boundary: it refuses to
// run untrusted BYO work unless the runner is an explicit SELF operator OR the egress-enforced
// container sandbox is active with managed-enforcement on. It presumes the caller has already
// established the work is untrusted BYO — byoManagedGate calls it only when IacSource != nil,
// and executeIacScan calls it UNCONDITIONALLY (an IAC_SCAN is untrusted BYO by definition).
//
// It is FAIL-CLOSED. Work is allowed ONLY when either:
//   - w.config.Operator == "self" — the customer's OWN cloud + creds are their risk boundary; OR
//   - all of: the active backend is the Container backend (ALETHIA_SANDBOX_BACKEND=container),
//     that backend confirms egress enforcement (EgressEnforced, from
//     ALETHIA_SANDBOX_EGRESS_ENFORCED=1 — default-deny net + IMDS block + squid allowlist), AND
//     ALETHIA_SANDBOX_ENFORCE_MANAGED=1 (the post-canary managed-enforcement flip, which the
//     maintainer sets fleet-wide AFTER the real-VM 3b canary; see memory e0-isolation-runtime).
//
// Crucially only an EXPLICIT "self" operator takes the allow path — an empty/miscased/unknown
// operator string ("", "Managed", typo) is treated as managed-strict and MUST pass through the
// container requirement, so a mis-set operator can never fail OPEN into unsandboxed execution.
func (w *Runner) requireManagedContainerSandbox(kind string) error {
	if w.config.Operator == "self" {
		return nil // self operator: customer's own cloud + creds = their risk boundary
	}
	c, ok := w.sandbox.(sandbox.Container)
	if ok && c.EgressEnforced && envTrue("ALETHIA_SANDBOX_ENFORCE_MANAGED") {
		return nil // egress-enforced container sandbox is active + managed-enforcement on
	}
	return fmt.Errorf(
		"refusing to run bring-your-own IaC %s on a managed runner without the egress-enforced container sandbox: "+
			"this executes untrusted customer OpenTofu (provider plugins + provisioners run arbitrary code) and is only "+
			"permitted inside the E0 isolation boundary — set ALETHIA_SANDBOX_BACKEND=container, "+
			"ALETHIA_SANDBOX_EGRESS_ENFORCED=1 and ALETHIA_SANDBOX_ENFORCE_MANAGED=1 on the managed fleet (post 3b canary)",
		kind)
}

// envTrue reports whether an env var is set to a truthy value (1/true/yes/on).
func envTrue(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}
