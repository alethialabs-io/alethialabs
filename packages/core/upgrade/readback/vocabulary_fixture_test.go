// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

// vocabularyFixture is what the console's upgrade tables (apps/console/lib/db/schema/upgrades.ts) are
// checked against: every closed set of this package that those tables hold as a CHECK constraint.
type vocabularyFixture struct {
	State         []State         `json:"state"`
	Drift         []DriftStatus   `json:"drift"`
	SupportSource []SupportSource `json:"support_source"`
	// Method is read from Read itself, one provider at a time, so a method renamed or added in Read
	// reaches the fixture without anyone typing it here.
	Method []string `json:"method"`
}

// readbackProviders are the providers Read has a reader for, in Read's order. A provider added to
// Read without being added here leaves its method out of the fixture; TestVocabularyFixture refuses
// an empty method for any provider listed, and an unknown provider must yield none.
var readbackProviders = []string{"aws", "azure", "gcp", "hetzner"}

// TestVocabularyFixture freezes the vocabularies into testdata/vocabulary.json.
// apps/console/tests/lib/db/upgrades-vocabulary.test.ts reads the same file and fails when a list the
// console generates its CHECK constraints from differs from Go's, so a word added here without a
// migration there fails.
// Regenerate: UPDATE_FIXTURES=1 go test ./upgrade/readback/ -run TestVocabularyFixture
func TestVocabularyFixture(t *testing.T) {
	ctx := context.Background()
	methods := make([]string, 0, len(readbackProviders))
	for _, p := range readbackProviders {
		// No clients: Read names its method and returns not_read without calling anything.
		r := Read(ctx, Target{Provider: p, ClusterName: "c"}, Clients{Now: fixedNow})
		if r.State != StateNotRead || r.Method == "" {
			t.Fatalf("provider %s: want a not_read result naming its method, got state %q method %q", p, r.State, r.Method)
		}
		methods = append(methods, r.Method)
	}
	if r := Read(ctx, Target{Provider: "nope", ClusterName: "c"}, Clients{Now: fixedNow}); r.Method != "" {
		t.Fatalf("an unknown provider named method %q", r.Method)
	}
	fixture := vocabularyFixture{
		State:         []State{StateRead, StateNotRead},
		Drift:         []DriftStatus{DriftNone, DriftAhead, DriftBehind, DriftUnpinned, DriftUnknown},
		SupportSource: []SupportSource{SupportFromProviderAPI, SupportFromDatedTable},
		Method:        methods,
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
		t.Fatalf("%s is stale; regenerate with UPDATE_FIXTURES=1 go test ./upgrade/readback/ -run TestVocabularyFixture", path)
	}
}
