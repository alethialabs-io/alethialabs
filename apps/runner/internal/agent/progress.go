// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"io"
	"sync"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/jobctl"
)

// A job's structured progress (Jobs S6 and S8, packages/core/jobctl): the work reports the phases
// it enters and its apply record as control lines on its stdout; the job's STDOUT logger takes them
// out of the customer's log (JobLogger.WatchControl) and hands them here.

// phaseHook is the provisioner's Phase hook in a stage: it prints the phase as a control line on
// the stage's stdout, which is the runner's STDOUT logger in process and the child's pipe to it in
// the sandbox.
func phaseHook(stdout io.Writer) func(string) {
	return func(slug string) {
		_, _ = io.WriteString(stdout, jobctl.PhaseLine(slug, time.Now()))
	}
}

// applyHook is the provisioner's ApplyProgress hook in a stage: the apply record, as a control line.
func applyHook(stdout io.Writer) func([]byte) {
	return func(doc []byte) {
		_, _ = io.WriteString(stdout, jobctl.ApplyResultLine(doc))
	}
}

// phaseLog writes the phase markers on a job's SYSTEM stream: one per phase the job enters (a
// repeated phase is one marker), and the end marker exactly once.
type phaseLog struct {
	mu    sync.Mutex
	w     io.Writer
	now   func() time.Time
	last  string
	ended bool
}

// newPhaseLog returns a phase log over the job's SYSTEM stream.
func newPhaseLog(w io.Writer) *phaseLog {
	return &phaseLog{w: w, now: time.Now}
}

// mark writes the marker for phase slug entered at `at`, unless it is the phase already marked, the
// job has ended, or slug is not a phase.
func (p *phaseLog) mark(slug string, at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	line := jobctl.Marker(slug, at)
	if p.ended || slug == p.last || line == "" {
		return
	}
	p.last = slug
	_, _ = io.WriteString(p.w, line)
}

// end writes the end marker with how the job ended. Only the first call writes.
func (p *phaseLog) end(outcome string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended {
		return
	}
	p.ended = true
	_, _ = io.WriteString(p.w, jobctl.EndMarker(outcome, p.now()))
}

// jobOutcome is how executeJob ended, for the end marker: succeeded when it returned nil, cancelled
// when the user cancelled it, failed otherwise.
func jobOutcome(err error, cancelled bool) string {
	switch {
	case err == nil:
		return "succeeded"
	case cancelled:
		return "cancelled"
	default:
		return "failed"
	}
}

// applyPusher posts a job's apply record to the console as a PROCESSING metadata merge. The work
// sends a record at most every few seconds; a post that is slower than that is not queued behind,
// only the newest record waiting is posted next. close() posts what is still waiting and returns
// only when no post is in flight, so the last record lands before the job's terminal status.
type applyPusher struct {
	post func(json.RawMessage) error

	mu      sync.Mutex
	latest  json.RawMessage
	closed  bool
	wake    chan struct{}
	done    chan struct{}
	stopped chan struct{}
	once    sync.Once
}

// newApplyPusher starts a pusher that posts through post.
func newApplyPusher(post func(json.RawMessage) error) *applyPusher {
	p := &applyPusher{
		post:    post,
		wake:    make(chan struct{}, 1),
		done:    make(chan struct{}),
		stopped: make(chan struct{}),
	}
	go p.loop()
	return p
}

// offer makes doc the record to post next, replacing one still waiting.
func (p *applyPusher) offer(doc json.RawMessage) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.latest = append(json.RawMessage(nil), doc...)
	p.mu.Unlock()
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// loop posts each record as it is offered, until close.
func (p *applyPusher) loop() {
	defer close(p.stopped)
	for {
		select {
		case <-p.wake:
			p.flush()
		case <-p.done:
			p.flush()
			return
		}
	}
}

// flush posts the waiting record, if any. A failed post is logged and not retried here:
// postMetadataWithRetry has already retried it, and a newer record will follow or the final one
// is posted on close.
func (p *applyPusher) flush() {
	p.mu.Lock()
	doc := p.latest
	p.latest = nil
	p.mu.Unlock()
	if doc == nil {
		return
	}
	if err := p.post(doc); err != nil {
		Log().Warn("failed to post the apply record", "err", err.Error())
	}
}

// close posts what is still waiting and stops the pusher. Safe to call more than once.
func (p *applyPusher) close() {
	p.once.Do(func() {
		p.mu.Lock()
		p.closed = true
		p.mu.Unlock()
		close(p.done)
		<-p.stopped
	})
}
