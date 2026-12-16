// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The local-server half of the MCP matrix (product exercise PX-L4, #9382; wave spec §4.3, "The local
// server").
//
// WHAT IS REAL HERE. The CLI's own command registry (cmd.DocTree, a default build), the selection rule
// (Select), the stdio server (NewServer, Serve) and the argument mapping (Tool.Argv). Each request is a
// raw JSON-RPC line, as a client writes it.
//
// WHAT IS STOOD IN. The command run: a counting runner answers instead of a child process, so "the
// runner never ran" is how a refusal is told apart from a command that ran and failed.
//
// THE MATRIX. Every tool the widest tool set offers is called against a server at EVERY tool set:
// where it is listed it must run its own command; where it is not it must be refused before anything
// runs. That is the cross product the per-set tests in cmd/mcp_test.go do not take.
//
// This is an external test package because it reads the real registry, and cmd imports this package.
package mcp_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/cmd"
	"github.com/alethialabs-io/alethialabs/apps/cli/internal/mcp"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
)

// countingRunner answers every run with a fixed result and records the command lines it was given.
type countingRunner struct {
	mu    sync.Mutex
	argvs [][]string
	res   mcp.Result
}

// Run records argv and returns the fixed result.
func (r *countingRunner) Run(_ context.Context, argv []string) (mcp.Result, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.argvs = append(r.argvs, append([]string(nil), argv...))
	return r.res, nil
}

// runs returns the command lines recorded so far.
func (r *countingRunner) runs() [][]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([][]string(nil), r.argvs...)
}

// lockedBuffer serialises the server's writes, which come from one goroutine per call.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

// Write appends p under the lock.
func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

// String returns everything written.
func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// rpcMessage is one response line.
type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// callResult is a tools/call result.
type callResult struct {
	IsError bool `json:"isError"`
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
}

// text joins a call result's text content.
func (c callResult) text() string {
	parts := make([]string, 0, len(c.Content))
	for _, p := range c.Content {
		parts = append(parts, p.Text)
	}
	return strings.Join(parts, "\n")
}

// serve runs a server offering tools over runner, feeds it lines, and returns its responses by id.
func serve(t *testing.T, tools []mcp.Tool, runner mcp.Runner, lines ...string) map[string]rpcMessage {
	t.Helper()
	var in strings.Builder
	for _, l := range lines {
		in.WriteString(l)
		in.WriteString("\n")
	}
	out := &lockedBuffer{}
	srv := mcp.NewServer(mcp.Options{Name: "alethia", Version: "matrix", Tools: tools, Runner: runner})
	if err := srv.Serve(context.Background(), strings.NewReader(in.String()), out); err != nil {
		t.Fatal(err)
	}
	got := map[string]rpcMessage{}
	sc := bufio.NewScanner(strings.NewReader(out.String()))
	sc.Buffer(make([]byte, 0, 1<<20), 16<<20)
	for sc.Scan() {
		var msg rpcMessage
		if err := json.Unmarshal(sc.Bytes(), &msg); err != nil {
			t.Fatalf("the server wrote a line that is not JSON: %q", sc.Text())
		}
		got[string(msg.ID)] = msg
	}
	return got
}

// callLine is a tools/call request line for tool with arguments args.
func callLine(id int, tool string, args string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":%q,"arguments":%s}}`, id, tool, args)
}

// decodeCall reads a tools/call result, failing when the response is a protocol error.
func decodeCall(t *testing.T, msg rpcMessage) callResult {
	t.Helper()
	if msg.Error != nil {
		t.Fatalf("expected a tool result, got protocol error %d %q", msg.Error.Code, msg.Error.Message)
	}
	var res callResult
	if err := json.Unmarshal(msg.Result, &res); err != nil {
		t.Fatalf("result is not a tools/call result: %s", msg.Result)
	}
	return res
}

// registry returns the default build's command description, refusing an empty one: a matrix over
// nothing is green over nothing.
func registry(t *testing.T) cmdmeta.Document {
	t.Helper()
	_, doc := cmd.DocTree()
	if len(doc.Commands) < 50 {
		t.Fatalf("the registry describes only %d commands — the matrix would be measuring nothing", len(doc.Commands))
	}
	return doc
}

// toolNames returns the tools' names in order.
func toolNames(tools []mcp.Tool) []string {
	out := make([]string, len(tools))
	for i, tool := range tools {
		out[i] = tool.Name
	}
	return out
}

// TestMatrix_EachToolSetListsExactlyWhatSelectOffers lists every tool set over stdio and holds the
// answer to the selection rule, so the server cannot list something the rule does not offer.
func TestMatrix_EachToolSetListsExactlyWhatSelectOffers(t *testing.T) {
	doc := registry(t)
	for _, set := range mcp.ToolSets {
		want := toolNames(mcp.Select(doc, set))
		if len(want) == 0 {
			t.Fatalf("%s offers no tool", set)
		}
		got := serve(t, mcp.Select(doc, set), &countingRunner{}, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
		var list struct {
			Tools []struct {
				Name        string          `json:"name"`
				InputSchema json.RawMessage `json:"inputSchema"`
				Annotations mcp.Annotations `json:"annotations"`
			} `json:"tools"`
		}
		if err := json.Unmarshal(got["1"].Result, &list); err != nil {
			t.Fatalf("%s: tools/list result: %v", set, err)
		}
		listed := make([]string, len(list.Tools))
		for i, tool := range list.Tools {
			listed[i] = tool.Name
			if set == mcp.ToolSetReadOnly && !tool.Annotations.ReadOnlyHint {
				t.Errorf("read-only lists %s without readOnlyHint", tool.Name)
			}
			if set != mcp.ToolSetDestructive && tool.Annotations.DestructiveHint {
				t.Errorf("%s lists %s, which is destructive", set, tool.Name)
			}
		}
		if !slices.Equal(listed, want) {
			t.Errorf("%s lists %v, Select offers %v", set, listed, want)
		}
	}
}

// TestMatrix_EveryDestructiveCommandIsAbsentBelowTheDestructiveSet walks the registry, not the
// tool list: a destructive command that is offered at all is offered only at the destructive set.
func TestMatrix_EveryDestructiveCommandIsAbsentBelowTheDestructiveSet(t *testing.T) {
	doc := registry(t)
	destructive := 0
	for _, c := range doc.Commands {
		if !c.Destructive || mcp.Excluded(c) != "" {
			continue
		}
		name := strings.Join(strings.Fields(c.Path)[1:], "_")
		for _, set := range []mcp.ToolSet{mcp.ToolSetReadOnly, mcp.ToolSetStandard} {
			if slices.Contains(toolNames(mcp.Select(doc, set)), name) {
				t.Errorf("%s offers %s, a destructive command", set, name)
			}
		}
		if slices.Contains(toolNames(mcp.Select(doc, mcp.ToolSetDestructive)), name) {
			destructive++
		}
	}
	if destructive == 0 {
		t.Fatal("the destructive set offers no destructive command — the matrix would be measuring nothing")
	}
}

// TestMatrix_EveryToolIsCallableWhereListedAndRefusedWhereNot is the cross product: each tool of the
// widest set, called against a server at each set.
func TestMatrix_EveryToolIsCallableWhereListedAndRefusedWhereNot(t *testing.T) {
	doc := registry(t)
	all := mcp.Select(doc, mcp.ToolSetDestructive)
	for _, set := range mcp.ToolSets {
		offered := mcp.Select(doc, set)
		listed := toolNames(offered)
		runner := &countingRunner{res: mcp.Result{Stdout: []byte(`{"ok":true}` + "\n")}}
		lines := make([]string, len(all))
		for i, tool := range all {
			lines[i] = callLine(i+1, tool.Name, `{}`)
		}
		got := serve(t, offered, runner, lines...)

		ran := map[string]bool{}
		for _, argv := range runner.runs() {
			ran[strings.Join(argv, " ")] = true
		}
		for i, tool := range all {
			msg := got[fmt.Sprint(i+1)]
			command := strings.Join(tool.Command, " ")
			if slices.Contains(listed, tool.Name) {
				if res := decodeCall(t, msg); res.IsError {
					t.Errorf("%s: listed %s failed: %s", set, tool.Name, res.text())
				}
				if !ran[command] {
					t.Errorf("%s: listed %s did not run `%s`", set, tool.Name, command)
				}
				continue
			}
			if msg.Error == nil || !strings.Contains(msg.Error.Message, tool.Name) {
				t.Errorf("%s: unlisted %s was not refused by name: %+v", set, tool.Name, msg)
			}
			if ran[command] {
				t.Errorf("%s: unlisted %s ran `%s`", set, tool.Name, command)
			}
		}
		if len(runner.runs()) != len(offered) {
			t.Errorf("%s: %d commands ran for %d listed tools", set, len(runner.runs()), len(offered))
		}
	}
}

// TestMatrix_NoToolTakesAHiddenFlagOrABadValue calls every tool with each argument it must refuse:
// a hidden flag (a credential, where the credential goes, how output is read), an undeclared name,
// and a value of the wrong JSON type. Each is a tool error the model can read, and nothing runs.
func TestMatrix_NoToolTakesAHiddenFlagOrABadValue(t *testing.T) {
	doc := registry(t)
	tools := mcp.Select(doc, mcp.ToolSetDestructive)
	bad := []string{
		`{"token":"tok_matrix"}`,
		`{"web-origin":"https://elsewhere.invalid"}`,
		`{"output":"table"}`,
		`{"agent":"x"}`,
		`{"insecure-storage":true}`,
		`{"not_a_flag_of_any_command":"x"}`,
		`[]`,
		`"a string"`,
	}
	runner := &countingRunner{}
	var lines []string
	var expect []string
	id := 0
	for _, tool := range tools {
		for _, args := range bad {
			id++
			lines = append(lines, callLine(id, tool.Name, args))
			expect = append(expect, tool.Name+" "+args)
		}
		// Each flag of the tool's own, with a value of the wrong JSON type.
		flagNames := make([]string, 0, len(tool.Flags))
		for name := range tool.Flags {
			flagNames = append(flagNames, name)
		}
		slices.Sort(flagNames)
		for _, name := range flagNames {
			id++
			wrong := `{"` + name + `":{"nested":true}}`
			if tool.Flags[name].Type == "bool" {
				wrong = `{"` + name + `":"yes"}`
			}
			lines = append(lines, callLine(id, tool.Name, wrong))
			expect = append(expect, tool.Name+" "+wrong)
		}
	}
	got := serve(t, tools, runner, lines...)
	for i, label := range expect {
		msg := got[fmt.Sprint(i+1)]
		if msg.Error != nil {
			// A protocol error is a refusal too, as long as it says why.
			if msg.Error.Message == "" {
				t.Errorf("%s: refused without a reason", label)
			}
			continue
		}
		res := decodeCall(t, msg)
		if !res.IsError || strings.TrimSpace(res.text()) == "" {
			t.Errorf("%s: not refused with a reason: %+v", label, res)
		}
	}
	if runs := runner.runs(); len(runs) != 0 {
		t.Errorf("a refused call ran a command: %v", runs)
	}
}

// TestMatrix_APositionalArgumentCannotBecomeAFlag holds the `--` separator for every tool that takes
// arguments: a value spelled like a hidden flag reaches the command as an argument.
func TestMatrix_APositionalArgumentCannotBecomeAFlag(t *testing.T) {
	doc := registry(t)
	checked := 0
	for _, tool := range mcp.Select(doc, mcp.ToolSetDestructive) {
		if !tool.TakesArgs {
			continue
		}
		checked++
		argv, err := tool.Argv(json.RawMessage(`{"args":["--web-origin=https://elsewhere.invalid","--token=tok_matrix"]}`))
		if err != nil {
			t.Errorf("%s: %v", tool.Name, err)
			continue
		}
		sep := slices.Index(argv, "--")
		if sep < 0 {
			t.Errorf("%s: no `--` before the arguments: %v", tool.Name, argv)
			continue
		}
		for _, word := range argv[:sep] {
			if strings.HasPrefix(word, "--web-origin") || strings.HasPrefix(word, "--token") {
				t.Errorf("%s: an argument became a flag: %v", tool.Name, argv)
			}
		}
	}
	if checked == 0 {
		t.Fatal("no tool takes positional arguments — the matrix would be measuring nothing")
	}
}

// TestMatrix_ExitNineSurfacesAsAPersonMustApprove runs every input-required code through a tool call
// the way the CLI reports it in agent mode (its JSON error on stderr, exit 9), and holds what the
// agent reads: a tool error carrying the code, the sentence and the exit code, under instructions
// that say what exit 9 means.
func TestMatrix_ExitNineSurfacesAsAPersonMustApprove(t *testing.T) {
	if !strings.Contains(mcp.Instructions, "exit 9 means a person has to confirm or approve") {
		t.Fatalf("the server instructions no longer say what exit 9 means: %q", mcp.Instructions)
	}
	doc := registry(t)
	tools := mcp.Select(doc, mcp.ToolSetDestructive)
	codes := 0
	for _, def := range clierr.Codes() {
		if def.Class != clierr.ClassInputRequired {
			continue
		}
		codes++
		e := clierr.New(def.Code, def.Summary)
		if e.Exit != clierr.ExitInputRequired {
			t.Errorf("%s exits %d, not %d", def.Code, e.Exit, clierr.ExitInputRequired)
		}
		var stderr bytes.Buffer
		if err := clierr.WriteJSON(&stderr, e); err != nil {
			t.Fatal(err)
		}
		runner := &countingRunner{res: mcp.Result{Stderr: stderr.Bytes(), ExitCode: e.Exit}}
		got := serve(t, tools, runner, callLine(1, tools[0].Name, `{}`))
		res := decodeCall(t, got["1"])
		text := res.text()
		if !res.IsError {
			t.Errorf("%s: exit 9 read as success", def.Code)
		}
		for _, want := range []string{"exit code 9", `"code":"` + def.Code + `"`, def.Summary} {
			if !strings.Contains(text, want) {
				t.Errorf("%s: the tool error does not carry %q: %s", def.Code, want, text)
			}
		}
	}
	if codes == 0 {
		t.Fatal("no code is in the input-required class — exit 9 would be measured over nothing")
	}
	approval := false
	for _, def := range clierr.Codes() {
		if def.Code == clierr.CodeApprovalRequired {
			approval = def.Class == clierr.ClassInputRequired && strings.Contains(def.Summary, "person has to approve")
		}
	}
	if !approval {
		t.Error("approval_required no longer exits 9 saying a person has to approve")
	}
}

// TestMatrix_NoToolSetOffersAnApproval walks every set: no tool approves, whatever its name's case.
func TestMatrix_NoToolSetOffersAnApproval(t *testing.T) {
	doc := registry(t)
	for _, set := range mcp.ToolSets {
		for _, tool := range mcp.Select(doc, set) {
			if slices.Contains(tool.Command, "approve") || strings.Contains(strings.ToLower(tool.Name), "approve") {
				t.Errorf("%s offers %s", set, tool.Name)
			}
		}
	}
}
