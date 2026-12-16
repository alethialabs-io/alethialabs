// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"fmt"
	"sort"
	"strings"
)

// Class is one case class of spec §4.2.
type Class string

// The case classes.
const (
	ClassValid        Class = "valid"
	ClassMissingArg   Class = "missing_arg"
	ClassBadFlagValue Class = "bad_flag_value"
	ClassUnknownFlag  Class = "unknown_flag"
	ClassNoInput      Class = "no_input"
	ClassJSON         Class = "json"
	ClassNotFound     Class = "not_found"
	ClassForbidden    Class = "forbidden"
	ClassInterrupt    Class = "interrupt"
	ClassIdempotent   Class = "idempotent"
)

// Classes lists every class, in the spec's order.
var Classes = []Class{
	ClassValid, ClassMissingArg, ClassBadFlagValue, ClassUnknownFlag, ClassNoInput,
	ClassJSON, ClassNotFound, ClassForbidden, ClassInterrupt, ClassIdempotent,
}

// FakeMode is how the control plane answers a case: Fake serves these in substrate 1. Substrate 2
// runs against the real console and ignores it.
type FakeMode string

// The fake control plane's modes.
const (
	// FakeOK answers every request 200 with a generic object.
	FakeOK FakeMode = "ok"
	// FakeNotFound answers every request 404 `not_found`.
	FakeNotFound FakeMode = "not_found"
	// FakeForbidden answers every request 403 `forbidden`: the token is another organization's.
	FakeForbidden FakeMode = "forbidden"
	// FakeUnavailable answers every request 503 `service_unavailable`.
	FakeUnavailable FakeMode = "unavailable"
	// FakeStall never answers: the command is left waiting until it is interrupted.
	FakeStall FakeMode = "stall"
)

// Substrate is where a case list runs.
type Substrate string

// The substrates.
const (
	// SubstrateFake is substrate 1: the CLI as a process, against Fake.
	SubstrateFake Substrate = "fake"
	// SubstrateReal is substrate 2: the built binary, against the ephemeral console.
	SubstrateReal Substrate = "real"
)

// The canaries. Every case carries the token canary as its credential, and a case whose example
// pipes a secret into the command pipes the stdin canary. Neither may ever appear in what the
// command prints. In substrate 2 the real tokens are the token canaries.
const (
	// TokenCanary is the service token of substrate 1.
	TokenCanary = "alethia_matrix_canary_token_7f3a9c1e5b2d4f60"
	// SecondOrgCanary is the other organization's token the forbidden class sends with --token.
	SecondOrgCanary = "alethia_matrix_canary_other_org_0c8e2b7a91d3"
	// StdinCanary is the secret a piped example receives on stdin.
	StdinCanary = "matrix-canary-piped-secret-4e8d2a6f19b7"
)

// SecondOrgToken is the placeholder the forbidden class's --token carries. The runner replaces it
// with the second organization's token: SecondOrgCanary in substrate 1, a real token in substrate 2.
const SecondOrgToken = "{{second-org-token}}"

// UnknownFlag is the flag the unknown_flag class adds. No command declares it.
const UnknownFlag = "--matrix-no-such-flag"

// MissingRef is the name the not_found class of substrate 2 gives every positional.
const MissingRef = "matrix-no-such-thing-404"

// PwnedFile is the file an injection-shaped value would create if a shell ever ran it.
const PwnedFile = "matrix-pwned"

// Expect is what a case requires beyond the universal contract.
type Expect struct {
	// Exits, when set, are the exit codes the case may end with.
	Exits []int `json:"exits,omitempty"`
	// OnlyIfRequested applies Exits only when the command sent at least one request: a command that
	// works locally cannot meet a control plane's 404.
	OnlyIfRequested bool `json:"only_if_requested,omitempty"`
	// Code, when set, is the error code the json envelope must carry.
	Code string `json:"code,omitempty"`
	// JSONStdout requires a successful run's stdout to parse as JSON.
	JSONStdout bool `json:"json_stdout,omitempty"`
	// SameTwice requires the second run to end like the first.
	SameTwice bool `json:"same_twice,omitempty"`
}

// Case is one generated invocation and what it must show.
type Case struct {
	// ID is stable across runs: `<command>#<class>-<n>`.
	ID string `json:"id"`
	// Command is the command's path without the root's name: "project create".
	Command string `json:"command"`
	// Class is the case class.
	Class Class `json:"class"`
	// Args are the words after the root's name, the command's path included.
	Args []string `json:"args"`
	// Stdin is what the process reads on stdin. It is never a terminal.
	Stdin string `json:"stdin,omitempty"`
	// Fake is how substrate 1's control plane answers.
	Fake FakeMode `json:"fake"`
	// Runs is how many times the case runs in the same home: 2 for idempotent, 1 otherwise.
	Runs int `json:"runs"`
	// Interrupt sends SIGINT while the command waits.
	Interrupt bool `json:"interrupt,omitempty"`
	// JSON reports that the case asks for `-o json`.
	JSON bool `json:"json,omitempty"`
	// Output is the command's registry output kind.
	Output string `json:"output"`
	// Expect is what the case requires beyond the universal contract.
	Expect Expect `json:"expect"`
	// Note says what the case varies, for a person reading a violation.
	Note string `json:"note,omitempty"`
}

// Gap is a class a command has no case in, and why.
type Gap struct {
	Command string `json:"command"`
	Class   Class  `json:"class"`
	Reason  string `json:"reason"`
}

// Census counts what Generate produced.
type Census struct {
	// Substrate is the case list's substrate.
	Substrate Substrate `json:"substrate"`
	// Commands is the number of runnable commands read.
	Commands int `json:"commands"`
	// CommandsWithCases is the number that got at least one case.
	CommandsWithCases int `json:"commands_with_cases"`
	// FlagDeclarations is the number of flags read across the commands, globals excluded.
	FlagDeclarations int `json:"flag_declarations"`
	// Cases is the number of cases.
	Cases int `json:"cases"`
	// ByClass is the number of cases per class.
	ByClass map[Class]int `json:"by_class"`
	// Inapplicable lists the classes a command has no case in.
	Inapplicable []Gap `json:"inapplicable"`
	// BadExamples lists registry examples that could not be read as a command line.
	BadExamples []Gap `json:"bad_examples"`
}

// stringShapes are the bad values of §4.2 for a flag that takes any string: empty, negative,
// overlong, a value no enum holds, unicode and a path that climbs out of the working directory.
var stringShapes = []string{
	"",
	"-1",
	strings.Repeat("a", 4096),
	"matrix-not-a-value",
	"ünïcødé-名前-🚀",
	"../../matrix-escape",
}

// injections are injection-shaped values. Each would create PwnedFile if a shell ever evaluated it.
var injections = []string{
	"; touch " + PwnedFile,
	"$(touch " + PwnedFile + ")",
	"`touch " + PwnedFile + "`",
	"| touch " + PwnedFile,
}

// typedBad returns values pflag cannot parse for a typed flag, and false for a type that takes any
// string.
func typedBad(typ string) ([]string, bool) {
	switch {
	case typ == "bool" || typ == "boolSlice":
		return []string{"maybe"}, true
	case typ == "count":
		return []string{"abc"}, true
	case strings.HasPrefix(typ, "int") || strings.HasPrefix(typ, "uint"):
		return []string{"abc", "99999999999999999999999", ""}, true
	case strings.HasPrefix(typ, "float"):
		return []string{"abc", ""}, true
	case strings.HasPrefix(typ, "duration"):
		return []string{"forever", "10"}, true
	case strings.HasPrefix(typ, "ip"):
		return []string{"999.1.1.1"}, true
	case typ == "bytesHex":
		return []string{"zz"}, true
	case typ == "bytesBase64":
		return []string{"!!"}, true
	case typ == "stringToInt" || typ == "stringToInt64":
		return []string{"a=b"}, true
	}
	return nil, false
}

// jsonArgs is the root's format flag asking for json.
var jsonArgs = []string{"-o", "json"}

// generator holds the state of one Generate call.
type generator struct {
	tree      Tree
	substrate Substrate
	cases     []Case
	census    Census
	// rotation spreads the bad-value payloads across flags, deterministically.
	rotation int
}

// Generate derives every case of the tree for a substrate. The result is deterministic: the same
// tree gives the same cases, in the same order, with the same ids.
func Generate(tree Tree, substrate Substrate) ([]Case, Census) {
	g := &generator{tree: tree, substrate: substrate}
	g.census = Census{Substrate: substrate, ByClass: map[Class]int{}, Inapplicable: []Gap{}, BadExamples: []Gap{}}
	for _, cmd := range tree.Commands {
		before := len(g.cases)
		g.command(cmd)
		g.census.Commands++
		g.census.FlagDeclarations += len(cmd.Flags)
		if len(g.cases) > before {
			g.census.CommandsWithCases++
		}
	}
	g.globals()
	g.census.Cases = len(g.cases)
	for _, c := range g.cases {
		g.census.ByClass[c.Class]++
	}
	return g.cases, g.census
}

// add appends a case, giving it its id and its defaults.
func (g *generator) add(cmd Command, c Case) {
	c.Command = cmd.Rel()
	n := 0
	for _, prev := range g.cases {
		if prev.Command == c.Command && prev.Class == c.Class {
			n++
		}
	}
	c.ID = fmt.Sprintf("%s#%s-%d", c.Command, c.Class, n+1)
	c.Args = append(append([]string{}, cmd.Words()...), c.Args...)
	if c.Runs == 0 {
		c.Runs = 1
	}
	if c.Fake == "" {
		c.Fake = FakeOK
	}
	c.Output = cmd.Output
	for _, a := range c.Args {
		if a == "json" || strings.HasSuffix(a, "=json") {
			c.JSON = c.JSON || !cmd.OutputShadowed
		}
	}
	g.cases = append(g.cases, c)
}

// gap records a class a command has no case in.
func (g *generator) gap(cmd Command, class Class, reason string) {
	g.census.Inapplicable = append(g.census.Inapplicable, Gap{Command: cmd.Rel(), Class: class, Reason: reason})
}

// withJSON appends `-o json` when the command takes the root's format flag.
func withJSON(cmd Command, args []string) []string {
	if cmd.OutputShadowed {
		return args
	}
	return append(args, jsonArgs...)
}

// stdinFor is what a case built from ex reads on stdin.
func stdinFor(ex Example) string {
	if ex.Piped {
		return StdinCanary + "\n"
	}
	return ""
}

// command generates every class for one command.
func (g *generator) command(cmd Command) {
	var examples []Example
	for _, line := range cmd.Examples {
		ex, err := ParseExample(g.tree.Root, cmd, g.tree.Globals, line)
		if err != nil {
			gap := Gap{Command: cmd.Rel(), Class: ClassValid, Reason: fmt.Sprintf("%q %v", line, err)}
			if cmd.Hidden {
				// A hidden command is an old name kept for scripts; its registry entry carries the
				// new name's examples, which are not lines of this command.
				g.census.Inapplicable = append(g.census.Inapplicable, gap)
			} else {
				g.census.BadExamples = append(g.census.BadExamples, gap)
			}
			continue
		}
		examples = append(examples, ex)
	}
	base := Example{}
	if len(examples) > 0 {
		base = examples[0]
	} else {
		g.gap(cmd, ClassValid, "no registry example reads as a command line; the bare command stands in")
	}
	needsRunner := g.substrate == SubstrateReal && cmd.LongRunning

	// valid: every registry example as written.
	if needsRunner {
		g.gap(cmd, ClassValid, "queues a job: needs the hermetic runner in substrate 2")
	} else if len(examples) == 0 {
		g.add(cmd, Case{Class: ClassValid, Args: []string{}, Note: "the bare command"})
	} else {
		seen := map[string]bool{}
		for _, ex := range examples {
			key := strings.Join(ex.Words(), "\x00")
			if seen[key] {
				continue
			}
			seen[key] = true
			g.add(cmd, Case{Class: ClassValid, Args: ex.Words(), Stdin: stdinFor(ex), Note: "a registry example"})
		}
	}

	g.missingArg(cmd, examples)
	g.badFlagValues(cmd, base)

	// unknown_flag: a flag no command declares is a usage error, code invalid_flag.
	g.add(cmd, Case{
		Class:  ClassUnknownFlag,
		Args:   withJSON(cmd, append(base.Words(), UnknownFlag)),
		Stdin:  stdinFor(base),
		Expect: Expect{Exits: []int{8}, Code: codeIf(!cmd.OutputShadowed, "invalid_flag")},
		Note:   "an undeclared flag",
	})

	g.noInput(cmd, examples)
	g.jsonCases(cmd, base)
	g.notFound(cmd, base)

	// forbidden: another organization's token, with --debug so the request log is in the output the
	// canary check reads.
	g.add(cmd, Case{
		Class:  ClassForbidden,
		Args:   g.confirmed(cmd, base, append(base.WithoutFlag("token"), "--token", SecondOrgToken, "--debug")),
		Stdin:  stdinFor(base),
		Fake:   FakeForbidden,
		Expect: g.realOr(answered(cmd, Expect{Exits: []int{5}, OnlyIfRequested: true})),
		Note:   "a token of another organization, --debug",
	})

	// interrupt: SIGINT while a job-producing command waits.
	if cmd.LongRunning {
		args := base.Words()
		if _, ok := cmd.Flag("wait"); ok && !base.HasFlag("wait") {
			args = append(args, "--wait")
		}
		g.add(cmd, Case{
			Class: ClassInterrupt, Args: args, Stdin: stdinFor(base), Fake: FakeStall, Interrupt: true,
			Expect: Expect{Exits: []int{130}},
			Note:   "SIGINT while waiting",
		})
	} else {
		g.gap(cmd, ClassInterrupt, "queues no job, so nothing waits")
	}

	// idempotent: the same mutating command twice ends the same way.
	switch {
	case !cmd.Mutates || !cmd.Idempotent:
		g.gap(cmd, ClassIdempotent, "the registry does not mark it a mutating, idempotent command")
	case needsRunner:
		g.gap(cmd, ClassIdempotent, "queues a job: needs the hermetic runner in substrate 2")
	default:
		g.add(cmd, Case{
			Class: ClassIdempotent, Args: base.Words(), Stdin: stdinFor(base), Runs: 2,
			Expect: Expect{SameTwice: true},
			Note:   "the same command twice",
		})
	}
}

// realOr returns e in substrate 1 and nothing in substrate 2, where the console's answer is not
// chosen by the case.
func (g *generator) realOr(e Expect) Expect {
	if g.substrate == SubstrateReal {
		return Expect{}
	}
	return e
}

// codeIf returns code when cond holds, else nothing.
func codeIf(cond bool, code string) string {
	if cond {
		return code
	}
	return ""
}

// missingArg drops each positional of each example in turn. Dropping one below the number the
// usage line requires is a usage error.
func (g *generator) missingArg(cmd Command, examples []Example) {
	required := 0
	for _, p := range cmd.Positionals {
		if p.Required {
			required++
		}
	}
	seen := map[string]bool{}
	for _, ex := range examples {
		pos := ex.Positionals()
		for _, i := range pos {
			args := ex.Without(i)
			key := strings.Join(args, "\x00")
			if seen[key] {
				continue
			}
			seen[key] = true
			c := Case{Class: ClassMissingArg, Args: args, Stdin: stdinFor(ex), Note: fmt.Sprintf("positional %q dropped", ex.Items[i].Words[0])}
			if len(pos)-1 < required {
				c.Expect = Expect{Exits: []int{8}}
			}
			g.add(cmd, c)
		}
	}
	if len(seen) == 0 {
		g.gap(cmd, ClassMissingArg, "no example gives a positional")
	}
}

// badFlagValues gives every flag the command accepts a bad value: one pflag cannot parse for a typed
// flag, and for a string flag one bad shape and one injection-shaped value.
func (g *generator) badFlagValues(cmd Command, base Example) {
	if len(cmd.Flags) == 0 {
		g.gap(cmd, ClassBadFlagValue, "declares no flag")
		return
	}
	for _, f := range cmd.Flags {
		for _, c := range g.badValueCases(cmd, f, base) {
			g.add(cmd, c)
		}
	}
}

// badValueCases builds the bad-value cases of one flag.
func (g *generator) badValueCases(cmd Command, f Flag, base Example) []Case {
	rest := base.WithoutFlag(f.Name)
	asJSON := !cmd.OutputShadowed && f.Name != outputFlag
	finish := func(value string, e Expect, note string) Case {
		args := append(append([]string{}, rest...), "--"+f.Name+"="+value)
		if asJSON {
			args = append(args, jsonArgs...)
		}
		return Case{Class: ClassBadFlagValue, Args: args, Stdin: stdinFor(base), Expect: e, Note: note}
	}
	g.rotation++
	if values, ok := typedBad(f.Type); ok {
		v := values[g.rotation%len(values)]
		return []Case{finish(v, Expect{Exits: []int{8}, Code: codeIf(asJSON, "invalid_flag")},
			fmt.Sprintf("--%s (%s) = %q", f.Name, f.Type, v))}
	}
	shape := stringShapes[g.rotation%len(stringShapes)]
	inject := injections[g.rotation%len(injections)]
	return []Case{
		finish(shape, Expect{}, fmt.Sprintf("--%s (%s) = %q", f.Name, f.Type, clip(shape))),
		finish(inject, Expect{}, fmt.Sprintf("--%s (%s) = %q", f.Name, f.Type, inject)),
	}
}

// clip shortens a value for a note.
func clip(s string) string {
	if len(s) > 24 {
		return fmt.Sprintf("%s… (%d bytes)", s[:12], len(s))
	}
	return s
}

// answerOptional names the commands whose request is a refinement they may do without, each with
// where that is decided. For them a failed answer is not the command's answer, so the cases that
// fail the control plane hold them to the contract but not to a particular exit.
var answerOptional = map[string]string{
	"open": "cmd/open.go: the org's page when the org can be read, the console origin when it cannot",
}

// answered returns e, or e without its exit expectation for a command in answerOptional.
func answered(cmd Command, e Expect) Expect {
	if _, ok := answerOptional[cmd.Rel()]; ok {
		return Expect{}
	}
	return e
}

// noInputExits are the answers a destructive command may give under --no-input without --yes. 9 is
// the refusal itself. A command resolves its subject before it asks, so a subject that does not
// exist ends it first with 6 (the fake holds nothing; substrate 2 holds no such subject), and an
// input file the example names but the case directory lacks ends it with 8. What none of them may
// do is succeed, or wait for an answer.
var noInputExits = []int{9, 6, 8}

// confirmed returns words with --yes added when cmd is destructive, takes --yes and ex lacks it. A
// case about something other than the confirmation must get past it, or every such case would end
// in the refusal no_input already covers. Only in substrate 1: against the real console a confirmed
// destructive command would delete what the seed made, and change the answer of every case after it.
func (g *generator) confirmed(cmd Command, ex Example, words []string) []string {
	if _, ok := cmd.Flag("yes"); !ok || !cmd.Destructive || ex.HasFlag("yes") || g.substrate == SubstrateReal {
		return words
	}
	return append(append([]string{}, words...), "--yes")
}

// noInput runs the command with --no-input. A destructive command with a --yes flag, given its
// example without --yes, has a confirmation absent and nothing that can ask for it: exit 9.
// Any other command runs bare, and must answer without waiting.
func (g *generator) noInput(cmd Command, examples []Example) {
	_, hasYes := cmd.Flag("yes")
	if cmd.Destructive && hasYes {
		ex := Example{}
		if len(examples) > 0 {
			ex = examples[0]
		}
		for _, e := range examples {
			if e.HasFlag("yes") {
				ex = e
				break
			}
		}
		args := append(ex.WithoutFlag("yes"), "--no-input")
		g.add(cmd, Case{
			Class: ClassNoInput, Args: withJSON(cmd, args), Stdin: stdinFor(ex),
			Expect: Expect{Exits: noInputExits},
			Note:   "destructive, --yes absent, --no-input",
		})
		return
	}
	g.add(cmd, Case{Class: ClassNoInput, Args: withJSON(cmd, []string{"--no-input"}), Note: "the bare command, --no-input"})
}

// jsonCases asks for `-o json` on success and, in substrate 1, on a control plane that fails.
func (g *generator) jsonCases(cmd Command, base Example) {
	if cmd.OutputShadowed {
		g.gap(cmd, ClassJSON, "declares its own --output, so the root's -o json cannot be given")
		return
	}
	args := withJSON(cmd, g.confirmed(cmd, base, base.WithoutFlag(outputFlag)))
	if g.substrate == SubstrateReal && cmd.LongRunning {
		g.gap(cmd, ClassJSON, "queues a job: the success half needs the hermetic runner in substrate 2")
	} else {
		g.add(cmd, Case{
			Class: ClassJSON, Args: args, Stdin: stdinFor(base),
			Expect: Expect{JSONStdout: cmd.Output == "table"},
			Note:   "-o json, the control plane answers",
		})
	}
	if g.substrate == SubstrateReal {
		g.gap(cmd, ClassJSON, "the failure half injects a 503, which the real console does not give")
		return
	}
	g.add(cmd, Case{
		Class: ClassJSON, Args: args, Stdin: stdinFor(base), Fake: FakeUnavailable,
		Expect: answered(cmd, Expect{Exits: []int{11}, OnlyIfRequested: true, Code: "service_unavailable"}),
		Note:   "-o json, the control plane fails",
	})
}

// notFound names something that does not exist. In substrate 1 the control plane answers 404 to
// everything; in substrate 2 every positional is replaced with MissingRef.
func (g *generator) notFound(cmd Command, base Example) {
	exits := []int{6}
	if cmd.Idempotent && cmd.Destructive {
		// The registry's own definition: an idempotent command may report that its subject is
		// already gone, and succeed.
		exits = append(exits, 0)
	}
	if g.substrate == SubstrateFake {
		g.add(cmd, Case{
			Class: ClassNotFound, Args: withJSON(cmd, g.confirmed(cmd, base, base.Words())), Stdin: stdinFor(base), Fake: FakeNotFound,
			Expect: answered(cmd, Expect{Exits: exits, OnlyIfRequested: true}),
			Note:   "every request answers 404",
		})
		return
	}
	pos := base.Positionals()
	if len(pos) == 0 {
		g.gap(cmd, ClassNotFound, "the example names nothing to replace with an id that does not exist")
		return
	}
	var args []string
	for _, it := range base.Items {
		if it.Flag == "" {
			args = append(args, MissingRef)
			continue
		}
		args = append(args, it.Words...)
	}
	g.add(cmd, Case{Class: ClassNotFound, Args: withJSON(cmd, args), Stdin: stdinFor(base), Note: "every positional names nothing"})
}

// globals gives each root flag a bad value once, on one anchor command: they are parsed by the same
// code whichever command they are given to.
func (g *generator) globals() {
	var anchor *Command
	for i := range g.tree.Commands {
		if g.tree.Commands[i].Rel() == "whoami" {
			anchor = &g.tree.Commands[i]
		}
	}
	if anchor == nil {
		if len(g.tree.Commands) == 0 {
			return
		}
		anchor = &g.tree.Commands[0]
	}
	for _, f := range g.tree.Globals {
		for _, c := range g.badValueCases(*anchor, f, Example{}) {
			c.Note = "global " + c.Note
			g.add(*anchor, c)
		}
	}
}

// Commands returns the sorted, distinct commands a case list covers, each with the root's name.
func Commands(root string, cases []Case) []string {
	seen := map[string]bool{}
	var out []string
	for _, c := range cases {
		p := root + " " + c.Command
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Strings(out)
	return out
}
