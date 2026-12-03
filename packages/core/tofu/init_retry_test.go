// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// flakyInitScript is a `tofu` stand-in whose `init` fails the first FAILS times with the
// stderr in STDERRFILE, then succeeds. Every `init` it receives is counted in COUNTFILE.
const flakyInitScript = `#!/bin/sh
case "$1" in
  version)
    echo '{"terraform_version":"1.9.0","platform":"linux_amd64","provider_selections":{},"terraform_outdated":false}'
    exit 0
    ;;
  init)
    n=$(cat "COUNTFILE" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "COUNTFILE"
    if [ "$n" -le FAILS ]; then
      cat "STDERRFILE" >&2
      exit 1
    fi
    exit 0
    ;;
esac
exit 0
`

// The exact diagnostic the azure nightly of 2026-12-03 died on (#8563).
const registryTimeoutStderr = `
Error: Failed to resolve provider packages

Could not resolve provider hashicorp/kubernetes: could not query provider
registry for registry.opentofu.org/hashicorp/kubernetes: context deadline
exceeded (Client.Timeout or context cancellation while reading body)
`

// A backend failure: not the download phase, so retrying it only delays the error.
const backendErrorStderr = `
Error: Failed to get existing workspaces: 401 Unauthorized
`

// flakyTofuCLI installs flakyInitScript failing `fails` times with `stderr`, and returns a
// TofuCLI over it, its job-log buffer, and a reader for how many `init`s ran.
func flakyTofuCLI(t *testing.T, fails int, stderr string) (*TofuCLI, *bytes.Buffer, func() int) {
	t.Helper()
	resetTofuSeams(t)
	origDelays := initRetryDelays
	initRetryDelays = []time.Duration{0, 0}
	t.Cleanup(func() { initRetryDelays = origDelays })

	binDir := t.TempDir()
	countFile := filepath.Join(binDir, "count")
	stderrFile := filepath.Join(binDir, "stderr")
	if err := os.WriteFile(stderrFile, []byte(stderr), 0o644); err != nil {
		t.Fatalf("write stderr fixture: %v", err)
	}
	script := strings.NewReplacer(
		"COUNTFILE", countFile,
		"STDERRFILE", stderrFile,
		"FAILS", strconv.Itoa(fails),
	).Replace(flakyInitScript)
	binPath := filepath.Join(binDir, "tofu")
	if err := os.WriteFile(binPath, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake tofu: %v", err)
	}
	lookPath = func(string) (string, error) { return binPath, nil }
	httpGet = func(context.Context, string) ([]byte, error) {
		t.Fatal("the fake tofu is on PATH; no download should be attempted")
		return nil, nil
	}

	var logBuf bytes.Buffer
	tf, err := NewTofuCLI(context.Background(), "1.9.0", t.TempDir(), &logBuf, &logBuf)
	if err != nil {
		t.Fatalf("NewTofuCLI: %v", err)
	}
	count := func() int {
		data, err := os.ReadFile(countFile)
		if errors.Is(err, os.ErrNotExist) {
			return 0
		}
		if err != nil {
			t.Fatalf("read init count: %v", err)
		}
		n, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err != nil {
			t.Fatalf("parse init count: %v", err)
		}
		return n
	}
	return tf, &logBuf, count
}

// TestInit_RetriesATransientRegistryTimeout: the #8563 failure succeeds on the next attempt.
func TestInit_RetriesATransientRegistryTimeout(t *testing.T) {
	tf, logBuf, count := flakyTofuCLI(t, 1, registryTimeoutStderr)
	if err := tf.InitWithBackendFile(context.Background(), "/work/backend.hcl", false); err != nil {
		t.Fatalf("init after one registry timeout: %v", err)
	}
	if got := count(); got != 2 {
		t.Fatalf("init ran %d times, want 2 (one failure, one retry)", got)
	}
	if !strings.Contains(logBuf.String(), "transient registry error (attempt 1 of 3)") {
		t.Fatalf("the retry was not announced in the job log:\n%s", logBuf.String())
	}
}

// TestInit_GivesUpAfterTheLastAttempt: a registry that never answers still fails the job,
// with the registry's own diagnostic, after exactly len(initRetryDelays)+1 attempts.
func TestInit_GivesUpAfterTheLastAttempt(t *testing.T) {
	tf, _, count := flakyTofuCLI(t, 99, registryTimeoutStderr)
	err := tf.InitNoBackend(context.Background())
	if err == nil {
		t.Fatal("init succeeded against a registry that never answers")
	}
	if !strings.Contains(err.Error(), "could not query provider") {
		t.Fatalf("the returned error lost the registry diagnostic: %v", err)
	}
	if got := count(); got != 3 {
		t.Fatalf("init ran %d times, want 3", got)
	}
}

// TestInit_DoesNotRetryANonTransientFailure: a backend error is returned at once.
func TestInit_DoesNotRetryANonTransientFailure(t *testing.T) {
	tf, _, count := flakyTofuCLI(t, 1, backendErrorStderr)
	if err := tf.Init(context.Background(), nil, false); err == nil {
		t.Fatal("init succeeded although its only attempt failed")
	}
	if got := count(); got != 1 {
		t.Fatalf("init ran %d times, want 1 — a backend error must not be retried", got)
	}
}

// TestInit_StopsRetryingWhenTheContextEnds: a cancelled job does not sit out the backoff.
func TestInit_StopsRetryingWhenTheContextEnds(t *testing.T) {
	tf, _, count := flakyTofuCLI(t, 99, registryTimeoutStderr)
	initRetryDelays = []time.Duration{time.Hour, time.Hour}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(200 * time.Millisecond)
		cancel()
	}()
	done := make(chan error, 1)
	go func() { done <- tf.Init(ctx, nil, false) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("init succeeded against a registry that never answers")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("init kept waiting out its backoff after the context was cancelled")
	}
	if got := count(); got != 1 {
		t.Fatalf("init ran %d times, want 1", got)
	}
}

// TestIsTransientRegistryError pins the classifier: it needs BOTH the download phase and a
// transient network failure.
func TestIsTransientRegistryError(t *testing.T) {
	tests := []struct {
		name string
		msg  string
		want bool
	}{
		{"the #8563 registry timeout", registryTimeoutStderr, true},
		{"a registry 503", "Error: Failed to query available provider packages\n\nCould not retrieve the list of available versions for provider hashicorp/aws: 503 Service Unavailable", true},
		{"a reset mid-download", "Error: Failed to install provider\n\nError while installing hashicorp/google v6.0.0: read tcp: connection reset by peer", true},
		{"a backend auth error", backendErrorStderr, false},
		{"a timeout outside the download phase", "Error: Failed to get existing workspaces: context deadline exceeded", false},
		{"a provider that does not exist", "Error: Failed to query available provider packages\n\nCould not retrieve the list of available versions for provider hashicorp/nope: provider registry registry.opentofu.org does not have a provider named registry.opentofu.org/hashicorp/nope", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isTransientRegistryError(errors.New(tc.msg)); got != tc.want {
				t.Fatalf("isTransientRegistryError = %v, want %v", got, tc.want)
			}
		})
	}
	if isTransientRegistryError(nil) {
		t.Fatal("a nil error classified as transient")
	}
}
