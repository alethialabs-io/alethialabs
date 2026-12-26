// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package jobctl

import (
	"bytes"
	"io"
	"sync"
)

// Writer passes a job's output through to `next` and takes the control lines out of it, handing
// each to `on` instead. Plain text is written through as soon as it is known not to start a
// control line, so the log still streams; only a line that begins with the control prefix is held
// until its newline.
type Writer struct {
	next io.Writer
	on   func(Control)

	mu sync.Mutex
	// pending holds bytes at the start of a line that may still turn out to be a control line.
	pending []byte
	// midLine is true while the rest of a plain line is being passed straight through.
	midLine bool
}

// NewWriter returns a Writer over next that hands every control line to on.
func NewWriter(next io.Writer, on func(Control)) *Writer {
	return &Writer{next: next, on: on}
}

// Write passes p through, minus its control lines. It always reports len(p) written unless `next`
// fails, so a caller never retries a control line into the log.
func (w *Writer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := len(p)
	var firstErr error
	write := func(b []byte) {
		if len(b) == 0 {
			return
		}
		if _, err := w.next.Write(b); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	for len(p) > 0 {
		if w.midLine {
			i := bytes.IndexByte(p, '\n')
			if i < 0 {
				write(p)
				return n, firstErr
			}
			write(p[:i+1])
			p = p[i+1:]
			w.midLine = false
			continue
		}
		w.pending = append(w.pending, p...)
		p = nil
		w.drain(write)
	}
	return n, firstErr
}

// drain consumes whole lines from pending: control lines go to `on`, everything else to write. It
// stops at a partial line that may still be a control line.
func (w *Writer) drain(write func([]byte)) {
	prefix := []byte(Prefix)
	for len(w.pending) > 0 {
		head := w.pending
		if len(head) > len(prefix) {
			head = head[:len(prefix)]
		}
		if !bytes.HasPrefix(prefix, head) {
			// Not a control line: write the line through, or what there is of it.
			i := bytes.IndexByte(w.pending, '\n')
			if i < 0 {
				write(w.pending)
				w.pending = nil
				w.midLine = true
				return
			}
			write(w.pending[:i+1])
			w.pending = w.pending[i+1:]
			continue
		}
		i := bytes.IndexByte(w.pending, '\n')
		if i < 0 {
			if len(w.pending) >= MaxControlLine {
				// Too long to be a control line: it is text, and the rest of it streams.
				write(w.pending)
				w.pending = nil
				w.midLine = true
			}
			return
		}
		line := w.pending[:i]
		if c, ok := Parse(string(line)); ok {
			w.on(c)
		} else {
			write(w.pending[:i+1])
		}
		w.pending = w.pending[i+1:]
	}
}

// Flush writes through whatever is held at the end of the output: a last line with no newline
// is text, even if it began like a control line.
func (w *Writer) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.pending) > 0 {
		_, _ = w.next.Write(w.pending)
		w.pending = nil
	}
	w.midLine = false
}
