// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// recordingStream is an ApplyStream that keeps what tofu wrote and hands back a fixed diagnostic.
type recordingStream struct {
	mu      sync.Mutex
	out     strings.Builder
	flushed bool
}

func (s *recordingStream) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.out.Write(p)
}

func (s *recordingStream) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flushed = true
}

func (s *recordingStream) Diagnostics() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.Contains(s.out.String(), `"severity":"error"`) {
		return "Error: InsufficientInstanceCapacity\n"
	}
	return ""
}

// TestApplyStream_RunsWithJSONAndWritesToTheStream: with a stream set, apply and destroy put -json
// right after the subcommand and write to the stream, not the job log; without one, nothing changes.
func TestApplyStream_RunsWithJSONAndWritesToTheStream(t *testing.T) {
	ctx := context.Background()
	tf, logBuf, argv := fakeTofuCLI(t)
	s := &recordingStream{}
	tf.SetApplyStream(s)
	if err := tf.Apply(ctx, "/work/tofu.plan.out"); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if err := tf.Destroy(ctx, "/work/vars.tfvars"); err != nil {
		t.Fatalf("Destroy: %v", err)
	}
	tf.SetApplyStream(nil)
	if err := tf.Apply(ctx, "/work/again.plan"); err != nil {
		t.Fatalf("Apply without a stream: %v", err)
	}
	got := argv()
	if len(got) != 3 || !strings.HasPrefix(got[0], "apply -json ") || !strings.HasPrefix(got[1], "destroy -json ") || strings.Contains(got[2], "-json") {
		t.Fatalf("argv = %q", got)
	}
	if !s.flushed {
		t.Error("the stream was not flushed when tofu exited")
	}
	if strings.Contains(logBuf.String(), "-json") {
		t.Errorf("the job log saw the stream's output: %q", logBuf.String())
	}
}

// TestApplyStream_ErrorCarriesTheDiagnostics: under -json the error text is on stdout, so a failed
// apply's error must carry the stream's diagnostics for the classifiers to read.
func TestApplyStream_ErrorCarriesTheDiagnostics(t *testing.T) {
	resetTofuSeams(t)
	binDir := t.TempDir()
	binPath := filepath.Join(binDir, "tofu")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = version ]; then echo '{\"terraform_version\":\"1.9.0\",\"platform\":\"linux_amd64\",\"provider_selections\":{},\"terraform_outdated\":false}'; exit 0; fi\n" +
		"echo '{\"type\":\"diagnostic\",\"diagnostic\":{\"severity\":\"error\",\"summary\":\"capacity\"}}'\n" +
		"echo 'plain stderr' >&2\n" +
		"exit 1\n"
	if err := os.WriteFile(binPath, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake tofu: %v", err)
	}
	lookPath = func(string) (string, error) { return binPath, nil }
	tf, err := NewTofuCLI(context.Background(), "1.9.0", t.TempDir(), &strings.Builder{}, &strings.Builder{})
	if err != nil {
		t.Fatalf("NewTofuCLI: %v", err)
	}
	tf.SetApplyStream(&recordingStream{})
	err = tf.Apply(context.Background(), "/work/tofu.plan.out")
	if err == nil {
		t.Fatal("Apply succeeded on a failing tofu")
	}
	if !strings.Contains(err.Error(), "plain stderr") || !strings.Contains(err.Error(), "InsufficientInstanceCapacity") {
		t.Fatalf("error = %q, want stderr and the diagnostics", err.Error())
	}
}
