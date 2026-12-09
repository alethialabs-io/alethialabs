// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package types

import (
	"bytes"
	"encoding/json"
	"slices"
	"testing"
)

// TestIacEngineSnapshotKey is the runner half of the iac_engine contract (IAC-P2d,
// docs/design/iac-engine-selection.md §2.1): this build models the key the console writes, under
// the names the spec fixes, so a strict decode (the runner's assertNoUnknownSnapshotKeys rule)
// accepts it, and the build advertises the capability the console requires before writing it.
func TestIacEngineSnapshotKey(t *testing.T) {
	snapshot := []byte(`{"id":"p","iac_engine":{"pin":"1.12.13","last_applied":null}}`)
	dec := json.NewDecoder(bytes.NewReader(snapshot))
	dec.DisallowUnknownFields()
	var cfg ProjectConfig
	if err := dec.Decode(&cfg); err != nil {
		t.Fatalf("strict decode of a snapshot carrying iac_engine: %v", err)
	}
	if cfg.IacEngine == nil || cfg.IacEngine.Pin == nil || *cfg.IacEngine.Pin != "1.12.13" || cfg.IacEngine.LastApplied != nil {
		t.Fatalf("IacEngine = %+v, want pin 1.12.13 and no last_applied", cfg.IacEngine)
	}

	// A pre-P2 snapshot carries no key and decodes to nil ("no pin, never applied").
	var old ProjectConfig
	if err := json.Unmarshal([]byte(`{"id":"p"}`), &old); err != nil || old.IacEngine != nil {
		t.Fatalf("pre-P2 snapshot: IacEngine = %+v, err %v", old.IacEngine, err)
	}

	if !slices.Contains(RunnerSnapshotCapabilities, RunnerCapabilityIacEngineSelect) || RunnerCapabilityIacEngineSelect != "iac-engine-select" {
		t.Fatal("this build reads iac_engine but does not advertise iac-engine-select")
	}
}
