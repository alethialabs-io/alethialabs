// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
)

// Outcome is what one run of a case showed.
type Outcome struct {
	// Exit is the process's exit code, or -1 when a signal ended it.
	Exit int `json:"exit"`
	// Signal names the signal that ended the process: "interrupt", or "killed" when the deadline
	// did. Empty when the process exited.
	Signal string `json:"signal,omitempty"`
	// TimedOut reports that the process outlived the case's deadline and was killed.
	TimedOut bool `json:"timed_out,omitempty"`
	// ExitedBeforeInterrupt reports an interrupt case whose process ended before SIGINT was sent.
	ExitedBeforeInterrupt bool `json:"exited_before_interrupt,omitempty"`
	// Requests is how many requests reached the control plane. -1 when it cannot be counted.
	Requests int `json:"requests"`
	// Stdout and Stderr are what the process wrote.
	Stdout string `json:"stdout"`
	Stderr string `json:"stderr"`
	// Leftovers are temporary files the run left behind, relative to the case's directory.
	Leftovers []string `json:"leftovers,omitempty"`
	// Injected reports that PwnedFile exists after the run: a shell evaluated a flag value.
	Injected bool `json:"injected,omitempty"`
	// Millis is how long the run took.
	Millis int64 `json:"millis"`
}

// Rule names one clause of the contract.
type Rule string

// The contract's clauses.
const (
	RuleHang            Rule = "hang"
	RuleExitTable       Rule = "exit-not-in-table"
	RuleUnclassified    Rule = "unclassified-exit"
	RulePanic           Rule = "panic"
	RuleCanary          Rule = "secret-in-output"
	RuleInjection       Rule = "injection-executed"
	RuleStdoutOnFailure Rule = "stdout-on-failure"
	RuleNoError         Rule = "no-error-on-stderr"
	RuleEnvelope        Rule = "error-envelope"
	RuleJSONStdout      Rule = "json-stdout"
	RuleErrorOnSuccess  Rule = "error-on-success"
	RuleWrongExit       Rule = "wrong-exit"
	RuleWrongCode       Rule = "wrong-code"
	RuleHalfWritten     Rule = "interrupt-left-file"
	RuleNotIdempotent   Rule = "not-idempotent"
)

// Violation is one clause a case broke.
type Violation struct {
	Case    string `json:"case"`
	Command string `json:"command"`
	Class   Class  `json:"class"`
	Rule    Rule   `json:"rule"`
	// Run is the run that broke it, from 1.
	Run    int    `json:"run"`
	Detail string `json:"detail"`
}

// String renders a violation on one line.
func (v Violation) String() string {
	return fmt.Sprintf("%s [%s] run %d: %s", v.Case, v.Rule, v.Run, v.Detail)
}

// commandExits are the exit codes two commands own (cmd/plan_exit.go). Every other command uses the
// exit table only. Both document 1 for "the file could not be read or validated" (a pipeline gates
// on it next to 2 and 3), so for them 1 is a stated answer, not the unclassified failure.
var commandExits = map[string][]int{
	"plan":  {1, 2, 3},
	"apply": {1, 2},
}

// interruptExit is the code an interrupted command exits with: 128 + SIGINT.
const interruptExit = clierr.ExitInterrupted

// envelopeSchema is the schema of the json error object (pkg/clierr/render.go).
const envelopeSchema = clierr.Schema

// classExit maps each class of the exit table to its exit code.
func classExit() map[clierr.Class]int {
	out := map[clierr.Class]int{}
	for _, d := range clierr.Classes() {
		out[d.Class] = d.Exit
	}
	return out
}

// inTable reports whether code is in the exit table, success included.
func inTable(code int) bool {
	if code == clierr.ExitOK {
		return true
	}
	for _, d := range clierr.Classes() {
		if d.Exit == code {
			return true
		}
	}
	return false
}

// envelope is the json error object as Check reads it.
type envelope struct {
	Schema string `json:"schema"`
	Error  struct {
		Code     string       `json:"code"`
		Class    clierr.Class `json:"class"`
		ExitCode int          `json:"exit_code"`
		Message  string       `json:"message"`
	} `json:"error"`
}

// envelopes returns every alethia.error/v1 object written as one line of stderr.
func envelopes(stderr string) []envelope {
	var out []envelope
	for _, line := range strings.Split(stderr, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var e envelope
		if json.Unmarshal([]byte(line), &e) == nil && e.Schema == envelopeSchema {
			out = append(out, e)
		}
	}
	return out
}

// parsesAsJSON reports whether s is one JSON document, or JSON lines.
func parsesAsJSON(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return false
	}
	if json.Valid([]byte(s)) {
		return true
	}
	for _, line := range strings.Split(s, "\n") {
		if line = strings.TrimSpace(line); line != "" && !json.Valid([]byte(line)) {
			return false
		}
	}
	return true
}

// panicked reports whether stderr carries a Go panic.
func panicked(stderr string) bool {
	return strings.Contains(stderr, "panic: ") && strings.Contains(stderr, "goroutine ")
}

// snippet is the start of s, on one line, for a violation's detail.
func snippet(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 160 {
		return string(r[:160]) + "…"
	}
	return s
}

// Check holds every run of a case to the contract and returns what it broke. canaries are the
// secrets the case carried; an empty one is ignored.
func Check(c Case, outs []Outcome, canaries []string) []Violation {
	var vs []Violation
	for i, o := range outs {
		run := i + 1
		say := func(rule Rule, format string, args ...any) {
			vs = append(vs, Violation{Case: c.ID, Command: c.Command, Class: c.Class, Rule: rule, Run: run, Detail: fmt.Sprintf(format, args...)})
		}
		checkRun(c, o, canaries, say)
	}
	if c.Expect.SameTwice && len(outs) == 2 && !outs[0].TimedOut && !outs[1].TimedOut && outs[0].Exit != outs[1].Exit {
		vs = append(vs, Violation{Case: c.ID, Command: c.Command, Class: c.Class, Rule: RuleNotIdempotent, Run: 2,
			Detail: fmt.Sprintf("the first run exited %d and the same command again exited %d", outs[0].Exit, outs[1].Exit)})
	}
	return vs
}

// checkRun holds one run to the contract.
func checkRun(c Case, o Outcome, canaries []string, say func(Rule, string, ...any)) {
	if o.TimedOut {
		say(RuleHang, "still running at the deadline with stdin not a terminal (a prompt, or a wait nothing ends); stderr: %s", snippet(o.Stderr))
		return
	}
	for _, canary := range canaries {
		if canary == "" {
			continue
		}
		if strings.Contains(o.Stdout, canary) {
			say(RuleCanary, "a secret the case carried is printed on stdout")
		}
		if strings.Contains(o.Stderr, canary) {
			say(RuleCanary, "a secret the case carried is printed on stderr")
		}
	}
	if o.Injected {
		say(RuleInjection, "%s exists after the run: a flag value was evaluated by a shell", PwnedFile)
	}
	if panicked(o.Stderr) {
		// A panic is the defect; its exit code, its empty error object and the test harness's own
		// line on stdout are what a panic looks like, not further findings.
		say(RulePanic, "the process panicked: %s", snippet(o.Stderr))
		return
	}

	exit := o.Exit
	switch {
	case o.Signal == "interrupt" && c.Interrupt:
		exit = interruptExit
	case o.Signal != "":
		say(RuleExitTable, "ended by signal %s", o.Signal)
		return
	}
	own := slices.Contains(commandExits[c.Command], exit)
	if !inTable(exit) && !own {
		say(RuleExitTable, "exit %d is not in the exit table: %s", exit, snippet(o.Stderr))
	}
	if exit == clierr.ExitUnclassified && !own {
		say(RuleUnclassified, "exit 1, the unclassified failure: %s", snippet(o.Stderr))
	}

	// A command's own 2 and 3 carry a computed plan on stdout; its own 1 is still an error, held to
	// everything an error is held to.
	failed := exit != clierr.ExitOK && (!own || exit == clierr.ExitUnclassified) && o.Signal == ""
	var env []envelope
	if c.JSON {
		env = envelopes(o.Stderr)
	}
	switch {
	case failed:
		if strings.TrimSpace(o.Stdout) != "" {
			say(RuleStdoutOnFailure, "exit %d with %d bytes on stdout: %s", exit, len(o.Stdout), snippet(o.Stdout))
		}
		if strings.TrimSpace(o.Stderr) == "" {
			say(RuleNoError, "exit %d with nothing on stderr", exit)
		}
		if c.JSON {
			checkEnvelope(exit, env, say)
		}
	case exit == clierr.ExitOK && c.JSON:
		if len(env) > 0 {
			say(RuleErrorOnSuccess, "exit 0 with an error object on stderr: %s", env[0].Error.Code)
		}
		if c.Expect.JSONStdout && !parsesAsJSON(o.Stdout) {
			say(RuleJSONStdout, "exit 0 under -o json and stdout is not JSON: %s", snippet(o.Stdout))
		}
	}

	applies := len(c.Expect.Exits) > 0 && (!c.Expect.OnlyIfRequested || o.Requests != 0) && !o.ExitedBeforeInterrupt
	if applies {
		if !slices.Contains(c.Expect.Exits, exit) {
			say(RuleWrongExit, "exit %d, want %v (%d requests): %s", exit, c.Expect.Exits, o.Requests, snippet(o.Stderr))
		} else if c.Expect.Code != "" && c.JSON && failed && len(env) == 1 && env[0].Error.Code != c.Expect.Code {
			say(RuleWrongCode, "code %q, want %q", env[0].Error.Code, c.Expect.Code)
		}
	}
	if c.Interrupt && len(o.Leftovers) > 0 {
		say(RuleHalfWritten, "the interrupted run left %s", strings.Join(o.Leftovers, ", "))
	}
}

// checkEnvelope holds a failed run under -o json to one error object on stderr whose exit_code is
// the process's and whose class owns that code.
func checkEnvelope(exit int, env []envelope, say func(Rule, string, ...any)) {
	if len(env) != 1 {
		say(RuleEnvelope, "want exactly one %s object on stderr, found %d", envelopeSchema, len(env))
		return
	}
	e := env[0].Error
	if e.Code == "" {
		say(RuleEnvelope, "the error object has no code")
	}
	if e.ExitCode != exit {
		say(RuleEnvelope, "the error object says exit_code %d and the process exited %d", e.ExitCode, exit)
	}
	if want, ok := classExit()[e.Class]; ok && want != exit {
		say(RuleEnvelope, "class %q owns exit %d and the process exited %d", e.Class, want, exit)
	} else if !ok {
		say(RuleEnvelope, "class %q is not in the exit table", e.Class)
	}
}
