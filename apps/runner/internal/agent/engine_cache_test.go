// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// TestEngineCacheStageKeyIsOneName holds the sandbox's stage key equal to the one the stage's
// ensureBinary reads: a drift between them would leave every sandboxed stage downloading on its own.
func TestEngineCacheStageKeyIsOneName(t *testing.T) {
	if sandbox.EnvEngineCacheDir != tofu.StageEngineCacheDirEnv {
		t.Fatalf("sandbox.EnvEngineCacheDir = %q, tofu.StageEngineCacheDirEnv = %q; want one name", sandbox.EnvEngineCacheDir, tofu.StageEngineCacheDirEnv)
	}
}

// TestWriteStageResult_CarriesTheEngineRequest: a stage that stopped for an engine it lacks writes
// the version where the container backend reads it, however deep the error is wrapped.
func TestWriteStageResult_CarriesTheEngineRequest(t *testing.T) {
	workDir := t.TempDir()
	stageErr := fmt.Errorf("tofu init failed: %w", fmt.Errorf("failed to ensure OpenTofu binary: %w", &tofu.EngineNeededError{Version: "1.12.13"}))
	if err := writeStageResult(workDir, stageResult{}, stageErr); err != stageErr {
		t.Fatalf("writeStageResult returned %v, want the stage error", err)
	}
	b, err := os.ReadFile(filepath.Join(workDir, "result.json"))
	if err != nil {
		t.Fatal(err)
	}
	var got stageResult
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got.EngineNeeded != "1.12.13" || got.Error == "" {
		t.Fatalf("result = %+v, want engine_needed 1.12.13 and the error text", got)
	}

	// Any other failure carries no request.
	if err := writeStageResult(workDir, stageResult{}, fmt.Errorf("tofu apply failed")); err == nil {
		t.Fatal("want the stage error back")
	}
	b, _ = os.ReadFile(filepath.Join(workDir, "result.json"))
	got = stageResult{}
	_ = json.Unmarshal(b, &got)
	if got.EngineNeeded != "" {
		t.Fatalf("engine_needed = %q on an ordinary failure, want empty", got.EngineNeeded)
	}
}

// TestSandboxEngineCache: the container backend gets the runner's own cache, as an absolute path,
// with the runner-side verifier.
func TestSandboxEngineCache(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(tofu.EngineCacheDirEnv, dir)
	e := sandboxEngineCache()
	if e == nil || e.Dir != dir || e.Ensure == nil {
		t.Fatalf("sandboxEngineCache = %+v, want Dir %q with Ensure set", e, dir)
	}

	t.Chdir(dir)
	t.Setenv(tofu.EngineCacheDirEnv, "rel/cache")
	if e := sandboxEngineCache(); e == nil || e.Dir != filepath.Join(dir, "rel", "cache") {
		t.Fatalf("sandboxEngineCache = %+v, want a relative setting made absolute", e)
	}
}
