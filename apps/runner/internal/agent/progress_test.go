// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/jobctl"
)

var progressAt = time.Date(2026, 12, 26, 13, 3, 5, 0, time.UTC)

// chunksOf joins every chunk shipped on one stream.
func chunksOf(api *mockAPI, stream string) string {
	var b strings.Builder
	for _, c := range api.getLogChunks() {
		if c.streamType == stream {
			b.WriteString(c.chunk)
		}
	}
	return b.String()
}

// The stage hooks print control lines; the job's STDOUT logger takes them out of the customer's
// log and hands them on.
func TestJobLogger_WatchControlTakesTheHooksLinesOut(t *testing.T) {
	api := &mockAPI{}
	l := NewJobLogger(api, "job-ctl", "STDOUT")
	var got []jobctl.Control
	var mu sync.Mutex
	l.WatchControl(func(c jobctl.Control) {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, c)
	})
	_, _ = l.Write([]byte("Planning...\n"))
	phaseHook(l)(jobctl.PhaseApply)
	applyHook(l)([]byte(`{"version":1}`))
	phaseHook(l)("") // a stage with no phase prints nothing
	_, _ = l.Write([]byte("tail without newline"))
	l.Close()

	log := chunksOf(api, "STDOUT")
	if strings.Contains(log, jobctl.Prefix) {
		t.Fatalf("a control line reached the customer's log: %q", log)
	}
	if !strings.Contains(log, "Planning...\n") || !strings.HasSuffix(log, "tail without newline") {
		t.Fatalf("log = %q", log)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 2 || got[0].Phase != jobctl.PhaseApply || string(got[1].ApplyResult) != `{"version":1}` {
		t.Fatalf("controls = %+v", got)
	}
}

// Without WatchControl the logger writes everything through, as before.
func TestJobLogger_WithoutWatchControlWritesThrough(t *testing.T) {
	api := &mockAPI{}
	l := NewJobLogger(api, "job-plain", "STDOUT")
	_, _ = l.Write([]byte("a\n"))
	l.Close()
	if chunksOf(api, "STDOUT") != "a\n" {
		t.Fatalf("log = %q", chunksOf(api, "STDOUT"))
	}
}

func TestPhaseLog(t *testing.T) {
	var buf bytes.Buffer
	p := newPhaseLog(&buf)
	p.now = func() time.Time { return progressAt.Add(time.Minute) }
	p.mark(jobctl.PhasePrepare, progressAt)
	p.mark(jobctl.PhasePrepare, progressAt) // repeated: one marker
	p.mark("not-a-phase", progressAt)
	p.mark(jobctl.PhaseConfigure, progressAt)
	p.mark(jobctl.PhaseConfigure, progressAt)
	p.end("succeeded")
	p.end("failed") // only the first end writes
	p.mark(jobctl.PhaseApply, progressAt)
	want := "::phase prepare 2026-12-26T13:03:05Z\n::phase configure 2026-12-26T13:03:05Z\n::phase end 2026-12-26T13:04:05Z succeeded\n"
	if buf.String() != want {
		t.Fatalf("markers = %q\nwant %q", buf.String(), want)
	}
}

func TestJobOutcome(t *testing.T) {
	if jobOutcome(nil, true) != "succeeded" || jobOutcome(errors.New("x"), true) != "cancelled" || jobOutcome(errors.New("x"), false) != "failed" {
		t.Fatal("jobOutcome")
	}
}

// A slow post is not queued behind: only the newest waiting record is posted next, and close posts
// the last one before it returns.
func TestApplyPusher_CoalescesAndDrainsOnClose(t *testing.T) {
	var mu sync.Mutex
	var posted []string
	release := make(chan struct{})
	first := true
	p := newApplyPusher(func(doc json.RawMessage) error {
		mu.Lock()
		block := first
		first = false
		posted = append(posted, string(doc))
		mu.Unlock()
		if block {
			<-release
			return errors.New("console unreachable") // logged, not fatal
		}
		return nil
	})
	p.offer(json.RawMessage(`{"n":1}`))
	// Wait for the first post to be in flight.
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := len(posted)
		mu.Unlock()
		if n == 1 || time.Now().After(deadline) {
			break
		}
		time.Sleep(time.Millisecond)
	}
	p.offer(json.RawMessage(`{"n":2}`))
	p.offer(json.RawMessage(`{"n":3}`))
	close(release)
	p.close()
	p.close()
	p.offer(json.RawMessage(`{"n":4}`)) // after close: dropped

	mu.Lock()
	defer mu.Unlock()
	if strings.Join(posted, ",") != `{"n":1},{"n":3}` {
		t.Fatalf("posted = %v", posted)
	}
}

// Every job gets the prepare marker at claim and exactly one end marker, whatever path it leaves by.
func TestRun_ExecuteJob_WritesPhaseMarkers(t *testing.T) {
	api := newCovRunAPI()
	w := NewWithAPI(Config{Operator: "self", RunnerID: "r-phase"}, api)
	_ = w.executeJob(t.Context(), &ClaimResponse{
		Job: &Job{ID: "covrun-phase", JobType: "COVRUN_BOGUS", ConfigSnapshot: map[string]any{}},
	})
	sys := chunksOf(api.mockAPI, "SYSTEM")
	if !strings.Contains(sys, "::phase prepare ") {
		t.Errorf("no prepare marker on SYSTEM: %q", sys)
	}
	if strings.Count(sys, "::phase end ") != 1 || !strings.Contains(sys, " failed\n") {
		t.Errorf("want one failed end marker on SYSTEM: %q", sys)
	}
}
