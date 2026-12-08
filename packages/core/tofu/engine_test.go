// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// stubPathEngine puts a `tofu` on the lookPath seam whose version probe answers ran (or fails
// with probeErr), and forbids any download.
func stubPathEngine(t *testing.T, ran string, probeErr error) string {
	t.Helper()
	resetTofuSeams(t)
	const path = "/opt/runner/bin/tofu"
	lookPath = func(string) (string, error) { return path, nil }
	probeVersion = func(_ context.Context, p string) (string, error) {
		if p != path {
			t.Fatalf("probeVersion path = %q, want %q", p, path)
		}
		return ran, probeErr
	}
	httpGet = func(context.Context, string) ([]byte, error) {
		t.Fatal("a tofu is on PATH; no download should be attempted")
		return nil, nil
	}
	return path
}

// TestEnsureBinary_RecordsRequestedAndRan is the #9053 acceptance test: a requested version
// different from the PATH engine is recorded with both values and a reason — not silently
// dropped — and the run still uses the PATH engine (no behaviour change until P2).
func TestEnsureBinary_RecordsRequestedAndRan(t *testing.T) {
	t.Run("mismatch is recorded, not an error, and the PATH engine still runs", func(t *testing.T) {
		path := stubPathEngine(t, "1.9.0", nil)
		eng, err := ensureBinary(context.Background(), "1.11.4")
		if err != nil {
			t.Fatalf("ensureBinary: %v (a mismatch must not fail the run before P2)", err)
		}
		if eng.Path != path || eng.Source != EngineSourcePath {
			t.Fatalf("engine = %+v, want the PATH engine %q", eng, path)
		}
		if eng.Requested != "1.11.4" || eng.Ran != "1.9.0" {
			t.Fatalf("engine requested/ran = %q/%q, want 1.11.4/1.9.0", eng.Requested, eng.Ran)
		}
		if eng.Matches() {
			t.Fatal("Matches() = true for 1.11.4 vs 1.9.0")
		}
		if !strings.Contains(eng.Reason, "requested 1.11.4, ran 1.9.0") {
			t.Fatalf("Reason = %q, want it to name both versions", eng.Reason)
		}
	})

	t.Run("match carries no reason", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		eng, err := ensureBinary(context.Background(), "1.9.0")
		if err != nil {
			t.Fatalf("ensureBinary: %v", err)
		}
		if !eng.Matches() || eng.Reason != "" {
			t.Fatalf("engine = %+v, want a match with no reason", eng)
		}
	})

	t.Run("a leading v is the same release", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		eng, _ := ensureBinary(context.Background(), "v1.9.0")
		if !eng.Matches() {
			t.Fatalf("engine = %+v, want v1.9.0 to match 1.9.0", eng)
		}
	})

	t.Run("an unreadable version is recorded as unknown, never as a match", func(t *testing.T) {
		path := stubPathEngine(t, "", errors.New("exit status 1"))
		eng, err := ensureBinary(context.Background(), "1.9.0")
		if err != nil {
			t.Fatalf("ensureBinary: %v", err)
		}
		if eng.Path != path || eng.Ran != "" || eng.Matches() {
			t.Fatalf("engine = %+v, want the PATH engine with an unknown version", eng)
		}
		if !strings.Contains(eng.Reason, "could not be read") {
			t.Fatalf("Reason = %q, want it to say the version could not be read", eng.Reason)
		}
	})
}

// TestNewTofuCLI_LogsRequestedAndRan proves the mismatch reaches the job log through the real
// constructor, and that a matching run logs an informational line, not a warning.
func TestNewTofuCLI_LogsRequestedAndRan(t *testing.T) {
	t.Run("mismatch is a warning naming both versions", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		var logBuf bytes.Buffer
		cli, err := NewTofuCLI(context.Background(), "1.11.4", t.TempDir(), &logBuf, &logBuf)
		if err != nil {
			t.Fatalf("NewTofuCLI: %v", err)
		}
		got := logBuf.String()
		if !strings.Contains(got, "Warning: OpenTofu engine: requested 1.11.4, running 1.9.0") {
			t.Fatalf("job log = %q, want the requested/running warning", got)
		}
		if eng := cli.Engine(); eng.Requested != "1.11.4" || eng.Ran != "1.9.0" {
			t.Fatalf("cli.Engine() = %+v, want requested 1.11.4, ran 1.9.0", eng)
		}
	})

	t.Run("match is informational", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		var logBuf bytes.Buffer
		if _, err := NewTofuCLI(context.Background(), "1.9.0", t.TempDir(), &logBuf, &logBuf); err != nil {
			t.Fatalf("NewTofuCLI: %v", err)
		}
		got := logBuf.String()
		if strings.Contains(got, "Warning") || !strings.Contains(got, "OpenTofu engine: requested 1.9.0, running 1.9.0") {
			t.Fatalf("job log = %q, want one informational engine line", got)
		}
	})

	t.Run("an empty request resolves to the default and is compared as such", func(t *testing.T) {
		stubPathEngine(t, DefaultIaCVersion, nil)
		var logBuf bytes.Buffer
		cli, err := NewTofuCLI(context.Background(), "", t.TempDir(), &logBuf, &logBuf)
		if err != nil {
			t.Fatalf("NewTofuCLI: %v", err)
		}
		if eng := cli.Engine(); eng.Requested != DefaultIaCVersion || !eng.Matches() {
			t.Fatalf("cli.Engine() = %+v, want the default requested and matched", eng)
		}
	})
}

// TestDefaultProbeVersion_ReadsARealBinary runs the real probe against a stand-in binary, so the
// `version -json` invocation and its parsing are exercised end to end.
func TestDefaultProbeVersion_ReadsARealBinary(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in binary is a POSIX shell script")
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "tofu")
	script := "#!/bin/sh\n[ \"$1 $2\" = \"version -json\" ] || exit 3\necho '{\"terraform_version\":\"1.9.0\",\"platform\":\"linux_amd64\"}'\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatalf("write stand-in: %v", err)
	}
	got, err := defaultProbeVersion(context.Background(), bin)
	if err != nil || got != "1.9.0" {
		t.Fatalf("defaultProbeVersion = %q, %v; want 1.9.0", got, err)
	}

	if _, err := defaultProbeVersion(context.Background(), filepath.Join(dir, "missing")); err == nil {
		t.Fatal("defaultProbeVersion on a missing binary returned no error")
	}
}

// TestParseVersionOutput covers the JSON form, the plain-text fallback, and output with no version.
func TestParseVersionOutput(t *testing.T) {
	tests := []struct {
		name, out, want string
		wantErr         bool
	}{
		{name: "json", out: `{"terraform_version":"1.9.0"}`, want: "1.9.0"},
		{name: "json with v", out: `{"terraform_version":"v1.10.2"}`, want: "1.10.2"},
		{name: "plain text", out: "OpenTofu v1.9.0\non linux_amd64\n", want: "1.9.0"},
		{name: "no version", out: "something else\n", wantErr: true},
		{name: "empty", out: "", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseVersionOutput([]byte(tt.out))
			if (err != nil) != tt.wantErr || got != tt.want {
				t.Fatalf("parseVersionOutput(%q) = %q, %v; want %q, err=%v", tt.out, got, err, tt.want, tt.wantErr)
			}
		})
	}
}

// TestSameVersion pins the comparison: exact after trimming a leading v and whitespace.
func TestSameVersion(t *testing.T) {
	tests := []struct {
		a, b string
		want bool
	}{
		{"1.9.0", "1.9.0", true},
		{"v1.9.0", "1.9.0", true},
		{" 1.9.0\n", "1.9.0", true},
		{"1.9", "1.9.0", false},
		{"1.11.4", "1.9.0", false},
		{"", "", false},
	}
	for _, tt := range tests {
		if got := SameVersion(tt.a, tt.b); got != tt.want {
			t.Errorf("SameVersion(%q, %q) = %v, want %v", tt.a, tt.b, got, tt.want)
		}
	}
}

// TestEngineLogLine_UnknownVersion pins the wording when the PATH version could not be read.
func TestEngineLogLine_UnknownVersion(t *testing.T) {
	eng := Engine{Requested: "1.9.0", Source: EngineSourcePath, Reason: "x"}
	if got := eng.LogLine(); !strings.Contains(got, "requested 1.9.0, running unknown") {
		t.Fatalf("LogLine = %q, want it to say the running version is unknown", got)
	}
}
