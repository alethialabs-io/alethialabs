// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/jobctl"
)

// TestRunDestroyRecordsTheReviewedApply pins Jobs S6/S8 on the reviewed teardown: the apply runs
// with -json, its sentences still reach the log, the Phase hook hears "apply", and the
// ApplyProgress hook receives a record that ends with the resource destroyed.
func TestRunDestroyRecordsTheReviewedApply(t *testing.T) {
	script := strings.Replace(reviewedPlanTofu("0"), "  apply)\n    exit 0\n", "  apply)\n"+
		`    echo '{"@message":"terraform_data.probe: Destroying...","type":"apply_start","hook":{"resource":{"addr":"terraform_data.probe"},"action":"delete"}}'`+"\n"+
		`    echo '{"@message":"terraform_data.probe: Destruction complete","type":"apply_complete","hook":{"resource":{"addr":"terraform_data.probe"},"action":"delete","elapsed_seconds":1}}'`+"\n"+
		"    exit 0\n", 1)
	if script == reviewedPlanTofu("0") {
		t.Fatal("the fake tofu's apply branch was not replaced")
	}
	argv := provFakeTofu(t, script)
	planFile := writeReviewedPlan(t)

	var log bytes.Buffer
	var phases []string
	var records [][]byte
	err := RunDestroy(context.Background(), DestroyParams{
		PlanFile:      planFile,
		ProjectConfig: provConfig(),
		Provider:      "aws",
		TemplatesDir:  provTemplates(t),
		StateBackend:  provBackend(t),
		Phase:         func(s string) { phases = append(phases, s) },
		ApplyProgress: func(doc []byte) { records = append(records, doc) },
		Stdout:        &log,
		Stderr:        io.Discard,
	})
	if err != nil {
		t.Fatalf("RunDestroy: %v\nargv:\n%s", err, argv())
	}
	if applies := argvLines(argv(), "apply"); len(applies) != 1 || !strings.HasPrefix(applies[0], "apply -json ") {
		t.Fatalf("want one `tofu apply -json …`; argv:\n%s", argv())
	}
	if !strings.Contains(log.String(), "terraform_data.probe: Destruction complete\n") || strings.Contains(log.String(), `"type":"apply_complete"`) {
		t.Errorf("the log should carry the sentence, not the event: %q", log.String())
	}
	if strings.Join(phases, ",") != jobctl.PhaseApply {
		t.Errorf("phases = %v, want [apply]", phases)
	}
	if len(records) < 2 {
		t.Fatalf("want the seeded and the final record, got %d", len(records))
	}
	var last jobctl.ApplyResult
	if err := json.Unmarshal(records[len(records)-1], &last); err != nil {
		t.Fatal(err)
	}
	if last.Outcome != "succeeded" || len(last.Resources) != 1 || last.Resources[0].State != jobctl.StateApplied {
		t.Fatalf("final record = %+v", last)
	}
}
