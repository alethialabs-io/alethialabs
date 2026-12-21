// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
)

// executeDriftDetection handles a DETECT_DRIFT job: it runs `tofu plan
// -refresh-only` for the environment (cloud creds already activated in
// executeJob), computes a drift Posture, and stores it on
// execution_metadata.drift_posture. It mutates nothing in the cloud. Its cluster refresh
// (provisioner.InspectCluster) is not read-only: on a dedicated placement it requests deletion of
// keyless bootstrap hooks whose ArgoCD operation ended without running a delete policy (see
// packages/core/provisioner/bootstrap_reaper.go).
func (w *Runner) executeDriftDetection(ctx context.Context, job *Job, provider string, identity *CloudIdentity, stdout, stderr *JobLogger) error {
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
	if identity != nil {
		vc.CloudAccountID = resolveAccountID(identity)
	}
	if vc.CloudAccountID == "" {
		vc.CloudAccountID = resolveAmbientAccountID(provider)
	}

	// E0 boundary: BYO IaC drift executes untrusted customer tofu (a refresh-only plan
	// still runs provider plugins). Refuse on a managed runner without the egress-enforced
	// container sandbox. Fail-closed, before any work.
	if err := w.byoManagedGate(vc, "DETECT_DRIFT"); err != nil {
		return err
	}

	_ = w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{
		"phase": "drift_refresh", "progress": "Running refresh-only plan...",
	})

	stateBackend, err := w.stateBackend(job.ID)
	if err != nil {
		return err
	}

	// BYO IaC drift runs the customer's own untrusted module → route it through the sandbox
	// seam (like deploy/plan/destroy), so a managed runner with the container backend active
	// (which the gate above guarantees) executes it INSIDE the container, not in-process.
	// InspectCluster is skipped: a customer's arbitrary module has no Alethia-managed
	// ArgoCD/add-on surface to inspect, and its (sensitive) tofu outputs stay in the sandbox.
	if vc.IacSource != nil {
		// Drift clones only the BYO module, so its token is requested for that repo by name. The
		// snapshot's git_access_token is not read (see deployGitTokens).
		fetched := w.fetchRepoToken(job.ID, vc.IacSource.RepoURL, stderr)
		gitToken := fetched.Token
		if fetched.Provider != "" {
			vc.GitProviders = map[string]string{vc.IacSource.RepoURL: fetched.Provider}
		}
		workDir, werr := newJobWorkDir(job.ID)
		if werr != nil {
			return fmt.Errorf("create workdir: %w", werr)
		}
		defer os.RemoveAll(workDir)

		payload := buildDriftPayload(vc, provider, "", "", w.config.AlethiaURL, job.ID)
		stage, serr := newStage(sandbox.StageDrift, payload)
		if serr != nil {
			return serr
		}
		sec := stageSecrets{GitToken: gitToken, StateToken: stateBackend.Token}
		if rerr := w.sandbox.Run(ctx, sandbox.Spec{
			Kind: "drift", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
			Trusted: bundledTemplatesOnly(vc),
			Secrets: sec.specSecrets(),
			Stdout:  stdout, Stderr: stderr,
			Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
		}, func(ctx context.Context) error {
			return runDriftStage(ctx, payload, sec, workDir, stdout, stderr)
		}); rerr != nil {
			return rerr
		}

		posture, prerr := readDriftPosture(workDir)
		if prerr != nil {
			fmt.Fprintf(stderr, "Warning: could not read drift result: %v\n", prerr)
		}
		if posture != nil {
			_ = w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{"drift_posture": posture})
		}
		return nil
	}

	posture, outputs, err := provisioner.RunDriftDetection(ctx, provisioner.DriftParams{
		ProjectConfig: vc,
		Provider:      provider,
		TemplatesDir:  filepath.Join(resolveProjectTemplatesDir(), provider),
		CategoriesDir: resolveCategoriesTemplatesDir(),
		StateBackend:  stateBackend,
		Stdout:        stdout,
		Stderr:        stderr,
		// Maintainer ruling 2026-09-30: an AWS Load Balancer Controller security-group rule that
		// traces to a TargetGroupBinding existing in the cluster is kubernetes_owned, not drift.
		// Only the cluster can say whether the binding exists, so the aws drift job reads it (with
		// the same creds and kubeconfig path InspectCluster uses below). Nil for other providers.
		// Never for BYO IaC above: a customer module has no Alethia-managed cluster surface.
		ClusterEvidence: provisioner.ClusterEvidenceReader(vc, provider, stdout),
	})
	if err != nil {
		return err
	}

	// Day-2 continuous refresh (best-effort): while we have the cluster's creds, read the
	// live ArgoCD add-on health + Trivy security posture so the console's Add-ons page and
	// Evidence Security tab stay current between deploys. Posted alongside drift_posture in one
	// update so it rides the same persistence path (the status route reads all three on SUCCESS).
	// The drift run's workspace outputs feed kubeconfig acquisition (alibaba reads the sensitive
	// `kubeconfig` output; hetzner mints from the `talosconfig` output, because the stored certificate
	// expires — #5330) and stay strictly in-process — never posted to the console.
	metadata := map[string]any{"drift_posture": posture}
	addonStatus, security, gitops := provisioner.InspectCluster(ctx, vc, provider, outputs, mintFromTalosconfig, stdout, stderr)
	if len(addonStatus) > 0 {
		metadata["addon_status"] = addonStatus
	}
	if security != nil {
		metadata["security_report"] = security
	}
	// GitOps status (issue #574): day-2 refresh of the apps Application's revision +
	// per-service health, so the console's Deploy tab stays current between deploys.
	if gitops != nil {
		metadata["gitops_status"] = gitops
	}

	_ = w.api.UpdateJobStatus(job.ID, "PROCESSING", "", metadata)
	return nil
}
