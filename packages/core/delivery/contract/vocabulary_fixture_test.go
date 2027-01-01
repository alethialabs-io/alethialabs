// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// vocabularyFixture is what the console's stored mirror of the contract is checked against: every
// closed vocabulary the deployment tables hold as a CHECK constraint, and one marshalled value of each
// shape they hold as JSONB.
type vocabularyFixture struct {
	Sync      []SyncState      `json:"sync"`
	Health    []HealthState    `json:"health"`
	Operation []OperationPhase `json:"operation"`
	UnitKind  []UnitKind       `json:"unit_kind"`
	Change    []ChangeKind     `json:"change"`
	Action    []Action         `json:"action"`
	Image     Image            `json:"image"`
	Condition Condition        `json:"condition"`
}

// TestVocabularyFixture freezes the vocabularies into testdata/vocabulary.json.
// apps/console/tests/lib/db/deployments-vocabulary.test.ts reads the same file and fails when a list
// the console generates its CHECK constraints from (apps/console/lib/db/schema/deployments.ts), or a
// JSONB shape's field names, differ from Go's — so a word added here without a migration there fails.
// Regenerate: UPDATE_FIXTURES=1 go test ./delivery/contract/ -run TestVocabularyFixture
func TestVocabularyFixture(t *testing.T) {
	fixture := vocabularyFixture{
		Sync:      SyncStates,
		Health:    HealthStates,
		Operation: OperationPhases,
		UnitKind:  UnitKinds,
		Change:    ChangeKinds,
		Action:    Actions,
		Image: Image{
			Container:  "api",
			Repository: "registry.example.com/acme/api",
			Tag:        "v1.42.0",
			Digest:     "sha256:" + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		},
		Condition: Condition{
			Severity: "warning",
			Message:  "2 of 3 pods fail readiness",
			Since:    time.Date(2026, 12, 31, 14, 5, 0, 0, time.UTC),
		},
	}
	got, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := "testdata/vocabulary.json"
	if os.Getenv("UPDATE_FIXTURES") == "1" {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s (regenerate with UPDATE_FIXTURES=1): %v", path, err)
	}
	if string(want) != string(got) {
		t.Fatalf("%s is stale; regenerate with UPDATE_FIXTURES=1 go test ./delivery/contract/ -run TestVocabularyFixture", path)
	}
}
