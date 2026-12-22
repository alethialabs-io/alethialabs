// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build e2e_t2

package e2e

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// runT2Idempotency re-reads the deploy's own state right after apply, twice — a real DETECT_DRIFT
// (refresh-only: what the cloud reports back) and a real PLAN (normal plan: what the config would
// still change) — and compares both with the committed ledger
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
	// The config-vs-state half: a NORMAL plan over the state the deploy just wrote.
	var planned []SoakDriftResource
	if mode == idempotencyEnforce {
		planned = planAfterApplyRead(t, ctx, cp, p)
	} else {
		var abort error
		planned, abort = measurePlanRead(t, ctx, cp, p)
		if abort != nil {
			t.Logf("idempotency: plan-after-apply NOT MEASURED (measure mode does not fail the leg): %v", abort)
			return
		}
	}
	summary.Measured = true
	summary.Drifted = drifted
	summary.Planned = planned
	summary.New, summary.Cleared = idempotencyCompare(p.provider, mergeIdempotencyReads(drifted, planned), ledger)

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

// planAfterApplyRead seeds a PLAN job carrying the deploy's own config_snapshot, aliases its state
// slot onto the deploy's (as the drift read does), waits for it, and returns what it would change.
// Its failures are Fatal through t, so measure mode can recover them (measurePlanRead).
func planAfterApplyRead(t driftTB, ctx context.Context, cp *ControlPlane, p soakParams) []SoakDriftResource {
	t.Helper()
	planJobID, err := seedT2PlanAfterApplyJob(ctx, cp, p.deployJobID, p.owner)
	if err != nil {
		t.Fatalf("idempotency plan: seed PLAN job: %v", err)
	}
	cp.AliasStateToJob(planJobID, p.deployJobID)
	t.Logf("idempotency plan: seeded PLAN job %s (state aliased to deploy job %s)", planJobID, p.deployJobID)
	status, err := cp.WaitTerminal(ctx, planJobID, 15*time.Minute)
	if err != nil {
		t.Fatalf("idempotency plan: waiting for PLAN to finish: %v", err)
	}
	if status != "SUCCESS" {
		_, meta, _ := cp.JobState(ctx, planJobID)
		t.Fatalf("idempotency plan: PLAN terminal status = %q, want SUCCESS\nmetadata: %s", status, meta)
	}
	if cp.StateReadsNonEmpty(planJobID) == 0 {
		t.Fatal("idempotency plan: the PLAN never read a non-empty state object — it planned against nothing, so a clean result would be vacuous")
	}
	_, metaRaw, err := cp.JobState(ctx, planJobID)
	if err != nil {
		t.Fatalf("idempotency plan: read PLAN metadata: %v", err)
	}
	planned, err := planResultChanges(metaRaw)
	if err != nil {
		t.Fatalf("idempotency plan: %v", err)
	}
	for _, r := range planned {
		t.Logf("idempotency plan: %s would change (%s)", r.Address, r.Kind)
	}
	t.Logf("idempotency plan: %d resource(s) would change right after apply", len(planned))
	return planned
}

// measurePlanRead runs planAfterApplyRead under measureTB and returns its abort as an error.
func measurePlanRead(t *testing.T, ctx context.Context, cp *ControlPlane, p soakParams) (out []SoakDriftResource, err error) {
	defer func() {
		if r := recover(); r != nil {
			a, ok := r.(measureAbort)
			if !ok {
				panic(r)
			}
			err = fmt.Errorf("%s", a.msg)
		}
	}()
	return planAfterApplyRead(measureTB{t}, ctx, cp, p), nil
}

// seedT2PlanAfterApplyJob enqueues a QUEUED PLAN job whose config_snapshot is the deploy job's,
// copied row to row for the same reason seedT2DriftJob copies it: the plan must evaluate the
// environment's own configuration (its default_tags, its environment id) against its own state.
func seedT2PlanAfterApplyJob(ctx context.Context, cp *ControlPlane, deployJobID, owner string) (string, error) {
	if strings.TrimSpace(owner) == "" {
		return "", fmt.Errorf("empty owner — the job would be unclaimable (the self-runner claim is org-scoped, #392)")
	}
	jobID := newUUID()
	tag, err := cp.pool.Exec(ctx, `
		INSERT INTO public.jobs
		  (id, user_id, org_id, job_type, config_snapshot, status, provider)
		SELECT $1, $2, $2, 'PLAN', d.config_snapshot, 'QUEUED', NULL
		  FROM public.jobs d
		 WHERE d.id = $3 AND d.config_snapshot IS NOT NULL`,
		jobID, owner, deployJobID)
	if err != nil {
		return "", err
	}
	if tag.RowsAffected() != 1 {
		return "", fmt.Errorf("deploy job %s has no stored config_snapshot to plan against (%d rows)", deployJobID, tag.RowsAffected())
	}
	return jobID, nil
}
