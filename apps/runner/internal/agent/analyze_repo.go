// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"os"

	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// executeAnalyzeRepo clones the target repo and produces a STATIC RepoDigest (no
// repo code is executed — clone + walk + parse only) which the console feeds to the
// model to infer a Project. The digest is written to execution_metadata.repo_digest.
func (w *Runner) executeAnalyzeRepo(ctx context.Context, job *Job, stdout, stderr *JobLogger) error {
	repoURL, _ := job.ConfigSnapshot["repo_url"].(string)
	if repoURL == "" {
		return fmt.Errorf("config_snapshot missing repo_url")
	}
	ref, _ := job.ConfigSnapshot["ref"].(string)

	fmt.Fprintf(stdout, "Analyzing the repository on host %s\n", provisioner.RepoHostForLog(repoURL))

	// The runner validates the repository URL itself, whatever enqueued the job: https only, no
	// credentials in the URL, a public host (git.ValidateRepoURL; operators allow internal Git hosts
	// with ALETHIA_GIT_ALLOWED_HOSTS). It runs before the token request so a URL that will not be
	// cloned never has a token fetched for it; Clone checks it again before it connects.
	if err := git.ValidateRepoURL(ctx, repoURL, git.RepoURLOptions{}); err != nil {
		return err
	}

	fetched := w.fetchRepoToken(job.ID, repoURL, stderr)
	if fetched.Token == "" {
		fmt.Fprintln(stderr, "No git token; attempting public clone.")
	}

	// The clone and the scan read a repository the tenant controls, so they run through the
	// sandbox seam: in a job container on a hosted runner, with the token on that container's env.
	workDir, err := newJobWorkDir(job.ID)
	if err != nil {
		return fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(workDir)
	payload := stageAnalyzeRepoPayload{
		RepoURL: repoURL, Ref: ref, GitProvider: fetched.Provider,
		GitAllowedHosts: os.Getenv(git.AllowedHostsEnv),
	}
	stage, err := newStage(sandbox.StageAnalyzeRepo, payload)
	if err != nil {
		return err
	}
	sec := stageSecrets{GitToken: fetched.Token}
	if err := w.sandbox.Run(ctx, sandbox.Spec{
		Kind: string(sandbox.StageAnalyzeRepo), JobID: job.ID, WorkDir: workDir, Stage: stage,
		// Clone and parse only: no repository code runs.
		Trusted: true,
		Egress:  w.jobEgressPolicy(ctx, egressInput{RepoURLs: []string{repoURL}}),
		Secrets: sec.specSecrets(),
		Stdout:  stdout, Stderr: stderr,
		Warn: func(s string) { fmt.Fprintln(stdout, "[sandbox] "+s) },
	}, func(ctx context.Context) error {
		return runAnalyzeRepoStage(ctx, payload, sec, workDir, stdout)
	}); err != nil {
		return err
	}
	res, err := readStageResult(workDir)
	if err != nil {
		return fmt.Errorf("read the analysis result: %w", err)
	}
	var digest types.RepoDigest
	if err := json.Unmarshal(res.RepoDigest, &digest); err != nil {
		return fmt.Errorf("decode digest: %w", err)
	}

	// JSON round-trip → map[string]any for execution_metadata.
	b, err := json.Marshal(digest)
	if err != nil {
		return fmt.Errorf("marshal digest: %w", err)
	}
	var digestMap map[string]any
	if err := json.Unmarshal(b, &digestMap); err != nil {
		return fmt.Errorf("decode digest: %w", err)
	}
	if err := w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{
		"repo_digest": digestMap,
	}); err != nil {
		return fmt.Errorf("persist digest: %w", err)
	}

	fmt.Fprintln(stdout, "Repository analysis complete.")
	return nil
}
