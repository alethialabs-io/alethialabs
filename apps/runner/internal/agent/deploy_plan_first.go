// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"fmt"
	"io"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// plannedApplyFileName is where planBeforeApply saves the plan the apply stage then applies.
const plannedApplyFileName = "plan-apply.out"

// stageRunsOutOfProcess reports whether sb runs a stage outside the runner process. Only such a
// stage returns its receipt unsigned (the signing key stays in the runner), so only then does the
// runner need a plan hash of its own to sign against.
func stageRunsOutOfProcess(sb sandbox.Sandbox) bool {
	switch sb.(type) {
	case sandbox.Passthrough, *sandbox.Passthrough:
		return false
	}
	return true
}

// planBeforeApply runs a plan-only stage for a deploy that names no reviewed plan, saves the plan
// file it returns into workDir, and returns that file's path with the SHA-256 the runner computed
// over it. The apply stage then applies exactly that file, so the runner holds the hash of the plan
// it handed in rather than taking one from the stage that applied it.
//
// It is used for an untrusted module run out of process, the one case where the runner signs a
// receipt it did not build. A plan stage that fails, or returns no plan file, fails the deploy before
// anything is applied.
func (w *Runner) planBeforeApply(ctx context.Context, jobID string, vc *types.ProjectConfig, provider, workDir string,
	sec stageSecrets, state *cloud.HTTPBackendConfig, infracostToken string,
	override *verify.Override, compatOverride *compat.Override, stdout, stderr *JobLogger) (string, string, error) {
	payload := buildDeployPayload(vc, provider, true, "",
		filepath.Join(resolveProjectTemplatesDir(), provider), resolveCategoriesTemplatesDir(),
		infracostToken, override, compatOverride, w.config.AlethiaURL, jobID)
	stage, err := newStage(sandbox.StagePlan, payload)
	if err != nil {
		return "", "", err
	}
	fmt.Fprintln(stdout, "Planning the module first, so the apply runs a plan this runner has hashed...")
	if err := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: "plan", JobID: jobID, Provider: provider, WorkDir: workDir, Stage: stage,
		Trusted: false,
		Egress:  w.jobEgressPolicy(ctx, egressInput{Provider: provider, Config: vc, Trusted: false, State: state}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runDeployStage(ctx, payload, sec, workDir, stdout, stderr)
	}); err != nil {
		return "", "", err
	}
	return savePlannedApply(workDir, stdout)
}

// savePlannedApply reads the plan file a plan-only stage returned, writes it to workDir for the apply
// stage, and returns its path and the SHA-256 computed here over those bytes.
func savePlannedApply(workDir string, stdout io.Writer) (string, string, error) {
	result, err := readPlanResult(workDir)
	if err != nil {
		return "", "", fmt.Errorf("read the plan stage's result: %w", err)
	}
	if result == nil || len(result.PlanFileBytes) == 0 {
		return "", "", fmt.Errorf("the plan stage returned no plan file, so there is no plan to apply")
	}
	path := filepath.Join(workDir, plannedApplyFileName)
	if err := utils.WriteSecretFile(path, result.PlanFileBytes); err != nil {
		return "", "", fmt.Errorf("save the plan for the apply: %w", err)
	}
	digest := verify.PlanSHA256(result.PlanFileBytes)
	fmt.Fprintf(stdout, "Applying the plan just made (digest %s).\n", shortDigest(digest))
	return path, digest, nil
}
