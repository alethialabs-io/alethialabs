// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/scanner"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// The sandbox stages of the job types that are not deploy, plan, destroy, drift or a scan: the
// repository analysis, the runner-lifecycle jobs that run OpenTofu over Alethia's runner templates,
// and the break-glass state import. Each touches input a tenant controls (a repository, the variables
// of a template, a state file), so each runs through the sandbox seam like every other job that
// does. Which job types run in the runner process instead, and why, is jobIsolation in
// job_isolation.go.

// stageAnalyzeRepoPayload reconstructs a repository analysis: clone at ref, then the static scan.
// The git token crosses on the stage's env (sandbox.EnvGitToken), never here.
type stageAnalyzeRepoPayload struct {
	RepoURL     string `json:"repo_url"`
	Ref         string `json:"ref,omitempty"`
	GitProvider string `json:"git_provider,omitempty"`
	// GitAllowedHosts is the runner's own ALETHIA_GIT_ALLOWED_HOSTS: an operator setting, not a job
	// input. It rides the payload because the stage's environment carries no ALETHIA_* setting.
	GitAllowedHosts string `json:"git_allowed_hosts,omitempty"`
}

// runAnalyzeRepoStage clones the repository into the workdir and writes its static digest to
// result.json. No repository code runs: clone, walk, parse.
func runAnalyzeRepoStage(ctx context.Context, p stageAnalyzeRepoPayload, sec stageSecrets, workDir string, stdout io.Writer) error {
	if p.GitAllowedHosts != "" {
		if err := os.Setenv(git.AllowedHostsEnv, p.GitAllowedHosts); err != nil {
			return writeStageResult(workDir, stageResult{}, fmt.Errorf("set %s: %w", git.AllowedHostsEnv, err))
		}
	}
	if err := git.ValidateRepoURL(ctx, p.RepoURL, git.RepoURLOptions{}); err != nil {
		return writeStageResult(workDir, stageResult{}, err)
	}
	dir := filepath.Join(workDir, "repo")
	var repo *git.GIT
	if sec.GitToken != "" {
		repo = git.NewGITWithToken(p.RepoURL, dir, false, sec.GitToken, p.GitProvider)
	} else {
		repo = git.NewGIT(p.RepoURL, dir, false)
	}
	fmt.Fprintln(stdout, "Cloning…")
	if err := repo.Clone(ctx, p.Ref, true); err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("clone failed: %w", err))
	}
	fmt.Fprintln(stdout, "Scanning files (static analysis; no code executed)…")
	digest, err := scanner.Scan(dir, p.RepoURL, p.Ref, func(m string) { fmt.Fprintln(stdout, m) })
	if err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("scan failed: %w", err))
	}
	b, err := json.Marshal(digest)
	if err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("marshal digest: %w", err))
	}
	_ = os.RemoveAll(dir)
	return writeStageResult(workDir, stageResult{RepoDigest: b}, nil)
}

// Runner-lifecycle stage modes.
const (
	runnerLifecycleApply   = "apply"
	runnerLifecycleDestroy = "destroy"
)

// stageRunnerLifecyclePayload reconstructs a DEPLOY_RUNNER / UPDATE_RUNNER (apply) or DESTROY_RUNNER
// (destroy) run over a runner template the parent copied into the workdir, with its variables and
// backend files already written there. The state token crosses on the stage's env.
type stageRunnerLifecyclePayload struct {
	Mode        string `json:"mode"`
	TofuDir     string `json:"tofu_dir"`
	VarFile     string `json:"var_file"`
	BackendFile string `json:"backend_file"`
	// IacVersion is the runner's ALETHIA_IAC_VERSION resolved in the parent (tofu.ResolvedIaCVersion),
	// so deploy and destroy run the same OpenTofu whichever side of the boundary they run on.
	IacVersion string `json:"iac_version"`
}

// runRunnerLifecycleStage runs init and apply (with a saved plan) or destroy over the runner
// template, and hands the apply's outputs back in result.json.
func runRunnerLifecycleStage(ctx context.Context, p stageRunnerLifecyclePayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	if p.Mode != runnerLifecycleApply && p.Mode != runnerLifecycleDestroy {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("unknown runner-lifecycle mode %q", p.Mode))
	}
	if sec.StateToken != "" {
		restore := (&cloud.HTTPBackendConfig{Token: sec.StateToken}).SetAuthEnv()
		defer restore()
	}
	tf, err := tofu.NewTofuCLI(ctx, p.IacVersion, p.TofuDir, stdout, stderr)
	if err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu setup failed: %w", err))
	}
	fmt.Fprintln(stdout, "Running tofu init...")
	if err := tf.InitWithBackendFile(ctx, p.BackendFile, false); err != nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu init failed: %w", err))
	}
	switch p.Mode {
	case runnerLifecycleDestroy:
		fmt.Fprintln(stdout, "Running tofu destroy...")
		if err := tf.Destroy(ctx, p.VarFile); err != nil {
			return writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu destroy failed: %w", err))
		}
		return writeStageResult(workDir, stageResult{}, nil)
	case runnerLifecycleApply:
		planFile := filepath.Join(p.TofuDir, "tofu.plan.out")
		fmt.Fprintln(stdout, "Running tofu plan...")
		if _, err := tf.Plan(ctx, p.VarFile, planFile); err != nil {
			return writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu plan failed: %w", err))
		}
		fmt.Fprintln(stdout, "Running tofu apply...")
		if err := tf.Apply(ctx, planFile); err != nil {
			return writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu apply failed: %w", err))
		}
		res := stageResult{}
		if outputs, err := tf.Output(ctx); err != nil {
			fmt.Fprintf(stderr, "Warning: could not read tofu outputs: %v\n", err)
		} else if len(outputs) > 0 {
			if b, err := json.Marshal(outputs); err == nil {
				res.TofuOutputs = b
			}
		}
		return writeStageResult(workDir, res, nil)
	}
	return writeStageResult(workDir, stageResult{}, fmt.Errorf("unknown runner-lifecycle mode %q", p.Mode))
}

// stageStateImportPayload reconstructs a break-glass state import: the destroy payload's project
// fields (the same workdir a teardown builds) plus the orphan pair to import.
type stageStateImportPayload struct {
	stageDestroyPayload
	Address string `json:"address"`
	CloudID string `json:"cloud_id"`
}

// runStateImportStage runs provisioner.RunStateImport against the per-job state proxy.
func runStateImportStage(ctx context.Context, p stageStateImportPayload, sec stageSecrets, workDir string, stdout, stderr io.Writer) error {
	vc := p.ProjectConfig
	if vc == nil {
		return writeStageResult(workDir, stageResult{}, fmt.Errorf("state import stage carries no project config"))
	}
	vc.CloudAccountID = p.CloudAccountID
	vc.ConnectorCredentials = p.ConnectorCredentials
	res, err := provisioner.RunStateImport(ctx, provisioner.ImportParams{
		ProjectConfig: vc,
		Provider:      p.Provider,
		TemplatesDir:  p.TemplatesDir,
		CategoriesDir: p.CategoriesDir,
		StateBackend:  &cloud.HTTPBackendConfig{ConsoleURL: p.StateConsoleURL, JobID: p.JobID, Token: sec.StateToken},
		Address:       p.Address,
		CloudID:       p.CloudID,
		Stdout:        stdout,
		Stderr:        stderr,
	})
	if err != nil {
		return writeStageResult(workDir, stageResult{}, err)
	}
	fmt.Fprintf(stdout,
		"STATE_SURGERY import complete: %s is now tracked in state (imported=%v). The environment is no longer wedged — the next plan/apply can manage this resource normally.\n",
		res.Address, res.Imported)
	return writeStageResult(workDir, stageResult{}, nil)
}

// readStageResult reads result.json from workDir after a stage and returns it parsed.
func readStageResult(workDir string) (stageResult, error) {
	var res stageResult
	b, err := readStageResultFile(workDir)
	if err != nil {
		return res, err
	}
	if err := json.Unmarshal(b, &res); err != nil {
		return res, fmt.Errorf("parse result.json: %w", err)
	}
	return res, nil
}
