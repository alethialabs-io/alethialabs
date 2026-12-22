// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build e2e_t2

package e2e

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// runT2Idempotency re-plans the deploy's own state right after apply (a real DETECT_DRIFT, the
// same non-vacuous read the soak uses) and compares what drifted with the committed ledger
// demos/proofs/perpetual-diff-baseline.json. See t2_idempotency.go for why.
//
// A no-op when ALETHIA_E2E_IDEMPOTENCY is off, and when the day-2 soak is on: the soak's own
// BASELINE read is this same measurement at this same moment, and a second drift job would only
// repeat it. In `measure` mode a new perpetual diff is logged and recorded; in `enforce` mode it
// fails the leg.
func runT2Idempotency(t *testing.T, ctx context.Context, cp *ControlPlane, p soakParams) {
	t.Helper()
	mode, err := parseIdempotencyMode(os.Getenv("ALETHIA_E2E_IDEMPOTENCY"))
	if err != nil {
		t.Fatalf("idempotency: %v", err)
	}
	summary := IdempotencySummary{Provider: p.provider, Mode: string(mode)}
	defer func() {
		summary.Verdict = idempotencyVerdict(summary)
		if sp := os.Getenv("ALETHIA_E2E_IDEMPOTENCY_SUMMARY"); sp != "" {
			if werr := writeIdempotencySummary(sp, summary); werr != nil {
				t.Logf("idempotency: failed to write summary to %s: %v", sp, werr)
			}
		}
		t.Log(summary.Verdict)
	}()
	if mode == idempotencyOff {
		return
	}
	if _, soakOn, _ := parseSoakDuration(os.Getenv("ALETHIA_E2E_SOAK")); soakOn {
		t.Log("idempotency: SKIPPED — the day-2 soak's baseline drift read measures the same thing (soak-summary.json drift_baseline)")
		return
	}

	root, err := cliDemoRepoRoot()
	if err != nil {
		t.Fatalf("idempotency: %v", err)
	}
	ledger, err := loadPerpetualDiffBaseline(filepath.Join(root, "demos", "proofs", "perpetual-diff-baseline.json"))
	if err != nil {
		t.Fatalf("idempotency: %v", err)
	}

	scratch := &SoakSummary{Enabled: false, Provider: p.provider}
	var drifted []SoakDriftResource
	if mode == idempotencyEnforce {
		drifted = soakDriftRead(t, ctx, cp, p, scratch, "idempotency")
	} else {
		// MEASURE must never red a leg — not on a perpetual diff and not on a drift job that could
		// not run. The read's own non-vacuity failures become a recorded "not measured".
		var abort error
		drifted, abort = measureDriftRead(t, ctx, cp, p, scratch)
		if abort != nil {
			t.Logf("idempotency: NOT MEASURED (measure mode does not fail the leg): %v", abort)
			return
		}
	}
	summary.Measured = true
	summary.Drifted = drifted
	summary.New, summary.Cleared = idempotencyCompare(p.provider, drifted, ledger)

	for _, addr := range summary.Cleared {
		t.Logf("idempotency: %s is in the perpetual-diff ledger but planned NO change this run — remove it from demos/proofs/perpetual-diff-baseline.json once it stays clean", addr)
	}
	if len(summary.New) > 0 && mode == idempotencyEnforce {
		t.Fatalf("idempotency: %d resource(s) plan a change against the state the apply just wrote (not in demos/proofs/perpetual-diff-baseline.json): %v", len(summary.New), summary.New)
	}
}

// measureAbort carries a Fatal from soakDriftRead out of measure mode.
type measureAbort struct{ msg string }

// measureTB turns soakDriftRead's Fatal/Fatalf into a recoverable abort; logging passes through.
type measureTB struct{ t *testing.T }

func (m measureTB) Helper()                         { m.t.Helper() }
func (m measureTB) Logf(format string, args ...any) { m.t.Logf(format, args...) }
func (m measureTB) Fatalf(format string, args ...any) {
	panic(measureAbort{fmt.Sprintf(format, args...)})
}
func (m measureTB) Fatal(args ...any) { panic(measureAbort{fmt.Sprint(args...)}) }

// measureDriftRead runs soakDriftRead under measureTB and returns its abort as an error.
func measureDriftRead(t *testing.T, ctx context.Context, cp *ControlPlane, p soakParams, s *SoakSummary) (out []SoakDriftResource, err error) {
	defer func() {
		if r := recover(); r != nil {
			a, ok := r.(measureAbort)
			if !ok {
				panic(r)
			}
			err = fmt.Errorf("%s", a.msg)
		}
	}()
	return soakDriftRead(measureTB{t}, ctx, cp, p, s, "idempotency"), nil
}
