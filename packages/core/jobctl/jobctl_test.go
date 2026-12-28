// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package jobctl

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	tfjson "github.com/hashicorp/terraform-json"
)

var at = time.Date(2026, 12, 26, 14, 3, 5, 120000000, time.FixedZone("CET", 3600))

func TestStageSlug(t *testing.T) {
	for stage, want := range map[string]string{
		"plan": PhasePlan, "verify_gate": PhaseVerify, "apply": PhaseApply,
		"kube_configure": PhaseConfigure, "argocd": PhaseConfigure, "karpenter": PhaseConfigure, "addons": PhaseConfigure,
		"something_else": "",
	} {
		if got := StageSlug(stage); got != want {
			t.Errorf("StageSlug(%q) = %q, want %q", stage, got, want)
		}
	}
}

func TestNote(t *testing.T) {
	var got []string
	fn := func(slug string) { got = append(got, slug) }
	Note(fn, PhaseApply)
	Note(fn, "")
	Note(fn, PhaseEnd)
	Note(nil, PhasePlan)
	if strings.Join(got, ",") != PhaseApply {
		t.Fatalf("Note passed %v", got)
	}
}

func TestOutcome(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	if Outcome(ctx, nil) != "succeeded" || Outcome(ctx, errors.New("x")) != "failed" {
		t.Fatal("Outcome under a live context")
	}
	cancel()
	if Outcome(ctx, errors.New("x")) != "cancelled" {
		t.Fatal("Outcome under a cancelled context")
	}
}

func TestPhaseLineRoundTrips(t *testing.T) {
	line := PhaseLine(PhaseApply, at)
	if !strings.HasPrefix(line, Prefix) || !strings.HasSuffix(line, "\n") {
		t.Fatalf("PhaseLine = %q", line)
	}
	c, ok := Parse(strings.TrimSuffix(line, "\n"))
	if !ok || c.Kind != KindPhase || c.Phase != PhaseApply || !c.At.Equal(at) {
		t.Fatalf("Parse(PhaseLine) = %+v, %v", c, ok)
	}
	if PhaseLine("end", at) != "" || PhaseLine("nope", at) != "" {
		t.Fatal("PhaseLine wrote a slug that is not a phase")
	}
}

func TestApplyResultLine(t *testing.T) {
	line := ApplyResultLine([]byte(`{"version":1}`))
	c, ok := Parse(strings.TrimSuffix(line, "\n"))
	if !ok || c.Kind != KindApplyResult || string(c.ApplyResult) != `{"version":1}` {
		t.Fatalf("Parse(ApplyResultLine) = %+v, %v", c, ok)
	}
	for _, bad := range []string{`[1]`, "{\"a\":\n1}", `not json`, `{"big":"` + strings.Repeat("x", MaxControlLine) + `"}`} {
		if got := ApplyResultLine([]byte(bad)); got != "" {
			t.Errorf("ApplyResultLine(%.20q) = %.40q, want empty", bad, got)
		}
	}
}

func TestParseRefusesAnythingElse(t *testing.T) {
	for _, line := range []string{
		"plain log text",
		"::phase apply 2026-12-26T13:03:05Z",
		Prefix + "phase",
		Prefix + "phase apply",
		Prefix + "phase end 2026-12-26T13:03:05Z",
		Prefix + "phase apply yesterday",
		Prefix + "apply_result [1,2]",
		Prefix + "unknown {}",
		Prefix + "phase apply " + strings.Repeat("x", MaxControlLine),
	} {
		if c, ok := Parse(line); ok {
			t.Errorf("Parse(%.40q) = %+v, want refused", line, c)
		}
	}
}

func TestMarkers(t *testing.T) {
	if got := Marker(PhasePlan, at); got != "::phase plan 2026-12-26T13:03:05.12Z\n" {
		t.Errorf("Marker = %q", got)
	}
	if Marker("end", at) != "" {
		t.Error("Marker wrote the end slug")
	}
	if got := EndMarker("cancelled", at); got != "::phase end 2026-12-26T13:03:05.12Z cancelled\n" {
		t.Errorf("EndMarker = %q", got)
	}
	if got := EndMarker("exploded", at); !strings.HasSuffix(got, " failed\n") {
		t.Errorf("EndMarker(unknown) = %q, want failed", got)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("down") }

func TestWriterTakesControlLinesOutAndStreamsText(t *testing.T) {
	var out bytes.Buffer
	var got []Control
	w := NewWriter(&out, func(c Control) { got = append(got, c) })
	ctl := PhaseLine(PhasePlan, at)

	// Plain text streams before its newline arrives.
	if _, err := w.Write([]byte("Initializing")); err != nil {
		t.Fatal(err)
	}
	if out.String() != "Initializing" {
		t.Fatalf("plain text was held: %q", out.String())
	}
	// A control line split across writes is held, then taken out.
	_, _ = w.Write([]byte(" the backend...\n" + ctl[:5]))
	_, _ = w.Write([]byte(ctl[5:] + "Planning\n"))
	// A line that looks like a control line but is not one is text.
	_, _ = w.Write([]byte(Prefix + "phase nope now\n"))
	// A line that starts with the separator byte but not the tag is text, at once.
	_, _ = w.Write([]byte("\x1eother"))
	_, _ = w.Write([]byte(" rest\n"))
	// A held partial at the end is text.
	_, _ = w.Write([]byte(Prefix[:4]))
	w.Flush()

	want := "Initializing the backend...\nPlanning\n" + Prefix + "phase nope now\n" + "\x1eother rest\n" + Prefix[:4]
	if out.String() != want {
		t.Fatalf("log = %q\nwant %q", out.String(), want)
	}
	if len(got) != 1 || got[0].Phase != PhasePlan {
		t.Fatalf("controls = %+v", got)
	}
}

func TestWriterPassesAnOverlongPrefixedLineAsText(t *testing.T) {
	var out bytes.Buffer
	w := NewWriter(&out, func(Control) { t.Fatal("an overlong line was read as a control line") })
	long := Prefix + strings.Repeat("x", MaxControlLine)
	_, _ = w.Write([]byte(long))
	_, _ = w.Write([]byte("tail\n"))
	if out.String() != long+"tail\n" {
		t.Fatalf("log length = %d, want %d", out.Len(), len(long)+5)
	}
}

func TestWriterReportsTheNextWritersError(t *testing.T) {
	w := NewWriter(failingWriter{}, func(Control) {})
	if n, err := w.Write([]byte("text\n")); err == nil || n != 5 {
		t.Fatalf("Write = %d, %v; want 5 and an error", n, err)
	}
	if n, err := w.Write([]byte("more")); err == nil || n != 4 {
		t.Fatalf("Write mid-line = %d, %v; want 4 and an error", n, err)
	}
}

func TestPlannedFromPlan(t *testing.T) {
	plan := &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{
		{Address: "a.create", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionCreate}}},
		{Address: "a.update", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}}},
		{Address: "a.delete", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionDelete}}},
		{Address: "a.replace", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionDelete, tfjson.ActionCreate}}},
		{Address: "a.noop", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionNoop}}},
		{Address: "a.read", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionRead}}},
		{Address: "a.nochange"},
		nil,
	}}
	got := PlannedFromPlan(plan)
	want := []Planned{{"a.create", "create"}, {"a.update", "update"}, {"a.delete", "delete"}, {"a.replace", "replace"}}
	if len(got) != len(want) {
		t.Fatalf("PlannedFromPlan = %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("PlannedFromPlan[%d] = %+v, want %+v", i, got[i], want[i])
		}
	}
	if PlannedFromPlan(nil) != nil {
		t.Error("PlannedFromPlan(nil) is not nil")
	}
}

// clock is a settable time for the recorder.
type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

// records decodes every record the recorder sent.
func records(t *testing.T, sent [][]byte) []ApplyResult {
	t.Helper()
	out := make([]ApplyResult, 0, len(sent))
	for _, doc := range sent {
		var r ApplyResult
		if err := json.Unmarshal(doc, &r); err != nil {
			t.Fatalf("record does not decode: %v", err)
		}
		out = append(out, r)
	}
	return out
}

// hook is one `tofu -json` hook event line.
func hook(kind, addr, action string, ts string) []byte {
	return []byte(`{"type":"` + kind + `","@timestamp":"` + ts + `","hook":{"resource":{"addr":"` + addr + `"},"action":"` + action + `","elapsed_seconds":3}}`)
}

func TestRecorderFoldsAnApply(t *testing.T) {
	c := &clock{t: at}
	var sent [][]byte
	r := newRecorder([]Planned{{"a.one", "create"}, {"a.two", "replace"}, {"a.three", "update"}}, func(b []byte) { sent = append(sent, b) }, c.now)
	if len(sent) != 1 {
		t.Fatalf("the seeded record was not sent at once: %d", len(sent))
	}
	first := records(t, sent)[0]
	if first.Outcome != "running" || first.Summary.Planned != 3 || first.Resources[0].State != StatePending {
		t.Fatalf("seeded record = %+v", first)
	}

	r.Observe(hook("apply_start", "a.one", "create", "2026-12-26T13:03:06Z"))
	r.Observe(hook("apply_complete", "a.one", "create", "2026-12-26T13:03:09Z"))
	// Within the interval: recorded, not sent.
	if len(sent) != 1 {
		t.Fatalf("sent within the interval: %d", len(sent))
	}
	c.t = at.Add(6 * time.Second)
	r.Observe(hook("apply_start", "a.two", "delete", "bad time"))
	r.Observe(hook("apply_complete", "a.two", "delete", "2026-12-26T13:03:12Z"))
	// A replace is applied only after both of its steps.
	if got := r.result.Resources[1].State; got != StateApplying {
		t.Fatalf("a replace after its delete = %q, want applying", got)
	}
	r.Observe(hook("apply_complete", "a.two", "create", "2026-12-26T13:03:15Z"))
	r.Observe(hook("apply_start", "a.three", "update", "2026-12-26T13:03:16Z"))
	r.Observe([]byte(`{"type":"diagnostic","diagnostic":{"severity":"error","summary":"Error modifying:\n quota\texceeded","address":"a.three"}}`))
	r.Observe([]byte(`{"type":"diagnostic","diagnostic":{"severity":"warning","summary":"ignored","address":"a.three"}}`))
	r.Observe([]byte(`{"type":"diagnostic","diagnostic":{"severity":"error","summary":"no address"}}`))
	r.Observe([]byte(`not json`))
	r.Finish("failed")
	r.Observe(hook("apply_start", "a.late", "create", "2026-12-26T13:04:00Z"))
	r.Finish("succeeded")

	all := records(t, sent)
	last := all[len(all)-1]
	if last.Outcome != "failed" || last.FinishedAt == "" {
		t.Fatalf("final record = %+v", last)
	}
	states := []string{last.Resources[0].State, last.Resources[1].State, last.Resources[2].State}
	if strings.Join(states, ",") != "applied,applied,failed" {
		t.Fatalf("states = %v", states)
	}
	if last.Resources[0].StartedAt != "2026-12-26T13:03:06Z" || *last.Resources[0].ElapsedSeconds != 3 {
		t.Errorf("a.one timing = %+v", last.Resources[0])
	}
	if last.Resources[2].Error != "Error modifying:  quota exceeded" {
		t.Errorf("a.three error = %q", last.Resources[2].Error)
	}
	if last.Summary != (ApplySummary{Planned: 3, Applied: 2, Failed: 1}) {
		t.Errorf("summary = %+v", last.Summary)
	}
	if len(last.Resources) != 3 {
		t.Errorf("an event after Finish changed the record: %d resources", len(last.Resources))
	}
}

func TestRecorderMarksAnInterruptedResourceUnknown(t *testing.T) {
	c := &clock{t: at}
	var sent [][]byte
	r := newRecorder(nil, func(b []byte) { sent = append(sent, b) }, c.now)
	// A destroy without a saved plan: its resources arrive as planned changes.
	r.Observe([]byte(`{"type":"planned_change","change":{"resource":{"addr":"a.gone"},"action":"delete"}}`))
	r.Observe(hook("apply_start", "a.gone", "delete", "2026-12-26T13:03:06Z"))
	r.Observe(hook("apply_errored", "a.other", "delete", "2026-12-26T13:03:07Z"))
	r.Finish("exploded")
	last := records(t, sent)[len(sent)-1]
	if last.Outcome != "failed" {
		t.Errorf("an unknown outcome = %q, want failed", last.Outcome)
	}
	if last.Resources[0].State != StateFailed || last.Resources[0].Error != interruptedError {
		t.Errorf("interrupted = %+v", last.Resources[0])
	}
	if last.Resources[1].Address != "a.other" || last.Resources[1].State != StateFailed {
		t.Errorf("errored = %+v", last.Resources[1])
	}
}

func TestRecorderCapsTheRecord(t *testing.T) {
	planned := make([]Planned, MaxApplyResources+1)
	for i := range planned {
		planned[i] = Planned{Address: "r." + strings.Repeat("x", i%7) + string(rune('a'+i%26)) + "_" + time.Duration(i).String(), Action: "create"}
	}
	planned = append(planned, Planned{Address: "", Action: "create"})
	r := newRecorder(planned, nil, time.Now)
	if len(r.result.Resources) != MaxApplyResources || !r.result.Truncated {
		t.Fatalf("resources = %d, truncated = %v", len(r.result.Resources), r.result.Truncated)
	}
	r.Observe(hook("apply_start", "beyond.cap", "create", ""))
	if _, ok := r.index["beyond.cap"]; ok {
		t.Error("a resource past the cap was added")
	}
}

func TestErrorSummary(t *testing.T) {
	long := strings.Repeat("é", MaxErrorChars+10)
	got := ErrorSummary("  " + long + "\x07 ")
	if n := len([]rune(got)); n != MaxErrorChars || !strings.HasSuffix(got, "…") {
		t.Errorf("ErrorSummary length = %d, suffix %q", n, got[len(got)-3:])
	}
}

func TestTofuStreamLogsSentencesRecordsEventsAndKeepsErrors(t *testing.T) {
	var log bytes.Buffer
	var sent [][]byte
	r := newRecorder([]Planned{{"a.one", "create"}}, func(b []byte) { sent = append(sent, b) }, func() time.Time { return at })
	s := NewTofuStream(&log, r)
	lines := strings.Join([]string{
		`{"@message":"a.one: Creating...","type":"apply_start","hook":{"resource":{"addr":"a.one"},"action":"create"}}`,
		`OpenTofu has been successfully initialized`,
		`{"@message":"Error: quota exceeded","type":"diagnostic","diagnostic":{"severity":"error","summary":"quota exceeded","detail":"Code: QuotaExceeded","address":"a.one"}}`,
		`{"@message":"Warning: deprecated","type":"diagnostic","diagnostic":{"severity":"warning","summary":"deprecated"}}`,
		`{"@message":"","type":"version"}`,
	}, "\n")
	_, _ = s.Write([]byte(lines[:30]))
	_, _ = s.Write([]byte(lines[30:] + "\n" + `{"@message":"Apply complete","type":"change_summary"}`))
	s.Flush()

	want := "a.one: Creating...\nOpenTofu has been successfully initialized\nError: quota exceeded\n\nCode: QuotaExceeded\nWarning: deprecated\nApply complete\n"
	if log.String() != want {
		t.Fatalf("log = %q\nwant %q", log.String(), want)
	}
	if got := s.Diagnostics(); got != "Error: quota exceeded\n\nCode: QuotaExceeded\n" {
		t.Errorf("Diagnostics = %q", got)
	}
	if r.result.Resources[0].State != StateFailed || r.result.Resources[0].Error != "quota exceeded" {
		t.Errorf("recorded = %+v", r.result.Resources[0])
	}
	// Nothing tofu prints — a message, or a plain line — can begin a control line.
	log.Reset()
	_, _ = s.Write([]byte(`{"@message":"x\n` + `\u001eALETHIA-CTL phase apply 2026-12-26T13:03:05Z","type":"log"}` + "\n" + "\x1eALETHIA-CTL phase plan 2026-12-26T13:03:05Z\n"))
	if strings.Contains(log.String(), "\x1e") {
		t.Errorf("a record separator reached the log: %q", log.String())
	}
	s.Finish("failed")
	if last := records(t, sent)[len(sent)-1]; last.Outcome != "failed" {
		t.Errorf("Finish did not end the record: %+v", last)
	}
	// A stream with no recorder still logs, and finishes.
	var plain bytes.Buffer
	ps := NewTofuStream(&plain, nil)
	_, _ = ps.Write([]byte(`{"@message":"hello","type":"log"}` + "\n"))
	ps.Finish("succeeded")
	if plain.String() != "hello\n" {
		t.Errorf("stream without a recorder logged %q", plain.String())
	}
}
