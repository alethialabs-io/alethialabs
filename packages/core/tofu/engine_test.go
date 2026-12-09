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

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// stubPathEngine puts a `tofu` on the lookPath seam whose version probe answers ran (or fails
// with probeErr), points the baked and cache directories at empty temp dirs, and turns downloading
// off (ALETHIA_ENGINE_SOURCE=baked-only), so a version nothing carries reaches the step-6 refusal.
// The download step itself is tested in download_test.go.
func stubPathEngine(t *testing.T, ran string, probeErr error) string {
	t.Helper()
	resetTofuSeams(t)
	t.Setenv(EngineDirEnv, t.TempDir())
	t.Setenv(EngineCacheDirEnv, t.TempDir())
	t.Setenv(engineSourceEnv, "baked-only")
	const path = "/opt/runner/bin/tofu"
	lookPath = func(string) (string, error) { return path, nil }
	probeVersion = func(_ context.Context, p string) (string, error) {
		if p != path {
			t.Fatalf("probeVersion path = %q, want %q", p, path)
		}
		return ran, probeErr
	}
	httpGet = func(context.Context, string) ([]byte, error) {
		t.Fatal("ensureBinary downloaded although ALETHIA_ENGINE_SOURCE=baked-only")
		return nil, nil
	}
	return path
}

// TestEnsureBinary_PathOnlyOnExactMatch is §5.1 step 3: a `tofu` on PATH is used only when it is
// exactly the version resolved. Before IAC-P2d it was used whatever its version.
func TestEnsureBinary_PathOnlyOnExactMatch(t *testing.T) {
	t.Run("another version on PATH is refused, not run", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		_, err := ensureBinary(context.Background(), "1.11.4")
		if err == nil || !strings.Contains(err.Error(), "OpenTofu 1.11.4 is not available on this runner: it is not baked into the image") ||
			!strings.Contains(err.Error(), "ALETHIA_ENGINE_SOURCE=baked-only does not allow downloading it") {
			t.Fatalf("ensureBinary err = %v, want the not-available refusal", err)
		}
	})

	t.Run("the exact version on PATH runs", func(t *testing.T) {
		path := stubPathEngine(t, "1.9.0", nil)
		eng, err := ensureBinary(context.Background(), "1.9.0")
		if err != nil {
			t.Fatalf("ensureBinary: %v", err)
		}
		if eng.Path != path || eng.Source != EngineSourcePath || !eng.Matches() {
			t.Fatalf("engine = %+v, want the matching PATH engine", eng)
		}
	})

	t.Run("a leading v is the same release", func(t *testing.T) {
		stubPathEngine(t, "1.9.0", nil)
		eng, err := ensureBinary(context.Background(), "v1.9.0")
		if err != nil || !eng.Matches() {
			t.Fatalf("engine = %+v, err %v, want v1.9.0 to match 1.9.0", eng, err)
		}
	})

	t.Run("an unreadable PATH version is never taken as a match", func(t *testing.T) {
		stubPathEngine(t, "", errors.New("exit status 1"))
		if _, err := ensureBinary(context.Background(), "1.9.0"); err == nil {
			t.Fatal("ensureBinary ran a PATH tofu whose version it could not read")
		}
	})
}

// TestEnsureBinary_BakedThenCache covers §5.1 steps 2 and 4: the image's engine directory wins
// over PATH, and the engine cache serves a version nothing else carries.
func TestEnsureBinary_BakedThenCache(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in binaries are shell scripts")
	}
	writeStub := func(t *testing.T, path, version string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		script := "#!/bin/sh\necho '{\"terraform_version\":\"" + version + "\"}'\n"
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("baked wins over PATH", func(t *testing.T) {
		stubPathEngine(t, "1.13.11", nil)
		probeVersion = defaultProbeVersion
		baked := filepath.Join(os.Getenv(EngineDirEnv), "1.13.11", "tofu")
		writeStub(t, baked, "1.13.11")
		eng, err := ensureBinary(context.Background(), "1.13.11")
		if err != nil {
			t.Fatalf("ensureBinary: %v", err)
		}
		if eng.Path != baked || eng.Source != EngineSourceBaked || eng.Ran != "1.13.11" {
			t.Fatalf("engine = %+v, want the baked engine", eng)
		}
	})

	t.Run("the cache serves a version nothing else carries", func(t *testing.T) {
		stubPathEngine(t, "1.13.11", nil)
		probeVersion = defaultProbeVersion
		lookPath = func(string) (string, error) { return "", errors.New("no tofu") }
		// Downloads off WITHOUT baked-only, which also stops the cache being read (§6.1): upstream
		// with no release base cannot download, and the stub's httpGet still fails on any fetch.
		t.Setenv(engineSourceEnv, "")
		loadCatalog = func() (compat.EngineCatalog, error) { return compat.EngineCatalog{Default: "1.13.11"}, nil }
		cached := filepath.Join(os.Getenv(EngineCacheDirEnv), "1.12.13", "tofu")
		writeStub(t, cached, "1.12.13")
		eng, err := ensureBinary(context.Background(), "1.12.13")
		if err != nil {
			t.Fatalf("ensureBinary: %v", err)
		}
		if eng.Path != cached || eng.Source != EngineSourceCache {
			t.Fatalf("engine = %+v, want the cached engine", eng)
		}
	})

	t.Run("a cache entry that reports another version is not used", func(t *testing.T) {
		stubPathEngine(t, "1.13.11", nil)
		probeVersion = defaultProbeVersion
		lookPath = func(string) (string, error) { return "", errors.New("no tofu") }
		// Downloads off WITHOUT baked-only, which also stops the cache being read (§6.1): upstream
		// with no release base cannot download, and the stub's httpGet still fails on any fetch.
		t.Setenv(engineSourceEnv, "")
		loadCatalog = func() (compat.EngineCatalog, error) { return compat.EngineCatalog{Default: "1.13.11"}, nil }
		writeStub(t, filepath.Join(os.Getenv(EngineCacheDirEnv), "1.12.13", "tofu"), "1.12.1")
		if _, err := ensureBinary(context.Background(), "1.12.13"); err == nil {
			t.Fatal("ensureBinary used a cache entry that reports a different version")
		}
	})

	t.Run("the old SHA256-only cache is not read", func(t *testing.T) {
		stubPathEngine(t, "1.13.11", nil)
		probeVersion = defaultProbeVersion
		lookPath = func(string) (string, error) { return "", errors.New("no tofu") }
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv(EngineCacheDirEnv, "")
		writeStub(t, filepath.Join(home, ".alethia", "bin", "tofu_1.12.13"), "1.12.13")
		if _, err := ensureBinary(context.Background(), "1.12.13"); err == nil {
			t.Fatal("ensureBinary used the legacy ~/.alethia/bin cache")
		}
	})
}

// TestEnsureBinary_RefusesADeniedRelease is §5.1 step 1, defence in depth behind the resolver. The
// engine source allows downloading here, and the stub still fails on any fetch: a denied release is
// refused before step 5 is reached.
func TestEnsureBinary_RefusesADeniedRelease(t *testing.T) {
	stubPathEngine(t, "1.9.0", nil)
	t.Setenv(engineSourceEnv, "")
	loadCatalog = func() (compat.EngineCatalog, error) {
		return compat.EngineCatalog{Default: "1.13.11", Deny: []compat.EngineRule{{Versions: "= 1.9.0", Reason: "It corrupts state on apply."}}}, nil
	}
	_, err := ensureBinary(context.Background(), "1.9.0")
	if err == nil || !strings.Contains(err.Error(), "OpenTofu 1.9.0 is refused: It corrupts state on apply.") {
		t.Fatalf("ensureBinary err = %v, want the engine_denied refusal", err)
	}
}

// TestNewTofuCLIResolved_LogsTheResolution proves the resolution reaches the job log and the
// Engine through the real constructor: the why, each warning and notice, and a binary whose
// probe disagrees with what was resolved.
func TestNewTofuCLIResolved_LogsTheResolution(t *testing.T) {
	t.Run("reason, warnings and notices are logged and recorded", func(t *testing.T) {
		stubPathEngine(t, "1.13.11", nil)
		res := Resolution{
			Requested: "1.12.13", Resolved: "1.13.11", Step: StepPin, Raised: true,
			Reason: "pinned on this environment — raised from 1.12.13",
			Warnings: []EngineWarning{
				{Code: WarnEngineEOL, Level: LevelWarning, Message: "past support."},
				{Code: WarnEngineRaised, Level: LevelNotice, Message: "raised."},
			},
		}
		var logBuf bytes.Buffer
		cli, err := NewTofuCLIResolved(context.Background(), res, t.TempDir(), &logBuf, &logBuf)
		if err != nil {
			t.Fatalf("NewTofuCLIResolved: %v", err)
		}
		got := logBuf.String()
		for _, want := range []string{
			"OpenTofu engine: requested 1.12.13, running 1.13.11 (path) — pinned on this environment",
			"Warning: past support.",
			"Notice: raised.",
		} {
			if !strings.Contains(got, want) {
				t.Errorf("job log lacks %q:\n%s", want, got)
			}
		}
		eng := cli.Engine()
		if eng.Requested != "1.12.13" || eng.Resolved != "1.13.11" || eng.Ran != "1.13.11" || eng.Step != StepPin || !eng.Raised || len(eng.Warnings) != 2 {
			t.Fatalf("cli.Engine() = %+v, want the resolution recorded", eng)
		}
	})

	t.Run("an empty request resolves to the default", func(t *testing.T) {
		stubPathEngine(t, DefaultIaCVersion, nil)
		var logBuf bytes.Buffer
		cli, err := NewTofuCLI(context.Background(), "", t.TempDir(), &logBuf, &logBuf)
		if err != nil {
			t.Fatalf("NewTofuCLI: %v", err)
		}
		if eng := cli.Engine(); eng.Requested != DefaultIaCVersion || eng.Resolved != DefaultIaCVersion || !eng.Matches() {
			t.Fatalf("cli.Engine() = %+v, want the default requested, resolved and matched", eng)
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

// TestEngineLogLine_ProbeDisagrees pins the warning when the binary reports another version than
// the one resolved, or none: the probe is the evidence.
func TestEngineLogLine_ProbeDisagrees(t *testing.T) {
	eng := Engine{Requested: "1.9.0", Resolved: "1.9.0", Source: EngineSourceBaked}
	if got := eng.LogLine(); !strings.Contains(got, "Warning: OpenTofu engine: resolved 1.9.0, but the baked binary reports unknown") {
		t.Fatalf("LogLine = %q, want it to say the running version is unknown", got)
	}
	eng.Ran = "1.9.1"
	if got := eng.LogLine(); !strings.Contains(got, "reports 1.9.1") {
		t.Fatalf("LogLine = %q, want it to name the reported version", got)
	}
}
