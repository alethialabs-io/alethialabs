// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
)

// TestAnalyzeRepo_HandsTheCloneToTheSandbox pins that ANALYZE_REPO runs its clone and scan as an
// analyze_repo stage, with the git token on Spec.Secrets (the only channel into a job container),
// marked trusted because nothing from the repository runs.
func TestAnalyzeRepo_HandsTheCloneToTheSandbox(t *testing.T) {
	api := newCovRunAPI()
	api.gitTokenFn = func(string, string) (string, error) { return "tok-analyze", nil }
	w := NewWithAPI(Config{Operator: "self"}, api)
	sb := &covRunSandbox{}
	w.sandbox = sb
	stdout := NewJobLogger(api, "j-analyze", "STDOUT")
	stderr := NewJobLogger(api, "j-analyze", "STDERR")
	defer stdout.Close()
	defer stderr.Close()

	job := &Job{ID: "j-analyze", JobType: "ANALYZE_REPO", ConfigSnapshot: map[string]any{"repo_url": tokUnreachable}}
	// The stub sandbox writes no result, so the handler fails reading it back; the spec is the point.
	_ = w.executeAnalyzeRepo(t.Context(), job, stdout, stderr)

	if sb.runs() != 1 {
		t.Fatalf("want one sandbox run, got %d", sb.runs())
	}
	spec := sb.specs[0]
	if spec.Stage == nil || spec.Stage.Kind != sandbox.StageAnalyzeRepo {
		t.Fatalf("stage = %+v, want an analyze_repo stage", spec.Stage)
	}
	if !spec.Trusted {
		t.Error("a clone-and-parse stage runs no repository code and must be marked trusted")
	}
	if got := childSecrets(t, spec).GitToken; got != "tok-analyze" {
		t.Errorf("git token on Spec.Secrets = %q, want the minted one", got)
	}
}

// TestRunnerLifecycle_HandsTofuToTheSandbox pins the runner-lifecycle stage: OpenTofu over the
// runner template runs through the sandbox with the state token on Spec.Secrets, and an apply's
// outputs come back from result.json.
func TestRunnerLifecycle_HandsTofuToTheSandbox(t *testing.T) {
	api := newCovRunAPI()
	w := NewWithAPI(Config{Operator: "self"}, api)
	sb := &covRunSandbox{onRun: func(spec sandbox.Spec) error {
		return os.WriteFile(filepath.Join(spec.WorkDir, "result.json"),
			[]byte(`{"tofu_outputs":{"service_arn":{"value":"arn:x"}}}`), 0o600)
	}}
	w.sandbox = sb
	stdout := NewJobLogger(api, "j-rl", "STDOUT")
	stderr := NewJobLogger(api, "j-rl", "STDERR")
	defer stdout.Close()
	defer stderr.Close()

	root := t.TempDir()
	outputs, err := w.runRunnerLifecycle(context.Background(), "j-rl", "aws", root, stageRunnerLifecyclePayload{
		Mode: runnerLifecycleApply, TofuDir: filepath.Join(root, "work"), IacVersion: "1.9.0",
	}, "state-tok", stdout, stderr)
	if err != nil {
		t.Fatalf("runRunnerLifecycle: %v", err)
	}
	spec := sb.specs[0]
	if spec.Stage == nil || spec.Stage.Kind != sandbox.StageRunnerLifecycle || spec.WorkDir != root || !spec.Trusted {
		t.Fatalf("spec = %+v, want a trusted runner_lifecycle stage over the job root", spec)
	}
	if got := childSecrets(t, spec).StateToken; got != "state-tok" {
		t.Errorf("state token on Spec.Secrets = %q", got)
	}
	if _, ok := outputs["service_arn"]; !ok {
		t.Errorf("apply outputs not read back from result.json: %v", outputs)
	}

	// A destroy reads no outputs back.
	if out, err := w.runRunnerLifecycle(context.Background(), "j-rl", "aws", root, stageRunnerLifecyclePayload{Mode: runnerLifecycleDestroy}, "s", stdout, stderr); err != nil || out != nil {
		t.Errorf("destroy = %v, %v; want no outputs and no error", out, err)
	}
}

// TestRunnerLifecycleStage_RefusesAnUnknownMode pins that the stage never guesses a mode.
func TestRunnerLifecycleStage_RefusesAnUnknownMode(t *testing.T) {
	dir := t.TempDir()
	err := runRunnerLifecycleStage(context.Background(), stageRunnerLifecyclePayload{Mode: "import"}, stageSecrets{}, dir, os.Stdout, os.Stderr)
	if err == nil {
		t.Fatal("an unknown mode must fail")
	}
}
