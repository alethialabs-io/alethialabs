// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// planMetadataCase is one entry of testdata/plan-metadata/cases.json: a plan_result an earlier runner
// recorded, and what the current runner records for the same plan.
type planMetadataCase struct {
	Name   string         `json:"name"`
	Stored map[string]any `json:"stored"`
	Want   any            `json:"want"`
}

// loadPlanMetadataCases reads the fixture the console's plan metadata backfill
// (apps/console/scripts/backfill-plan-metadata.ts) is also tested against.
func loadPlanMetadataCases(t *testing.T) []planMetadataCase {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "plan-metadata", "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Cases []planMetadataCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Cases) == 0 {
		t.Fatal("the plan metadata fixture holds no cases")
	}
	return doc.Cases
}

// jsonShape round-trips v through JSON so two values compare by what they serialise to.
func jsonShape(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// recordedPlanResult runs a plan whose `tofu show -json` is planJSON through the runner's plan path
// and returns the plan_result it posts.
func recordedPlanResult(t *testing.T, planJSON any) any {
	t.Helper()
	body, err := json.Marshal(map[string]any{"PlanJSON": planJSON})
	if err != nil {
		t.Fatal(err)
	}
	return jsonShape(t, runApplyPlanJob(t, string(body))["plan_result"])
}

// withoutPaths is a recorded plan_result without what the Jobs page added to each change (S1:
// `before` and the path lists, plan_paths.go). The console's backfill scrubs historical rows to the
// shape before S1 and does not reconstruct those — a backfilled row reads as "before not known",
// which the console handles — so the fixture compares the rest. That the S1 fields carry no
// sensitive value is TestApplyPlanJob_PostsNoSensitiveOrUnknownValues's question.
func withoutPaths(v any) any {
	pr, ok := v.(map[string]any)
	if !ok {
		return v
	}
	changes, _ := pr["resource_changes"].([]any)
	for _, rc := range changes {
		m, _ := rc.(map[string]any)
		change, _ := m["change"].(map[string]any)
		for _, k := range []string{"before", "sensitive_paths", "changed_paths", "replace_paths", "paths_truncated"} {
			delete(change, k)
		}
	}
	return pr
}

// The runner records each fixture plan as the case's `want` — the same answer the console's backfill
// must reach from the case's `stored` row, less the S1 additions — and recording a `want` again
// changes nothing.
func TestPlanMetadataFixture_RunnerRecordsWant(t *testing.T) {
	for _, tc := range loadPlanMetadataCases(t) {
		t.Run(tc.Name, func(t *testing.T) {
			want := jsonShape(t, tc.Want)
			if got := withoutPaths(recordedPlanResult(t, tc.Stored)); !reflect.DeepEqual(got, want) {
				t.Errorf("plan_result = %#v, want %#v", got, want)
			}
			if got := recordedPlanResult(t, want); !reflect.DeepEqual(got, want) {
				t.Errorf("recording the current shape again = %#v, want it unchanged %#v", got, want)
			}
		})
	}
}
