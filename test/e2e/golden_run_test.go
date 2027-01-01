// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"errors"
	"os"
	"testing"
	"time"
)

// TestGoldenPreflight is the golden dimension's no-spend gate. e2e-nightly.yml runs it in the
// RESOLVE job — which holds no cloud credential and runs before anything is built or bought — when
// the dimension is `golden`. It writes the summary to ALETHIA_E2E_GOLDEN_SUMMARY and FAILS while any
// required step has no driver, which stops the whole run before the provision job starts.
//
// Untagged and skipped unless ALETHIA_E2E_GOLDEN is set, so the unit-test lane compiles it and the
// pure tests in golden_pure_test.go drive the same goldenPreflight.
func TestGoldenPreflight(t *testing.T) {
	if !goldenEnabled() {
		t.Skip(envGolden + " is not set — this is the golden dimension's preflight")
	}
	provider := os.Getenv(envGoldenProvider)
	fixture, err := loadGoldenFixture(goldenFixtureDir)
	if err != nil {
		t.Fatalf("golden preflight: %v", err)
	}
	summary, perr := goldenPreflight(provider, os.Getenv("GITHUB_SHA"), fixture.Version, goldenDrivers, time.Now())
	if perr != nil && !errors.Is(perr, errGoldenNotProvable) {
		t.Fatalf("golden preflight refused provider %q before any spend: %v", provider, perr)
	}
	if path := goldenSummaryPath(); path != "" {
		if werr := writeGoldenSummary(path, summary, goldenSecretValues(os.Environ())); werr != nil {
			t.Fatalf("golden preflight: %v", werr)
		}
		t.Logf("golden preflight: summary written to %s", path)
	}
	for _, s := range summary.Steps {
		t.Logf("golden %-4s %-12s %s", s.ID, s.Verdict, s.Why)
	}
	if perr != nil {
		t.Fatalf("golden preflight on %s: %s", provider, summary.Why)
	}
}
