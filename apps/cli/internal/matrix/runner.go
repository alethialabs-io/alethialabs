// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"bytes"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Invocation is one process a case starts.
type Invocation struct {
	// Program and Args are what is executed.
	Program string
	Args    []string
	// Env is the whole environment: nothing of the parent's is inherited.
	Env []string
	// Dir is the working directory. Every file the run may touch is under CaseDir.
	Dir string
	// CaseDir is the case's own directory, holding Dir and the home. It is scanned for leftovers
	// and for PwnedFile.
	CaseDir string
	// Stdin is what the process reads; it is a pipe, never a terminal.
	Stdin string
	// Deadline is how long the process may run before it is killed and the case reported as a hang.
	Deadline time.Duration
	// Interrupt sends SIGINT once Ready is closed, or after InterruptAfter, whichever is first.
	Interrupt      bool
	Ready          <-chan struct{}
	InterruptAfter time.Duration
	// Requests, when set, reads how many requests the control plane received.
	Requests func() int
}

// tempPatterns are the names a half-written file goes by: a credential's temporary file
// (cmd/auth_utils.go), and the usual temporary suffixes.
var tempPatterns = []func(string) bool{
	func(n string) bool { return strings.HasPrefix(n, ".credentials-") },
	func(n string) bool { return strings.HasSuffix(n, ".tmp") || strings.Contains(n, ".tmp-") },
	func(n string) bool { return strings.HasSuffix(n, ".partial") || strings.HasSuffix(n, ".part") },
	func(n string) bool { return strings.HasSuffix(n, "~") },
}

// files lists every regular file under dir, relative to it.
func files(dir string) map[string]bool {
	out := map[string]bool{}
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if rel, err := filepath.Rel(dir, path); err == nil {
			out[rel] = true
		}
		return nil
	})
	return out
}

// Run starts the invocation and reports what it showed.
func Run(inv Invocation) Outcome {
	before := files(inv.CaseDir)
	cmd := exec.Command(inv.Program, inv.Args...)
	cmd.Env = inv.Env
	cmd.Dir = inv.Dir
	cmd.Stdin = strings.NewReader(inv.Stdin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	// A child the command started may hold the pipes open; Wait gives up on them after this long.
	cmd.WaitDelay = 2 * time.Second

	started := time.Now()
	o := Outcome{Requests: -1}
	if err := cmd.Start(); err != nil {
		o.Exit = -1
		o.Stderr = "matrix: the process did not start: " + err.Error()
		return o
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	deadline := time.NewTimer(inv.Deadline)
	defer deadline.Stop()
	var interrupt <-chan time.Time
	var ready <-chan struct{}
	if inv.Interrupt {
		ready = inv.Ready
		after := inv.InterruptAfter
		if after == 0 {
			after = 3 * time.Second
		}
		interrupt = time.After(after)
	}
	signal := func() {
		_ = cmd.Process.Signal(os.Interrupt)
		interrupt, ready = nil, nil
	}
	sent := false
wait:
	for {
		select {
		case <-done:
			break wait
		case <-ready:
			// A beat after the first request, so the command is inside its wait rather than before it.
			time.Sleep(200 * time.Millisecond)
			signal()
			sent = true
		case <-interrupt:
			signal()
			sent = true
		case <-deadline.C:
			_ = cmd.Process.Kill()
			<-done
			o.TimedOut = true
			break wait
		}
	}
	o.Millis = time.Since(started).Milliseconds()
	o.Stdout, o.Stderr = stdout.String(), stderr.String()
	if inv.Requests != nil {
		o.Requests = inv.Requests()
	}
	o.Exit = cmd.ProcessState.ExitCode()
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		o.Exit = -1
		switch {
		case o.TimedOut:
			o.Signal = "killed"
		case ws.Signal() == syscall.SIGINT:
			o.Signal = "interrupt"
		default:
			o.Signal = ws.Signal().String()
		}
	}
	if inv.Interrupt && !sent {
		o.ExitedBeforeInterrupt = true
	}

	after := files(inv.CaseDir)
	var left []string
	for rel := range after {
		base := filepath.Base(rel)
		if base == PwnedFile {
			o.Injected = true
		}
		if before[rel] {
			continue
		}
		for _, match := range tempPatterns {
			if match(base) {
				left = append(left, rel)
				break
			}
		}
	}
	sort.Strings(left)
	o.Leftovers = left
	return o
}
