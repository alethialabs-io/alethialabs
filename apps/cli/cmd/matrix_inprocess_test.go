// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/internal/matrix"
)

// The CLI matrix, substrate 1 (PX-L3, #9381; product-exercise spec §4.2).
//
// Every case runs the CLI as its own process: this package's test binary, re-executed with
// TestMatrixChild selected and the case's words in matrixChildEnv. A process rather than a call of
// rootCmd.Execute, for four reasons a call cannot give: the exit code is the real one (fail calls
// os.Exit), stdout and stderr are the process's own streams, a case that waits for a prompt can be
// killed at its deadline without taking the suite with it, and SIGINT reaches a real signal handler.
// Each process starts with a fresh cobra tree, so no flag one case set can decide another.
//
// The control plane is matrix.Fake, one per case, answering in the mode the case's class needs. The
// environment is built from nothing: a home of its own, a PATH with no programs on it (nothing the
// CLI could shell out to exists), the token canary as ALETHIA_TOKEN, no terminal on any stream.

// matrixChildEnv carries the case's words, as a JSON array, to the child process.
const matrixChildEnv = "ALETHIA_MATRIX_CHILD"

// matrixReportEnv, when set, names the file the run's report is written to.
const matrixReportEnv = "ALETHIA_MATRIX_REPORT"

// matrixCasesEnv, when set, names the file TestMatrix_WriteRealCases writes substrate 2's cases to.
const matrixCasesEnv = "ALETHIA_MATRIX_CASES_OUT"

// matrixParallelEnv overrides how many cases run at once.
const matrixParallelEnv = "ALETHIA_MATRIX_PARALLEL"

// matrixDeadline is how long a case may run before it is reported as a hang. A prompt nobody can
// answer, or a wait nothing ends, never finishes; everything else here finishes in a few seconds
// against the fake (a job wait polls every 3s, a 503 is retried twice with backoff).
const matrixDeadline = 10 * time.Second

// matrixBudget bounds the whole run, inside `go test`'s default ten minutes for this package. Cases
// not started when it is spent are reported, never silently dropped.
const matrixBudget = 6 * time.Minute

// coverageWarning is what a coverage-instrumented test binary may print on stderr when it exits
// without a coverage directory. It is the harness's line, not the CLI's, so it is removed before the
// contract reads stderr.
const coverageWarning = "warning: GOCOVERDIR not set, no coverage data emitted"

// withoutHarnessNoise removes the lines the test binary itself adds to a child's stderr.
func withoutHarnessNoise(stderr string) string {
	if !strings.Contains(stderr, coverageWarning) {
		return stderr
	}
	var kept []string
	for _, line := range strings.SplitAfter(stderr, "\n") {
		if !strings.HasPrefix(line, coverageWarning) {
			kept = append(kept, line)
		}
	}
	return strings.Join(kept, "")
}

// TestMatrixChild is the CLI process of a matrix case. It does nothing unless matrixChildEnv is
// set, which only the matrix's own runner does: then it runs the tree once, as main does, and exits
// with the code the run chose.
func TestMatrixChild(t *testing.T) {
	raw, ok := os.LookupEnv(matrixChildEnv)
	if !ok {
		return
	}
	var args []string
	if err := json.Unmarshal([]byte(raw), &args); err != nil {
		fmt.Fprintf(os.Stderr, "matrix child: %s is not a JSON array: %v\n", matrixChildEnv, err)
		os.Exit(70)
	}
	// TestMain stubs this seam to "a terminal" for the package's other tests. A matrix process has
	// no terminal on any stream, which is the state the case exists to exercise.
	interactiveOutIsTTY = func() bool { return false }
	execRootArgs(args)
	Execute()
	// Execute returns only on success; a failure has already exited through fail.
	os.Exit(0)
}

// matrixUncounted are the old names kept so a script written against them still runs. Each is a
// hidden command that runs its new name, which the inventory does not count as a runnable command of
// its own (docs/exercise/inventory.json, cli.hidden_literals).
var matrixUncounted = map[string]string{
	"alethia config export": "the old name of `alethia export --format console-json` (cmd/config.go)",
	"alethia project apply": "the old name of `alethia project deploy` (cmd/project_apply.go)",
	"alethia project plan":  "the old name of `alethia project preview` (cmd/project_plan.go)",
}

// matrixTree is the generator's view of the live tree, with the registry applied.
func matrixTree() matrix.Tree {
	applyCommandMeta()
	return matrix.FromCobra(rootCmd, commandRegistry().Lookup)
}

// TestMatrix_EveryRunnableCommandIsInTheDenominator holds denominator.json and the live tree to
// the same set of commands, in both directions, and every one of them to at least one case. The
// file is what the inventory reads to mark a command covered (docs/exercise/README.md), so a
// command added without a line there would be counted as covered by nothing. The old names in
// matrixUncounted still get their cases, but are not runnable commands the inventory counts.
func TestMatrix_EveryRunnableCommandIsInTheDenominator(t *testing.T) {
	tree := matrixTree()
	var live []string
	uncounted := map[string]bool{}
	for _, c := range tree.Commands {
		if _, ok := matrixUncounted[c.Path]; ok {
			if !c.Hidden {
				t.Errorf("%s is listed in matrixUncounted but is not hidden: an old name is hidden", c.Path)
			}
			uncounted[c.Path] = true
			continue
		}
		live = append(live, c.Path)
	}
	for path := range matrixUncounted {
		if !uncounted[path] {
			t.Errorf("%s is listed in matrixUncounted but is not a runnable command", path)
		}
	}
	want, err := matrix.Denominator()
	if err != nil {
		t.Fatal(err)
	}
	missing, extra := matrix.Diff(want, live)
	if len(missing) > 0 || len(extra) > 0 {
		list, _ := json.MarshalIndent(live, "  ", "  ")
		t.Fatalf("apps/cli/internal/matrix/denominator.json disagrees with the tree.\n"+
			"  listed, not runnable in the tree: %v\n  runnable in the tree, not listed: %v\n"+
			"  The tree's list, for the file's \"commands\":\n  %s", missing, extra, list)
	}
	for _, sub := range []matrix.Substrate{matrix.SubstrateFake, matrix.SubstrateReal} {
		cases, census := matrix.Generate(tree, sub)
		if census.Commands != len(tree.Commands) || census.CommandsWithCases != len(tree.Commands) {
			t.Errorf("%s: cases for %d of %d commands (%d read)", sub, census.CommandsWithCases, len(tree.Commands), census.Commands)
		}
		covered := matrix.Commands(tree.Root, cases)
		if missing, _ := matrix.Diff(want, covered); len(missing) > 0 {
			t.Errorf("%s: no case for %v", sub, missing)
		}
	}
}

// TestMatrix_EveryClassIsGenerated fails when a class produced no case at all: a generator that
// silently stopped deriving a class would otherwise leave the suite green over less.
func TestMatrix_EveryClassIsGenerated(t *testing.T) {
	_, census := matrix.Generate(matrixTree(), matrix.SubstrateFake)
	for _, class := range matrix.Classes {
		if census.ByClass[class] == 0 {
			t.Errorf("class %s produced no case", class)
		}
	}
	if len(census.BadExamples) > 0 {
		t.Errorf("registry examples that do not read as a command line: %+v", census.BadExamples)
	}
	t.Logf("substrate 1: %d cases over %d commands and %d flag declarations; by class %v",
		census.Cases, census.Commands, census.FlagDeclarations, census.ByClass)
}

// matrixParallel is how many cases run at once.
func matrixParallel() int {
	if v, err := strconv.Atoi(os.Getenv(matrixParallelEnv)); err == nil && v > 0 {
		return v
	}
	return min(16, 2*runtime.NumCPU())
}

// matrixCaseDir lays out one case's directory: a working directory, a home holding the active
// organization, and an empty directory that is the whole PATH.
func matrixCaseDir() (root, work, home, bin string, err error) {
	root, err = os.MkdirTemp("", "alethia-matrix-*")
	if err != nil {
		return "", "", "", "", err
	}
	work, home, bin = filepath.Join(root, "work"), filepath.Join(root, "home"), filepath.Join(root, "bin")
	config := filepath.Join(home, ".config", "alethia")
	for _, d := range []string{work, bin, config, filepath.Join(root, "tmp")} {
		if err = os.MkdirAll(d, 0o755); err != nil {
			return "", "", "", "", err
		}
	}
	cfg := `{"active_org_id":"matrix-org","active_org_name":"Matrix","active_org_slug":"matrix"}`
	err = os.WriteFile(filepath.Join(config, "config.json"), []byte(cfg), 0o600)
	return root, work, home, bin, err
}

// runMatrixCase runs one case against its own fake control plane and checks it.
func runMatrixCase(exe string, c matrix.Case) matrix.Result {
	res := matrix.Result{Case: c}
	root, work, home, bin, err := matrixCaseDir()
	if err != nil {
		res.Violations = []matrix.Violation{{Case: c.ID, Command: c.Command, Class: c.Class, Rule: matrix.RuleHang, Run: 1, Detail: "matrix: case directory: " + err.Error()}}
		return res
	}
	defer os.RemoveAll(root)
	fake := matrix.NewFake(c.Fake)
	defer fake.Close()

	args := make([]string, len(c.Args))
	for i, a := range c.Args {
		args[i] = strings.ReplaceAll(a, matrix.SecondOrgToken, matrix.SecondOrgCanary)
	}
	words, _ := json.Marshal(args)
	env := []string{
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + filepath.Join(home, ".config"),
		"XDG_CACHE_HOME=" + filepath.Join(home, ".cache"),
		"XDG_DATA_HOME=" + filepath.Join(home, ".local", "share"),
		"XDG_STATE_HOME=" + filepath.Join(home, ".local", "state"),
		"TMPDIR=" + filepath.Join(root, "tmp"),
		"KUBECONFIG=" + filepath.Join(home, ".kube", "config"),
		"PATH=" + bin,
		"TERM=dumb",
		"NO_COLOR=1",
		"ALETHIA_WEB_ORIGIN=" + fake.URL(),
		"ALETHIA_TOKEN=" + matrix.TokenCanary,
		"ALETHIA_NO_UPDATE_CHECK=1",
		"ALETHIA_AGENT=no",
		matrixChildEnv + "=" + string(words),
	}
	for run := 0; run < c.Runs; run++ {
		o := matrix.Run(matrix.Invocation{
			Program:   exe,
			Args:      []string{"-test.run=^TestMatrixChild$"},
			Env:       env,
			Dir:       work,
			CaseDir:   root,
			Stdin:     c.Stdin,
			Deadline:  matrixDeadline,
			Interrupt: c.Interrupt,
			Ready:     fake.FirstRequest(),
			Requests:  fake.Requests,
		})
		o.Stderr = withoutHarnessNoise(o.Stderr)
		res.Outcomes = append(res.Outcomes, o)
	}
	res.Violations = matrix.Check(c, res.Outcomes, []string{matrix.TokenCanary, matrix.SecondOrgCanary, matrix.StdinCanary})
	return res
}

// TestMatrix_InProcessContract runs every generated case of substrate 1 and fails on a contract
// violation that known.json does not list, or on a listed one that no longer happens.
func TestMatrix_InProcessContract(t *testing.T) {
	if testing.Short() {
		t.Skip("the CLI matrix starts one process per case; it runs without -short")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("find the test binary: %v", err)
	}
	known, err := matrix.LoadKnown()
	if err != nil {
		t.Fatal(err)
	}
	cases, census := matrix.Generate(matrixTree(), matrix.SubstrateFake)
	t.Logf("CLI matrix, substrate 1: %d cases over %d commands", census.Cases, census.Commands)

	results := make([]matrix.Result, len(cases))
	ran := make([]bool, len(cases))
	sem := make(chan struct{}, matrixParallel())
	var wg sync.WaitGroup
	started := time.Now()
	for i, c := range cases {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if time.Since(started) > matrixBudget {
				return
			}
			results[i], ran[i] = runMatrixCase(exe, c), true
		}()
	}
	wg.Wait()
	var notRun []string
	for i, ok := range ran {
		if !ok {
			notRun = append(notRun, cases[i].ID)
		}
	}
	if len(notRun) > 0 {
		t.Errorf("the matrix spent its %s budget with %d of %d cases not started (first: %s): find the cases that "+
			"run to their %s deadline", matrixBudget, len(notRun), len(cases), notRun[0], matrixDeadline)
	}

	var all []matrix.Violation
	var done []matrix.Result
	passing := 0
	for i, r := range results {
		if !ran[i] {
			continue
		}
		done = append(done, r)
		all = append(all, r.Violations...)
		if len(r.Violations) == 0 {
			passing++
		}
	}
	unexpected, stale := matrix.Reconcile(all, known)
	t.Logf("CLI matrix, substrate 1: %d of %d cases pass, %d violations (%d listed in known.json) in %s",
		passing, len(cases), len(all), len(all)-len(unexpected), time.Since(started).Round(time.Second))

	if path := os.Getenv(matrixReportEnv); path != "" {
		if err := matrix.NewReport(matrix.SubstrateFake, census, done, unexpected, stale).Write(path); err != nil {
			t.Errorf("write the report: %v", err)
		}
	}
	if len(unexpected) > 0 {
		t.Errorf("%d contract violations no finding lists (command | class | rule | count | first case):\n  %s\n"+
			"Fix the command, or file the finding (test/exercise/cli/findings.jsonl) and list it in "+
			"apps/cli/internal/matrix/known.json.", len(unexpected), strings.Join(matrix.Summary(unexpected), "\n  "))
	}
	for _, k := range stale {
		t.Errorf("known.json lists %s / %s / %s (finding %s) and no case shows it any more: remove the entry and mark the finding fixed",
			k.Command, k.Class, k.Rule, k.Finding)
	}
}

// TestMatrix_WriteRealCases writes substrate 2's cases for the nightly real-binary run
// (.github/workflows/exercise-cli-nightly.yml). It does nothing unless matrixCasesEnv names a file:
// the generator needs the cobra tree, which only this package can build.
func TestMatrix_WriteRealCases(t *testing.T) {
	path := os.Getenv(matrixCasesEnv)
	if path == "" {
		return
	}
	cases, census := matrix.Generate(matrixTree(), matrix.SubstrateReal)
	b, err := json.MarshalIndent(matrix.CaseFile{Schema: matrix.CaseFileSchema, Census: census, Cases: cases}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote %d substrate-2 cases over %d commands to %s", census.Cases, census.Commands, path)
}
