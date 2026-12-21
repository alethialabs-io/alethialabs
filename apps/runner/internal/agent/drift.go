// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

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

	// Drift runs OpenTofu over the environment's state with its providers, for a BYO module and for
	// Alethia's bundled templates alike, so both run through the sandbox seam: in a job container on
	// a hosted runner. A BYO module is untrusted (the gate above holds it to the egress-enforced
	// container on a managed runner); InspectCluster is skipped for it, because a customer's
	// arbitrary module has no Alethia-managed ArgoCD/add-on surface to inspect.
	bundled := vc.IacSource == nil
	var gitToken string
	templatesDir, categoriesDir := "", ""
	if bundled {
		templatesDir, categoriesDir = filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir()
	} else {
		// Drift clones only the BYO module, so its token is requested for that repo by name. The
		// snapshot's git_access_token is not read (see deployGitTokens).
		fetched := w.fetchRepoToken(job.ID, vc.IacSource.RepoURL, stderr)
		gitToken = fetched.Token
		if fetched.Provider != "" {
			vc.GitProviders = map[string]string{vc.IacSource.RepoURL: fetched.Provider}
		}
	}
	workDir, werr := newJobWorkDir(job.ID)
	if werr != nil {
		return fmt.Errorf("create workdir: %w", werr)
	}
	defer os.RemoveAll(workDir)

	payload := buildDriftPayload(vc, provider, templatesDir, categoriesDir, w.config.AlethiaURL, job.ID)
	payload.Bundled = bundled
	payload.ConnectorCredentials = vc.ConnectorCredentials
	stage, serr := newStage(sandbox.StageDrift, payload)
	if serr != nil {
		return serr
	}
	sec := stageSecrets{GitToken: gitToken, StateToken: stateBackend.Token}
	if rerr := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: "drift", JobID: job.ID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: bundledTemplatesOnly(vc),
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: bundledTemplatesOnly(vc), State: stateBackend}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDriftStage(ctx, payload, sec, workDir, stdout, stderr)
	}); rerr != nil {
		return rerr
	}

	res, rerr := readStageResult(workDir)
	if rerr != nil {
		fmt.Fprintf(stderr, "Warning: could not read drift result: %v\n", rerr)
		return nil
	}
	metadata := map[string]any{}
	if len(res.DriftPosture) > 0 {
		var posture map[string]any
		if err := json.Unmarshal(res.DriftPosture, &posture); err != nil {
			fmt.Fprintf(stderr, "Warning: could not read drift posture: %v\n", err)
		} else {
			metadata["drift_posture"] = posture
		}
	}
	if len(res.DayTwo) > 0 {
		var dayTwo map[string]any
		if err := json.Unmarshal(res.DayTwo, &dayTwo); err != nil {
			fmt.Fprintf(stderr, "Warning: could not read the day-2 inspection: %v\n", err)
		}
		for k, v := range dayTwo {
			metadata[k] = v
		}
	}
	if len(metadata) > 0 {
		_ = w.api.UpdateJobStatus(job.ID, "PROCESSING", "", metadata)
	}
	return nil
}
