// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Substrate 2: the built `alethia` binary against the ephemeral console, nightly
// (.github/workflows/exercise-cli-nightly.yml). It runs the case file TestMatrix_WriteRealCases
// wrote (apps/cli/cmd/matrix_inprocess_test.go) and holds every run to the same contract as
// substrate 1. Nothing here runs unless realBinaryEnv names a binary.
//
// The environment it reads:
//
//	ALETHIA_MATRIX_BINARY       the binary under test
//	ALETHIA_MATRIX_CASES        the case file
//	ALETHIA_MATRIX_ORIGIN       the console's origin
//	ALETHIA_MATRIX_TOKEN        a service token of the first organization
//	ALETHIA_MATRIX_ORG_ID       that organization's id
//	ALETHIA_MATRIX_OTHER_TOKEN  a service token of a second organization (the forbidden class)
//	ALETHIA_MATRIX_REPORT       where the report is written (optional)
const (
	realBinaryEnv = "ALETHIA_MATRIX_BINARY"
	realCasesEnv  = "ALETHIA_MATRIX_CASES"
	realOriginEnv = "ALETHIA_MATRIX_ORIGIN"
	realTokenEnv  = "ALETHIA_MATRIX_TOKEN"
	realOrgEnv    = "ALETHIA_MATRIX_ORG_ID"
	realOtherEnv  = "ALETHIA_MATRIX_OTHER_TOKEN"
	realReportEnv = "ALETHIA_MATRIX_REPORT"
)

// realDeadline is a case's deadline against the real console, which answers slower than the fake.
const realDeadline = 30 * time.Second

// realParallel is how many cases run at once against the one console.
const realParallel = 4

// scheduleReal splits the cases into those that may share the console with other cases and those
// that must run alone, returning the indexes of each in file order.
//
// A case that expects the same answer twice (the idempotent class) runs alone, after the rest.
// Every case reads and writes ONE organization, so a run that shares the console can see another
// case change the world between its two runs: on 2026-12-17 `sso groups delete --group
// Engineering` exited 6 (no such group), then 9 (it exists; --yes is needed), because the `sso
// groups create … --label Engineering` example ran in between (#9539). The contract asks whether
// the COMMAND changes its answer, so nothing else may run between the two.
func scheduleReal(cases []Case) (shared, alone []int) {
	for i, c := range cases {
		if c.Expect.SameTwice {
			alone = append(alone, i)
		} else {
			shared = append(shared, i)
		}
	}
	return shared, alone
}

// TestRealBinary runs substrate 2.
func TestRealBinary(t *testing.T) {
	bin := os.Getenv(realBinaryEnv)
	if bin == "" {
		return
	}
	need := func(name string) string {
		v := os.Getenv(name)
		if v == "" {
			t.Fatalf("%s is set and %s is not: substrate 2 needs both", realBinaryEnv, name)
		}
		return v
	}
	file, err := ReadCaseFile(need(realCasesEnv))
	if err != nil {
		t.Fatal(err)
	}
	if file.Census.Substrate != SubstrateReal {
		t.Fatalf("the case file was generated for substrate %q", file.Census.Substrate)
	}
	origin, token, org, other := need(realOriginEnv), need(realTokenEnv), need(realOrgEnv), need(realOtherEnv)

	results := make([]Result, len(file.Cases))
	shared, alone := scheduleReal(file.Cases)
	sem := make(chan struct{}, realParallel)
	var wg sync.WaitGroup
	for _, i := range shared {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = runReal(t, bin, origin, token, org, other, file.Cases[i])
		}()
	}
	wg.Wait()
	for _, i := range alone {
		results[i] = runReal(t, bin, origin, token, org, other, file.Cases[i])
	}

	var all []Violation
	passing := 0
	for _, r := range results {
		all = append(all, r.Violations...)
		if len(r.Violations) == 0 {
			passing++
		}
	}
	// The findings substrate 1 filed hold here too. A listed entry this substrate does not meet is
	// not stale: the real console never answers with the fake's faults, so only substrate 1 checks
	// that direction.
	known, err := LoadKnown()
	if err != nil {
		t.Fatal(err)
	}
	unexpected, _ := Reconcile(all, known)
	t.Logf("CLI matrix, substrate 2: %d of %d cases pass over %d commands; %d violations, %d listed in known.json",
		passing, len(file.Cases), file.Census.Commands, len(all), len(all)-len(unexpected))
	if path := os.Getenv(realReportEnv); path != "" {
		if err := NewReport(SubstrateReal, file.Census, results, unexpected, nil).Write(path); err != nil {
			t.Errorf("write the report: %v", err)
		}
	}
	if len(unexpected) > 0 {
		t.Errorf("%d contract violations against the real console that no finding lists (command | class | rule | count | first case):\n  %s\n"+
			"Fix the command, or file the finding (test/exercise/cli/findings.jsonl) and list it in apps/cli/internal/matrix/known.json.",
			len(unexpected), strings.Join(Summary(unexpected), "\n  "))
	}
}

// runReal runs one case against the console, in a directory of its own.
func runReal(t *testing.T, bin, origin, token, org, other string, c Case) Result {
	res := Result{Case: c}
	root := t.TempDir()
	work, home, path := filepath.Join(root, "work"), filepath.Join(root, "home"), filepath.Join(root, "bin")
	config := filepath.Join(home, ".config", "alethia")
	for _, d := range []string{work, path, config, filepath.Join(root, "tmp")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Errorf("%s: %v", c.ID, err)
			return res
		}
	}
	cfg := `{"active_org_id":"` + org + `"}`
	if err := os.WriteFile(filepath.Join(config, "config.json"), []byte(cfg), 0o600); err != nil {
		t.Errorf("%s: %v", c.ID, err)
		return res
	}
	args := make([]string, len(c.Args))
	for i, a := range c.Args {
		args[i] = strings.ReplaceAll(a, SecondOrgToken, other)
	}
	env := []string{
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + filepath.Join(home, ".config"),
		"XDG_CACHE_HOME=" + filepath.Join(home, ".cache"),
		"TMPDIR=" + filepath.Join(root, "tmp"),
		"KUBECONFIG=" + filepath.Join(home, ".kube", "config"),
		"PATH=" + path,
		"TERM=dumb",
		"NO_COLOR=1",
		"ALETHIA_WEB_ORIGIN=" + origin,
		"ALETHIA_TOKEN=" + token,
		"ALETHIA_NO_UPDATE_CHECK=1",
		"ALETHIA_AGENT=no",
	}
	for run := 0; run < c.Runs; run++ {
		res.Outcomes = append(res.Outcomes, Run(Invocation{
			Program:        bin,
			Args:           args,
			Env:            env,
			Dir:            work,
			CaseDir:        root,
			Stdin:          c.Stdin,
			Deadline:       realDeadline,
			Interrupt:      c.Interrupt,
			InterruptAfter: 5 * time.Second,
		}))
	}
	res.Violations = Check(c, res.Outcomes, []string{token, other, StdinCanary})
	return res
}

// TestScheduleReal_IdempotentCasesRunAlone holds the split: a SameTwice case never shares the
// console, every other case does, and both lists keep file order.
func TestScheduleReal_IdempotentCasesRunAlone(t *testing.T) {
	cases := []Case{
		{ID: "a", Class: ClassValid},
		{ID: "b", Class: ClassIdempotent, Runs: 2, Expect: Expect{SameTwice: true}},
		{ID: "c", Class: ClassNotFound},
		{ID: "d", Class: ClassIdempotent, Runs: 2, Expect: Expect{SameTwice: true}},
	}
	shared, alone := scheduleReal(cases)
	if got, want := fmt.Sprint(shared), "[0 2]"; got != want {
		t.Errorf("shared = %s, want %s", got, want)
	}
	if got, want := fmt.Sprint(alone), "[1 3]"; got != want {
		t.Errorf("alone = %s, want %s", got, want)
	}
}
