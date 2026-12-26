// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package jobctl

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"time"
	"unicode"

	tfjson "github.com/hashicorp/terraform-json"
)

// The apply record (`execution_metadata.apply_result`, S8): every resource the plan changes, and
// what the apply did to it. Read by the console's Changes tab (apps/console/lib/jobs/changes.ts),
// which maps the states to Applied, Applying, Failed here, Stopped before it, Not reached and
// Waiting. It carries addresses, actions, times and an error SUMMARY — never a planned value, a
// resource id or a diagnostic's detail, which can quote configuration.

// ApplyResultVersion is the record's schema version.
const ApplyResultVersion = 1

// MaxApplyResources bounds the record: a plan larger than this keeps its first resources.
const MaxApplyResources = 2000

// MaxErrorChars bounds one resource's error summary.
const MaxErrorChars = 300

// emitInterval is the most often a running apply's record is sent to the console.
const emitInterval = 5 * time.Second

// The resource states the record uses.
const (
	StatePending  = "pending"
	StateApplying = "applying"
	StateApplied  = "applied"
	StateFailed   = "failed"
)

// interruptedError is the error of a resource still applying when the apply stopped: tofu did not
// say whether it was made, so neither does the record.
const interruptedError = "interrupted; state unknown"

// ApplyResource is one resource in the record.
type ApplyResource struct {
	Address        string   `json:"address"`
	Action         string   `json:"action"`
	State          string   `json:"state"`
	StartedAt      string   `json:"started_at,omitempty"`
	FinishedAt     string   `json:"finished_at,omitempty"`
	ElapsedSeconds *float64 `json:"elapsed_seconds,omitempty"`
	Error          string   `json:"error,omitempty"`
}

// ApplySummary counts the record's resources by state.
type ApplySummary struct {
	Planned int `json:"planned"`
	Applied int `json:"applied"`
	Failed  int `json:"failed"`
}

// ApplyResult is the record.
type ApplyResult struct {
	Version    int             `json:"version"`
	StartedAt  string          `json:"started_at"`
	FinishedAt string          `json:"finished_at,omitempty"`
	Outcome    string          `json:"outcome"`
	Resources  []ApplyResource `json:"resources"`
	Truncated  bool            `json:"truncated,omitempty"`
	Summary    ApplySummary    `json:"summary"`
}

// Planned is one resource the plan changes, as the record is seeded with it.
type Planned struct {
	Address string
	Action  string
}

// PlannedFromPlan lists the resources a plan changes, with the action each resolves to (create,
// update, delete or replace); no-ops and reads are left out.
func PlannedFromPlan(plan *tfjson.Plan) []Planned {
	if plan == nil {
		return nil
	}
	out := make([]Planned, 0, len(plan.ResourceChanges))
	for _, rc := range plan.ResourceChanges {
		if rc == nil || rc.Change == nil {
			continue
		}
		if action := resolveAction(rc.Change.Actions); action != "" {
			out = append(out, Planned{Address: rc.Address, Action: action})
		}
	}
	return out
}

// resolveAction is the action a change's action list resolves to, or "" for a no-op or a read.
func resolveAction(a tfjson.Actions) string {
	switch {
	case a.Replace():
		return "replace"
	case a.Create():
		return "create"
	case a.Update():
		return "update"
	case a.Delete():
		return "delete"
	default:
		return ""
	}
}

// Recorder folds `tofu apply -json` events into the apply record and sends it, at most every few
// seconds while the apply runs and once more when it ends.
type Recorder struct {
	mu       sync.Mutex
	result   ApplyResult
	index    map[string]int
	replaces map[string]int
	emit     func([]byte)
	now      func() time.Time
	lastEmit time.Time
	finished bool
}

// NewRecorder starts a record seeded with the planned resources (all pending) and sends it at once,
// so the console can draw the planned changes as Waiting before the first event.
func NewRecorder(planned []Planned, emit func([]byte)) *Recorder {
	return newRecorder(planned, emit, time.Now)
}

// newRecorder is NewRecorder with a clock, for tests.
func newRecorder(planned []Planned, emit func([]byte), now func() time.Time) *Recorder {
	r := &Recorder{index: map[string]int{}, replaces: map[string]int{}, emit: emit, now: now}
	r.result = ApplyResult{Version: ApplyResultVersion, StartedAt: stamp(now()), Outcome: "running", Resources: []ApplyResource{}}
	for _, p := range planned {
		r.add(p.Address, p.Action)
	}
	r.mu.Lock()
	r.send(true)
	r.mu.Unlock()
	return r
}

// stamp is a time as the record writes it.
func stamp(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}

// add appends a resource the record does not have yet; false when it is full.
func (r *Recorder) add(address, action string) bool {
	if address == "" {
		return false
	}
	if _, ok := r.index[address]; ok {
		return true
	}
	if len(r.result.Resources) >= MaxApplyResources {
		r.result.Truncated = true
		return false
	}
	r.index[address] = len(r.result.Resources)
	r.result.Resources = append(r.result.Resources, ApplyResource{Address: address, Action: action, State: StatePending})
	return true
}

// event is the part of a `tofu -json` line the recorder reads.
type event struct {
	Type      string `json:"type"`
	Timestamp string `json:"@timestamp"`
	Hook      struct {
		Resource struct {
			Addr string `json:"addr"`
		} `json:"resource"`
		Action  string   `json:"action"`
		Elapsed *float64 `json:"elapsed_seconds"`
	} `json:"hook"`
	Change struct {
		Resource struct {
			Addr string `json:"addr"`
		} `json:"resource"`
		Action string `json:"action"`
	} `json:"change"`
	Diagnostic struct {
		Severity string `json:"severity"`
		Summary  string `json:"summary"`
		Address  string `json:"address"`
	} `json:"diagnostic"`
}

// Observe folds one `tofu -json` line into the record. A line that is not an event it reads is
// ignored.
func (r *Recorder) Observe(line []byte) {
	var ev event
	if json.Unmarshal(line, &ev) != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.finished {
		return
	}
	at := r.now()
	if t, err := time.Parse(time.RFC3339Nano, ev.Timestamp); err == nil {
		at = t
	}
	switch ev.Type {
	case "planned_change":
		// A destroy without a saved plan plans as it goes; its resources arrive here.
		r.add(ev.Change.Resource.Addr, ev.Change.Action)
	case "apply_start":
		if res := r.resource(ev.Hook.Resource.Addr, ev.Hook.Action); res != nil && res.State == StatePending {
			res.State = StateApplying
			res.StartedAt = stamp(at)
		}
	case "apply_complete":
		res := r.resource(ev.Hook.Resource.Addr, ev.Hook.Action)
		if res == nil {
			return
		}
		// A replace is two steps (a delete and a create, in either order); it is applied after both.
		if res.Action == "replace" {
			r.replaces[res.Address]++
			if r.replaces[res.Address] < 2 {
				return
			}
		}
		res.State = StateApplied
		res.FinishedAt = stamp(at)
		res.ElapsedSeconds = ev.Hook.Elapsed
		r.send(false)
	case "apply_errored":
		if res := r.resource(ev.Hook.Resource.Addr, ev.Hook.Action); res != nil {
			res.State = StateFailed
			res.FinishedAt = stamp(at)
			res.ElapsedSeconds = ev.Hook.Elapsed
			r.send(false)
		}
	case "diagnostic":
		if ev.Diagnostic.Severity != "error" || ev.Diagnostic.Address == "" {
			return
		}
		if i, ok := r.index[ev.Diagnostic.Address]; ok {
			res := &r.result.Resources[i]
			res.State = StateFailed
			if res.Error == "" {
				res.Error = ErrorSummary(ev.Diagnostic.Summary)
			}
		}
	}
}

// resource is the record's entry for address, added when the plan did not list it.
func (r *Recorder) resource(address, action string) *ApplyResource {
	if !r.add(address, action) {
		return nil
	}
	return &r.result.Resources[r.index[address]]
}

// Finish ends the record: how the apply ended, and a resource still applying is marked failed with
// its state unknown. It sends the record whatever happened.
func (r *Recorder) Finish(outcome string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.finished {
		return
	}
	if !outcomes[outcome] {
		outcome = "failed"
	}
	at := stamp(r.now())
	for i := range r.result.Resources {
		res := &r.result.Resources[i]
		if res.State == StateApplying {
			res.State = StateFailed
			res.FinishedAt = at
			if res.Error == "" {
				res.Error = interruptedError
			}
		}
	}
	r.result.Outcome = outcome
	r.result.FinishedAt = at
	r.send(true)
	r.finished = true
}

// send recounts the summary and hands the record to emit — unless one was sent within the emit
// interval and force is false. Called with r.mu held.
func (r *Recorder) send(force bool) {
	now := r.now()
	if !force && now.Sub(r.lastEmit) < emitInterval {
		return
	}
	s := ApplySummary{Planned: len(r.result.Resources)}
	for _, res := range r.result.Resources {
		switch res.State {
		case StateApplied:
			s.Applied++
		case StateFailed:
			s.Failed++
		}
	}
	r.result.Summary = s
	doc, err := json.Marshal(r.result)
	if err != nil || r.emit == nil {
		return
	}
	r.lastEmit = now
	r.emit(doc)
}

// ErrorSummary is a diagnostic summary as the record keeps it: printable characters only, one line,
// at most MaxErrorChars.
func ErrorSummary(s string) string {
	s = strings.Map(func(c rune) rune {
		if c == '\n' || c == '\r' || c == '\t' {
			return ' '
		}
		if !unicode.IsPrint(c) {
			return -1
		}
		return c
	}, strings.TrimSpace(s))
	if r := []rune(s); len(r) > MaxErrorChars {
		s = string(r[:MaxErrorChars-1]) + "…"
	}
	return s
}

// TofuStream is what `tofu apply -json` and `tofu destroy -json` write to: each event's human
// sentence (`@message`) goes on to the job log, so the log reads as it always did; each event goes
// to the recorder; and the error diagnostics are kept, summary and detail, so the command's error
// still carries the text the failure classifiers read (under -json, tofu prints them on stdout,
// not stderr).
type TofuStream struct {
	human io.Writer
	rec   *Recorder

	mu    sync.Mutex
	buf   []byte
	diags strings.Builder
}

// NewTofuStream returns a stream that writes the readable log to human and the events to rec.
func NewTofuStream(human io.Writer, rec *Recorder) *TofuStream {
	return &TofuStream{human: human, rec: rec}
}

// message is the part of a `tofu -json` line the stream itself reads.
type message struct {
	Message    string `json:"@message"`
	Type       string `json:"type"`
	Diagnostic *struct {
		Severity string `json:"severity"`
		Summary  string `json:"summary"`
		Detail   string `json:"detail"`
	} `json:"diagnostic"`
}

// Write splits the output into lines and handles each whole one; a partial last line waits.
func (s *TofuStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buf = append(s.buf, p...)
	for {
		i := bytes.IndexByte(s.buf, '\n')
		if i < 0 {
			break
		}
		s.line(s.buf[:i])
		s.buf = s.buf[i+1:]
	}
	return len(p), nil
}

// Flush handles a last line that has no newline.
func (s *TofuStream) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.buf) > 0 {
		s.line(s.buf)
		s.buf = nil
	}
}

// line handles one line: an event is logged as its sentence and recorded; anything else (tofu
// prints a few plain lines even under -json) is logged as it is.
func (s *TofuStream) line(b []byte) {
	var m message
	if json.Unmarshal(b, &m) != nil || m.Type == "" {
		_, _ = io.WriteString(s.human, plain(string(b))+"\n")
		return
	}
	text := m.Message
	if m.Diagnostic != nil && m.Diagnostic.Severity == "error" {
		block := "Error: " + m.Diagnostic.Summary
		if m.Diagnostic.Detail != "" {
			block += "\n\n" + m.Diagnostic.Detail
		}
		s.diags.WriteString(block + "\n")
		text = block
	}
	if text != "" {
		_, _ = io.WriteString(s.human, plain(text)+"\n")
	}
	if s.rec != nil {
		s.rec.Observe(b)
	}
}

// plain is text from tofu — which carries what the configuration's own programs print — with the
// record separator removed, so nothing it prints can begin a control line on the job's stdout. A
// forged line could only mislabel the same job's own progress, but it should not be able to.
func plain(text string) string {
	return strings.ReplaceAll(text, "\x1e", "")
}

// Finish ends the stream's record with how the apply ended (Outcome). Safe on a stream with no
// recorder.
func (s *TofuStream) Finish(outcome string) {
	s.Flush()
	if s.rec != nil {
		s.rec.Finish(outcome)
	}
}

// Outcome is how a command that returned err under ctx ended: succeeded, cancelled (the job's
// context was cancelled) or failed.
func Outcome(ctx context.Context, err error) string {
	switch {
	case err == nil:
		return "succeeded"
	case ctx.Err() != nil:
		return "cancelled"
	default:
		return "failed"
	}
}

// Diagnostics is the text of every error diagnostic so far, as tofu would have printed it on stderr.
func (s *TofuStream) Diagnostics() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.diags.String()
}
