// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/spf13/cobra"
)

// ── the example reader ────────────────────────────────────────────────────────────────────────

// TestSplitWords_QuotesPipesAndEscapes groups quoted words, splits a pipe off and keeps an escaped space.
func TestSplitWords_QuotesPipesAndEscapes(t *testing.T) {
	got, err := splitWords(`printf %s "$KEY" | alethia gadgets create "Ops on-call" --url 'https://x/y z' a\ b`)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"printf", "%s", "$KEY", "|", "alethia", "gadgets", "create", "Ops on-call", "--url", "https://x/y z", "a b"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("splitWords = %q, want %q", got, want)
	}
	if _, err := splitWords(`alethia "open`); err == nil {
		t.Error("an unterminated quote was accepted")
	}
}

// exampleCmd is a command with a value flag, a bool flag and a shorthand, for the reader's tests.
var exampleCmd = Command{
	Path: "alethia gadgets create",
	Flags: []Flag{
		{Name: "url", Type: "string", TakesValue: true, Scope: ScopeLocal},
		{Name: "yes", Shorthand: "y", Type: "bool", Scope: ScopeLocal},
		{Name: "type", Shorthand: "t", Type: "string", TakesValue: true, Scope: ScopeLocal},
	},
}

// exampleGlobals are root flags for the reader's tests.
var exampleGlobals = []Flag{{Name: "output", Shorthand: "o", Type: "string", TakesValue: true, Scope: ScopeGlobal}}

// TestParseExample_GroupsFlagsWithTheirValues takes the last pipeline stage, drops env assignments and pairs each value flag with its value.
func TestParseExample_GroupsFlagsWithTheirValues(t *testing.T) {
	ex, err := ParseExample("alethia", exampleCmd, exampleGlobals,
		`echo "$T" | ALETHIA_X=1 alethia gadgets create "Ops on-call" --url https://h -y -t webhook -o json --unknown`)
	if err != nil {
		t.Fatal(err)
	}
	if !ex.Piped {
		t.Error("a piped example was not marked piped")
	}
	var got []string
	for _, it := range ex.Items {
		got = append(got, it.Flag+"="+strings.Join(it.Words, " "))
	}
	want := []string{"=Ops on-call", "url=--url https://h", "yes=-y", "type=-t webhook", "output=-o json", "unknown=--unknown"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("items = %q, want %q", got, want)
	}
	if pos := ex.Positionals(); !reflect.DeepEqual(pos, []int{0}) {
		t.Errorf("positionals = %v, want [0]", pos)
	}
	if w := ex.WithoutFlag("yes"); slices.Contains(w, "-y") {
		t.Errorf("WithoutFlag(yes) kept -y: %q", w)
	}
	if w := ex.Without(0); slices.Contains(w, "Ops on-call") {
		t.Errorf("Without(0) kept the positional: %q", w)
	}
}

// TestParseExample_RefusesAnotherCommandsExample refuses a line that is not an example of the command.
func TestParseExample_RefusesAnotherCommandsExample(t *testing.T) {
	for _, line := range []string{"alethia gadgets list", "kubectl get pods", "alethia gadgets"} {
		if _, err := ParseExample("alethia", exampleCmd, exampleGlobals, line); err == nil {
			t.Errorf("%q was read as an example of %q", line, exampleCmd.Path)
		}
	}
}

// ── the tree reader ───────────────────────────────────────────────────────────────────────────

// syntheticTree builds a small cobra tree with every shape FromCobra and Generate distinguish.
func syntheticTree(t *testing.T) Tree {
	t.Helper()
	run := func(*cobra.Command, []string) {}
	root := &cobra.Command{Use: "alethia", Run: run}
	root.PersistentFlags().StringP("output", "o", "table", "")
	root.PersistentFlags().String("token", "", "")
	root.PersistentFlags().Bool("debug", false, "")
	root.PersistentFlags().Bool("no-input", false, "")

	group := &cobra.Command{Use: "widget"}
	group.PersistentFlags().String("env", "", "")
	create := &cobra.Command{Use: "create <name> [region]", Run: run}
	create.Flags().Int("replicas", 1, "")
	create.Flags().Bool("wait", false, "")
	del := &cobra.Command{Use: "delete [widget]", Run: run}
	del.Flags().BoolP("yes", "y", false, "")
	group.AddCommand(create, del)

	dump := &cobra.Command{Use: "dump", Run: run}
	dump.Flags().String("output", "", "a file")
	hidden := &cobra.Command{Use: "zebra", Hidden: true, Run: run}
	root.AddCommand(group, dump, hidden)
	root.InitDefaultHelpCmd()
	root.InitDefaultCompletionCmd()

	reg := cmdmeta.NewRegistry(nil, []cmdmeta.Meta{
		{Path: "alethia widget create", Mutates: true, LongRunning: true, Output: cmdmeta.OutputTable,
			Examples: []cmdmeta.Example{{Cmd: "alethia widget create web eu --replicas 2"}}},
		{Path: "alethia widget delete", Mutates: true, Destructive: true, Idempotent: true, Output: cmdmeta.OutputNone,
			Examples: []cmdmeta.Example{{Cmd: "alethia widget delete web"}, {Cmd: "alethia widget delete web --yes"}}},
		{Path: "alethia dump", Output: cmdmeta.OutputDocument, Examples: []cmdmeta.Example{{Cmd: "alethia dump --output x.yaml"}}},
		{Path: "alethia zebra", Output: cmdmeta.OutputSecret},
	})
	return FromCobra(root, reg.Lookup)
}

// TestFromCobra_ReadsTheRunnableSurface reads runnable commands, positionals, scoped flags and a shadowed --output from a cobra tree.
func TestFromCobra_ReadsTheRunnableSurface(t *testing.T) {
	tree := syntheticTree(t)
	var paths []string
	for _, c := range tree.Commands {
		paths = append(paths, c.Path)
	}
	want := []string{"alethia dump", "alethia widget create", "alethia widget delete", "alethia zebra"}
	if !reflect.DeepEqual(paths, want) {
		t.Fatalf("commands = %q, want %q (cobra's help and completion are not the CLI's surface; a hidden command still runs)", paths, want)
	}
	create := tree.Commands[1]
	if !reflect.DeepEqual(create.Positionals, []Positional{{Name: "name", Required: true}, {Name: "region"}}) {
		t.Errorf("positionals = %+v", create.Positionals)
	}
	var names []string
	for _, f := range create.Flags {
		names = append(names, string(f.Scope)+":"+f.Name)
	}
	if !reflect.DeepEqual(names, []string{"inherited:env", "local:replicas", "local:wait"}) {
		t.Errorf("flags = %q: the root's globals are listed once, not per command", names)
	}
	if !tree.Commands[0].OutputShadowed || tree.Commands[1].OutputShadowed {
		t.Error("only `dump` declares its own --output")
	}
	if g, ok := tree.Global("output"); !ok || !g.TakesValue || g.Shorthand != "o" {
		t.Errorf("global output = %+v", g)
	}
	if f, _ := create.Flag("wait"); f.TakesValue {
		t.Error("a bool flag does not take the next word")
	}
}

// ── the generator ─────────────────────────────────────────────────────────────────────────────

// TestGenerate_IsDeterministicWithUniqueIDs generates the same cases twice over one tree, with unique ids.
func TestGenerate_IsDeterministicWithUniqueIDs(t *testing.T) {
	a, _ := Generate(syntheticTree(t), SubstrateFake)
	b, _ := Generate(syntheticTree(t), SubstrateFake)
	if !reflect.DeepEqual(a, b) {
		t.Fatal("two runs over one tree generated different cases")
	}
	seen := map[string]bool{}
	for _, c := range a {
		if seen[c.ID] {
			t.Errorf("id %s twice", c.ID)
		}
		seen[c.ID] = true
		if len(c.Args) == 0 || c.Runs < 1 || c.Fake == "" {
			t.Errorf("%s is incomplete: %+v", c.ID, c)
		}
	}
}

// casesOf returns the cases of one command and class.
func casesOf(cases []Case, command string, class Class) []Case {
	var out []Case
	for _, c := range cases {
		if c.Command == command && c.Class == class {
			out = append(out, c)
		}
	}
	return out
}

// TestGenerate_DerivesEachClassFromTheTree derives every class, and each class's expectation, from the tree and the registry.
func TestGenerate_DerivesEachClassFromTheTree(t *testing.T) {
	cases, census := Generate(syntheticTree(t), SubstrateFake)
	for _, class := range Classes {
		if census.ByClass[class] == 0 {
			t.Errorf("no %s case", class)
		}
	}
	if census.Commands != 4 || census.CommandsWithCases != 4 {
		t.Errorf("census = %+v", census)
	}

	// missing_arg: dropping "web" leaves one positional where <name> requires one, so no usage
	// error is owed; dropping both is not generated from one example. Dropping "eu" likewise.
	if got := casesOf(cases, "widget create", ClassMissingArg); len(got) != 2 {
		t.Errorf("widget create missing_arg = %d cases, want 2", len(got))
	}
	// A typed flag's bad value must be refused as a flag error.
	for _, c := range casesOf(cases, "widget create", ClassBadFlagValue) {
		if strings.Contains(c.Note, "replicas") && (!reflect.DeepEqual(c.Expect.Exits, []int{8}) || c.Expect.Code != "invalid_flag") {
			t.Errorf("--replicas bad value expects %+v, want exit 8, invalid_flag", c.Expect)
		}
	}
	// A string flag gets a bad shape and an injection.
	envCases := 0
	for _, c := range casesOf(cases, "widget create", ClassBadFlagValue) {
		if strings.Contains(c.Note, "--env") {
			envCases++
		}
	}
	if envCases != 2 {
		t.Errorf("--env got %d bad-value cases, want 2", envCases)
	}
	// no_input on a destructive command with --yes: the example with --yes, without it.
	ni := casesOf(cases, "widget delete", ClassNoInput)
	if len(ni) != 1 || !reflect.DeepEqual(ni[0].Expect.Exits, []int{9, 6, 8}) || slices.Contains(ni[0].Args, "--yes") || !slices.Contains(ni[0].Args, "--no-input") {
		t.Errorf("widget delete no_input = %+v", ni)
	}
	// not_found on an idempotent delete may succeed: the subject is already gone.
	nf := casesOf(cases, "widget delete", ClassNotFound)
	if len(nf) != 1 || !reflect.DeepEqual(nf[0].Expect.Exits, []int{6, 0}) || nf[0].Fake != FakeNotFound {
		t.Errorf("widget delete not_found = %+v", nf)
	}
	// a case about something other than the confirmation gets past it: --yes is added once.
	for _, class := range []Class{ClassNotFound, ClassForbidden, ClassJSON} {
		for _, c := range casesOf(cases, "widget delete", class) {
			if n := len(slices.DeleteFunc(slices.Clone(c.Args), func(a string) bool { return a != "--yes" && a != "-y" })); n != 1 {
				t.Errorf("%s carries %d confirmations, want 1: %v", c.ID, n, c.Args)
			}
		}
	}
	// interrupt only where a job is queued, with --wait added.
	in := casesOf(cases, "widget create", ClassInterrupt)
	if len(in) != 1 || !in[0].Interrupt || in[0].Fake != FakeStall || !slices.Contains(in[0].Args, "--wait") {
		t.Errorf("widget create interrupt = %+v", in)
	}
	if len(casesOf(cases, "dump", ClassInterrupt)) != 0 {
		t.Error("an interrupt case for a command that queues nothing")
	}
	// json: none for a command whose --output is a file; two otherwise.
	if len(casesOf(cases, "dump", ClassJSON)) != 0 || len(casesOf(cases, "widget create", ClassJSON)) != 2 {
		t.Error("json cases are wrong for a shadowed or an ordinary --output")
	}
	// idempotent only for a mutating, idempotent command, run twice.
	id := casesOf(cases, "widget delete", ClassIdempotent)
	if len(id) != 1 || id[0].Runs != 2 || !id[0].Expect.SameTwice {
		t.Errorf("widget delete idempotent = %+v", id)
	}
	// forbidden carries the second organization's token.
	fb := casesOf(cases, "dump", ClassForbidden)
	if len(fb) != 1 || !slices.Contains(fb[0].Args, SecondOrgToken) || fb[0].Fake != FakeForbidden {
		t.Errorf("dump forbidden = %+v", fb)
	}
	// unknown_flag is a usage error; under a shadowed --output it cannot ask for json.
	uf := casesOf(cases, "dump", ClassUnknownFlag)
	if len(uf) != 1 || uf[0].JSON || !reflect.DeepEqual(uf[0].Expect.Exits, []int{8}) {
		t.Errorf("dump unknown_flag = %+v", uf)
	}
}

// TestGenerate_RealSubstrateNeedsNoFaultInjection leaves fault injection and job-producing success cases out of substrate 2.
func TestGenerate_RealSubstrateNeedsNoFaultInjection(t *testing.T) {
	cases, census := Generate(syntheticTree(t), SubstrateReal)
	for _, c := range cases {
		if c.Class == ClassJSON && c.Fake == FakeUnavailable {
			t.Errorf("%s injects a 503 into the real console", c.ID)
		}
		if c.Class == ClassForbidden && len(c.Expect.Exits) > 0 {
			t.Errorf("%s expects an exit the real console's answer decides", c.ID)
		}
	}
	nf := casesOf(cases, "widget delete", ClassNotFound)
	if len(nf) != 1 || !slices.Contains(nf[0].Args, MissingRef) {
		t.Errorf("real not_found = %+v", nf)
	}
	if len(casesOf(cases, "widget create", ClassValid)) != 0 {
		t.Error("a job-producing command's valid case runs in substrate 2 without a runner")
	}
	if len(census.Inapplicable) == 0 {
		t.Error("the census records no gap")
	}
}

// ── the contract ──────────────────────────────────────────────────────────────────────────────

// rules returns the rules of the violations.
func rules(vs []Violation) []Rule {
	var out []Rule
	for _, v := range vs {
		out = append(out, v.Rule)
	}
	return out
}

// errLine is one json error object as the CLI writes it.
func errLine(code string, class string, exit int) string {
	return fmt.Sprintf(`{"error":{"code":%q,"class":%q,"exit_code":%d,"message":"m"},"schema":"alethia.error/v1"}`+"\n", code, class, exit)
}

// TestCheck_ACleanFailurePasses accepts a failure that follows the contract.
func TestCheck_ACleanFailurePasses(t *testing.T) {
	c := Case{ID: "x#not_found-1", Command: "x", Class: ClassNotFound, JSON: true, Expect: Expect{Exits: []int{6}, OnlyIfRequested: true}}
	if vs := Check(c, []Outcome{{Exit: 6, Requests: 1, Stderr: errLine("not_found", "not_found", 6)}}, nil); len(vs) > 0 {
		t.Errorf("a clean failure broke %v", vs)
	}
}

// TestCheck_PlantedStdoutOnFailureIsCaught catches output on stdout from a failing command.
func TestCheck_PlantedStdoutOnFailureIsCaught(t *testing.T) {
	c := Case{ID: "x#valid-1", Command: "x", Class: ClassValid}
	vs := Check(c, []Outcome{{Exit: 6, Stdout: "NAME\nweb\n", Stderr: "✗ not found\n"}}, nil)
	if !slices.Contains(rules(vs), RuleStdoutOnFailure) {
		t.Errorf("a failure with output on stdout passed: %v", vs)
	}
}

// TestCheck_PlantedExitOneIsCaught catches the unclassified exit 1.
func TestCheck_PlantedExitOneIsCaught(t *testing.T) {
	c := Case{ID: "x#valid-1", Command: "x", Class: ClassValid}
	vs := Check(c, []Outcome{{Exit: 1, Stderr: "✗ something\n"}}, nil)
	if !slices.Contains(rules(vs), RuleUnclassified) {
		t.Errorf("exit 1 passed: %v", vs)
	}
}

// TestCheck_EachClause drives every clause of the contract with one outcome that breaks it.
func TestCheck_EachClause(t *testing.T) {
	jsonCase := Case{ID: "x#json-1", Command: "x", Class: ClassJSON, JSON: true, Expect: Expect{JSONStdout: true}}
	for _, tc := range []struct {
		name string
		c    Case
		o    []Outcome
		want Rule
	}{
		{"hang", jsonCase, []Outcome{{TimedOut: true, Exit: -1, Signal: "killed"}}, RuleHang},
		{"exit outside the table", jsonCase, []Outcome{{Exit: 42, Stderr: errLine("x", "unclassified", 42)}}, RuleExitTable},
		{"exit 2 outside plan", jsonCase, []Outcome{{Exit: 2, Stderr: "✗ boom\n"}}, RuleExitTable},
		{"plan's own exit 1 with output on stdout", Case{ID: "plan#valid-1", Command: "plan", Class: ClassValid}, []Outcome{{Exit: 1, Stdout: "x", Stderr: "✗ boom\n"}}, RuleStdoutOnFailure},
		{"panic", jsonCase, []Outcome{{Exit: 2, Stderr: "panic: boom\n\ngoroutine 1 [running]:\n"}}, RulePanic},
		{"token on stderr", jsonCase, []Outcome{{Exit: 0, Stdout: "{}", Stderr: "Authorization: Bearer " + TokenCanary}}, RuleCanary},
		{"injection", jsonCase, []Outcome{{Exit: 0, Stdout: "{}", Injected: true}}, RuleInjection},
		{"nothing on stderr", Case{ID: "x#valid-1", Command: "x", Class: ClassValid}, []Outcome{{Exit: 6}}, RuleNoError},
		{"two error objects", jsonCase, []Outcome{{Exit: 6, Stderr: errLine("not_found", "not_found", 6) + errLine("not_found", "not_found", 6)}}, RuleEnvelope},
		{"envelope disagrees with the exit", jsonCase, []Outcome{{Exit: 6, Stderr: errLine("not_found", "not_found", 7)}}, RuleEnvelope},
		{"class does not own the exit", jsonCase, []Outcome{{Exit: 6, Stderr: errLine("conflict", "conflict", 6)}}, RuleEnvelope},
		{"stdout not json", jsonCase, []Outcome{{Exit: 0, Stdout: "NAME\nweb\n"}}, RuleJSONStdout},
		{"error object on success", jsonCase, []Outcome{{Exit: 0, Stdout: "{}", Stderr: errLine("internal", "unclassified", 1)}}, RuleErrorOnSuccess},
		{"wrong exit", Case{ID: "x#unknown_flag-1", Command: "x", Class: ClassUnknownFlag, Expect: Expect{Exits: []int{8}}}, []Outcome{{Exit: 6, Stderr: "e"}}, RuleWrongExit},
		{"wrong code", Case{ID: "x#unknown_flag-1", Command: "x", Class: ClassUnknownFlag, JSON: true, Expect: Expect{Exits: []int{8}, Code: "invalid_flag"}},
			[]Outcome{{Exit: 8, Stderr: errLine("invalid_usage", "usage", 8)}}, RuleWrongCode},
		{"interrupt left a file", Case{ID: "x#interrupt-1", Command: "x", Class: ClassInterrupt, Interrupt: true, Expect: Expect{Exits: []int{130}}},
			[]Outcome{{Exit: -1, Signal: "interrupt", Leftovers: []string{"home/.config/alethia/.credentials-123"}}}, RuleHalfWritten},
		{"not idempotent", Case{ID: "x#idempotent-1", Command: "x", Class: ClassIdempotent, Runs: 2, Expect: Expect{SameTwice: true}},
			[]Outcome{{Exit: 0}, {Exit: 7, Stderr: "already exists"}}, RuleNotIdempotent},
	} {
		if got := rules(Check(tc.c, tc.o, []string{TokenCanary})); !slices.Contains(got, tc.want) {
			t.Errorf("%s: rules %v, want %s", tc.name, got, tc.want)
		}
	}
}

// TestCheck_WhatTheContractAllows accepts the outcomes the contract allows on purpose.
func TestCheck_WhatTheContractAllows(t *testing.T) {
	for _, tc := range []struct {
		name string
		c    Case
		o    Outcome
	}{
		{"plan's own exit 2 with the plan on stdout", Case{ID: "plan#valid-1", Command: "plan", Class: ClassValid}, Outcome{Exit: 2, Stdout: "plan", Stderr: "refused"}},
		{"plan's own exit 1 for a file it cannot read", Case{ID: "plan#json-1", Command: "plan", Class: ClassJSON, JSON: true}, Outcome{Exit: 1, Stderr: errLine("manifest_not_found", "unclassified", 1)}},
		{"SIGINT ending an interrupt case", Case{ID: "x#interrupt-1", Command: "x", Class: ClassInterrupt, Interrupt: true, Expect: Expect{Exits: []int{130}}}, Outcome{Exit: -1, Signal: "interrupt"}},
		{"a handled SIGINT", Case{ID: "x#interrupt-1", Command: "x", Class: ClassInterrupt, Interrupt: true, Expect: Expect{Exits: []int{130}}}, Outcome{Exit: 130, Stderr: "interrupted"}},
		{"a local command meeting no 404", Case{ID: "x#not_found-1", Command: "x", Class: ClassNotFound, Expect: Expect{Exits: []int{6}, OnlyIfRequested: true}}, Outcome{Exit: 0}},
		{"JSON lines on success", Case{ID: "x#json-1", Command: "x", Class: ClassJSON, JSON: true, Expect: Expect{JSONStdout: true}}, Outcome{Exit: 0, Stdout: "{\"a\":1}\n{\"a\":2}\n"}},
		{"a document under -o json", Case{ID: "x#json-1", Command: "x", Class: ClassJSON, JSON: true}, Outcome{Exit: 0, Stdout: "kind: Project\n"}},
	} {
		if vs := Check(tc.c, []Outcome{tc.o}, []string{TokenCanary}); len(vs) > 0 {
			t.Errorf("%s: %v", tc.name, vs)
		}
	}
}

// ── the planted CLI, end to end ───────────────────────────────────────────────────────────────

// plantedEnv selects the planted behaviour of TestPlantedCLI.
const plantedEnv = "ALETHIA_MATRIX_PLANTED"

// TestPlantedCLI is a stand-in CLI with one planted defect per mode. It does nothing unless
// plantedEnv is set, which only TestRun_PlantedDefectsAreCaught does.
func TestPlantedCLI(t *testing.T) {
	switch os.Getenv(plantedEnv) {
	case "":
		return
	case "clean":
		fmt.Fprint(os.Stderr, errLine("not_found", "not_found", 6))
		os.Exit(6)
	case "stdout-on-failure":
		fmt.Fprint(os.Stdout, "NAME\nweb\n")
		fmt.Fprint(os.Stderr, errLine("not_found", "not_found", 6))
		os.Exit(6)
	case "exit-1":
		fmt.Fprint(os.Stderr, errLine("internal", "unclassified", 1))
		os.Exit(1)
	case "prompt":
		var answer string
		_, _ = fmt.Fscanln(os.Stdin, &answer)
		time.Sleep(time.Minute)
	case "leak":
		fmt.Fprintln(os.Stderr, "debug: Authorization: Bearer "+os.Getenv("ALETHIA_TOKEN"))
		fmt.Fprint(os.Stdout, "{}\n")
		os.Exit(0)
	}
	os.Exit(0)
}

// TestRun_PlantedDefectsAreCaught runs the planted CLI as a real process and checks that each planted defect is reported.
func TestRun_PlantedDefectsAreCaught(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	c := Case{ID: "x#json-1", Command: "x", Class: ClassJSON, JSON: true, Runs: 1, Expect: Expect{JSONStdout: true}}
	for _, tc := range []struct {
		mode string
		want Rule // empty: no violation
	}{
		{"clean", ""},
		{"stdout-on-failure", RuleStdoutOnFailure},
		{"exit-1", RuleUnclassified},
		{"prompt", RuleHang},
		{"leak", RuleCanary},
	} {
		dir := t.TempDir()
		fake := NewFake(FakeOK)
		o := Run(Invocation{
			Program:  exe,
			Args:     []string{"-test.run=^TestPlantedCLI$"},
			Env:      []string{plantedEnv + "=" + tc.mode, "ALETHIA_TOKEN=" + TokenCanary, "HOME=" + dir},
			Dir:      dir,
			CaseDir:  dir,
			Deadline: 3 * time.Second,
			Requests: fake.Requests,
		})
		fake.Close()
		got := rules(Check(c, []Outcome{o}, []string{TokenCanary}))
		switch {
		case tc.want == "" && len(got) > 0:
			t.Errorf("%s: a clean run broke %v (exit %d, stderr %q)", tc.mode, got, o.Exit, o.Stderr)
		case tc.want != "" && !slices.Contains(got, tc.want):
			t.Errorf("%s: rules %v, want %s (exit %d, stderr %q)", tc.mode, got, tc.want, o.Exit, o.Stderr)
		}
	}
}

// TestRun_InjectionAndLeftoversAreSeen reports the injection marker and ignores files that predate the run.
func TestRun_InjectionAndLeftoversAreSeen(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// The planted mode exits at once; the files below are made before the run, so the run must
	// report the injection marker (present after) and must not report files that predate it.
	if err := os.WriteFile(dir+"/"+PwnedFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir+"/old.tmp", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	o := Run(Invocation{Program: exe, Args: []string{"-test.run=^TestPlantedCLI$"}, Env: []string{plantedEnv + "=clean"},
		Dir: dir, CaseDir: dir, Deadline: 3 * time.Second})
	if !o.Injected {
		t.Error("PwnedFile was not seen")
	}
	if len(o.Leftovers) != 0 {
		t.Errorf("a file that predates the run was reported as left by it: %v", o.Leftovers)
	}
}

// ── the fake control plane ────────────────────────────────────────────────────────────────────

// TestFake_AnswersEachModeAndCounts answers each mode with its status and code, and counts and signals requests.
func TestFake_AnswersEachModeAndCounts(t *testing.T) {
	for mode, status := range map[FakeMode]int{FakeOK: 200, FakeNotFound: 404, FakeForbidden: 403, FakeUnavailable: 503} {
		f := NewFake(mode)
		resp, err := http.Get(f.URL() + "/api/cli/anything")
		if err != nil {
			t.Fatalf("%s: %v", mode, err)
		}
		var body map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if resp.StatusCode != status || f.Requests() != 1 {
			t.Errorf("%s: status %d, %d requests", mode, resp.StatusCode, f.Requests())
		}
		wantCode := string(mode)
		if mode == FakeUnavailable {
			wantCode = "service_unavailable"
		}
		if mode != FakeOK && body["code"] != wantCode {
			t.Errorf("%s: code %v", mode, body["code"])
		}
		select {
		case <-f.FirstRequest():
		default:
			t.Errorf("%s: the first request was not signalled", mode)
		}
		f.Close()
	}
}

// TestFake_StallIsReleasedByClose releases a stalled request when the fake closes.
func TestFake_StallIsReleasedByClose(t *testing.T) {
	f := NewFake(FakeStall)
	done := make(chan struct{})
	go func() {
		resp, err := http.Get(f.URL())
		if err == nil {
			resp.Body.Close()
		}
		close(done)
	}()
	<-f.FirstRequest()
	f.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a stalled request outlived Close")
	}
}

// ── the ledgers ───────────────────────────────────────────────────────────────────────────────

// TestReconcile_BothDirections reports an unlisted violation and a listed entry nothing matched.
func TestReconcile_BothDirections(t *testing.T) {
	known := []Known{
		{Command: "widget create", Class: "*", Rule: RuleUnclassified, Finding: "f1"},
		{Command: "gone", Class: ClassValid, Rule: RuleHang, Finding: "f2"},
	}
	vs := []Violation{
		{Command: "widget create", Class: ClassJSON, Rule: RuleUnclassified},
		{Command: "widget create", Class: ClassValid, Rule: RuleStdoutOnFailure},
	}
	unexpected, stale := Reconcile(vs, known)
	if len(unexpected) != 1 || unexpected[0].Rule != RuleStdoutOnFailure {
		t.Errorf("unexpected = %v", unexpected)
	}
	if len(stale) != 1 || stale[0].Finding != "f2" {
		t.Errorf("stale = %v", stale)
	}
}

// TestKnown_TheCommittedListParses reads the committed known.json and refuses an entry without a finding.
func TestKnown_TheCommittedListParses(t *testing.T) {
	if _, err := LoadKnown(); err != nil {
		t.Fatal(err)
	}
	if _, err := parseKnown([]byte(`{"schema":"alethia.cli-matrix-known/v1","known":[{"command":"x","class":"valid","rule":"hang"}]}`)); err == nil {
		t.Error("an entry naming no finding was accepted")
	}
}

// TestDenominator_IsSortedUniqueAndRooted holds denominator.json to a sorted, unique list of full paths.
func TestDenominator_IsSortedUniqueAndRooted(t *testing.T) {
	list, err := Denominator()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.IsSorted(list) || len(slices.Compact(slices.Clone(list))) != len(list) {
		t.Error("denominator.json is not sorted and unique")
	}
	for _, p := range list {
		if !strings.HasPrefix(p, "alethia ") {
			t.Errorf("%q does not start with the root's name: the inventory matches the quoted full path", p)
		}
	}
}
