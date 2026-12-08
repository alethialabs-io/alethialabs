// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// TestDeployMetadata_CarriesIacEngine asserts the requested-vs-running OpenTofu engine (#9053)
// crosses into execution_metadata as `iac_engine`, unsigned and outside verify_receipt, with the
// host path left out of the wire form.
func TestDeployMetadata_CarriesIacEngine(t *testing.T) {
	result := &provisioner.PlanResult{
		ClusterName: "x",
		Engine: &tofu.Engine{
			Requested: "1.11.4",
			Ran:       "1.9.0",
			Path:      "/usr/local/bin/tofu",
			Source:    tofu.EngineSourcePath,
			Reason:    "requested 1.11.4, ran 1.9.0: baked engine",
		},
	}
	md := buildDeployMetadata(result)
	raw, err := json.Marshal(md["iac_engine"])
	if err != nil {
		t.Fatalf("marshal iac_engine: %v", err)
	}
	var got map[string]string
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("iac_engine is not a flat object: %s (%v)", raw, err)
	}
	want := map[string]string{"requested": "1.11.4", "ran": "1.9.0", "source": "path", "reason": "requested 1.11.4, ran 1.9.0: baked engine"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("iac_engine.%s = %q, want %q (full: %s)", k, got[k], v, raw)
		}
	}
	if strings.Contains(string(raw), "/usr/local/bin") {
		t.Errorf("iac_engine leaks the host path: %s", raw)
	}

	if md := buildDeployMetadata(&provisioner.PlanResult{ClusterName: "x"}); md["iac_engine"] != nil {
		t.Errorf("iac_engine present without an engine: %v", md["iac_engine"])
	}
}
