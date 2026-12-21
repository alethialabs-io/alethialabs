// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// writeStagePlanResult writes a result.json carrying pr, the way a stage hands its result back.
func writeStagePlanResult(t *testing.T, dir string, pr *provisioner.PlanResult) {
	t.Helper()
	inner, err := json.Marshal(pr)
	if err != nil {
		t.Fatal(err)
	}
	outer, err := json.Marshal(map[string]json.RawMessage{"plan_result": inner})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "result.json"), outer, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestSavePlannedApply pins that the plan the apply stage receives is the file the plan stage
// returned, and that the digest is the runner's own hash of those bytes, whatever the stage's
// receipt claims.
func TestSavePlannedApply(t *testing.T) {
	dir := t.TempDir()
	plan := []byte("plan bytes")
	writeStagePlanResult(t, dir, &provisioner.PlanResult{
		PlanFileBytes: plan,
		VerifyReceipt: &verify.SignedReceipt{Receipt: verify.Receipt{PlanSHA256: "a claim"}, Algorithm: "none"},
	})
	path, digest, err := savePlannedApply(dir, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if digest != verify.PlanSHA256(plan) {
		t.Errorf("digest = %s, want the hash of the plan bytes", digest)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != string(plan) {
		t.Fatalf("saved plan = %q, %v; want the plan bytes", got, err)
	}

	empty := t.TempDir()
	writeStagePlanResult(t, empty, &provisioner.PlanResult{})
	if _, _, err := savePlannedApply(empty, io.Discard); err == nil {
		t.Error("a plan stage that returned no plan file must fail the deploy")
	}
	if _, _, err := savePlannedApply(t.TempDir(), io.Discard); err == nil {
		t.Error("a plan stage that wrote no result must fail the deploy")
	}
}

// TestStageRunsOutOfProcess pins which backends return a receipt the runner must sign itself.
func TestStageRunsOutOfProcess(t *testing.T) {
	if stageRunsOutOfProcess(sandbox.Passthrough{}) || stageRunsOutOfProcess(&sandbox.Passthrough{}) {
		t.Error("the in-process backend signs its own receipts")
	}
	if !stageRunsOutOfProcess(sandbox.Container{}) {
		t.Error("the container backend returns receipts unsigned")
	}
}

// planStageReturnsAPlan is a covRunSandbox hook: a plan stage hands back a plan file, as the real one
// does, so a deploy that plans first has a plan to apply.
func planStageReturnsAPlan(t *testing.T) func(sandbox.Spec) error {
	return func(spec sandbox.Spec) error {
		if spec.Kind == "plan" {
			writeStagePlanResult(t, spec.WorkDir, &provisioner.PlanResult{PlanFileBytes: []byte("planned")})
		}
		return nil
	}
}
