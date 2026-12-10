// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// The engine cache and the sandbox (docs/design/iac-engine-selection.md §5.5): a sandboxed stage
// reads the cache and never writes it; the runner alone verifies a version into it.

// noFetch fails the test on any download.
func noFetch(t *testing.T) {
	t.Helper()
	httpGet = func(_ context.Context, url string) ([]byte, error) {
		t.Fatalf("downloaded %s; a sandboxed stage and a cache hit must not download", url)
		return nil, nil
	}
}

// TestEnsureBinary_SandboxedStageAsksInsteadOfDownloading: with the stage key set, a version the
// stage lacks is an EngineNeededError, nothing is fetched, and the cache is left untouched.
func TestEnsureBinary_SandboxedStageAsksInsteadOfDownloading(t *testing.T) {
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "#!/bin/sh\nexit 0\n"))
	cache := stubDownloadRunner(t, testBase)
	rel.install(t)
	noFetch(t)
	t.Setenv(StageEngineCacheDirEnv, cache)

	_, err := ensureBinary(context.Background(), "1.12.13")
	var need *EngineNeededError
	if !errors.As(err, &need) || need.Version != "1.12.13" {
		t.Fatalf("ensureBinary err = %v, want an EngineNeededError for 1.12.13", err)
	}
	if entries, _ := os.ReadDir(cache); len(entries) != 0 {
		t.Fatalf("a sandboxed stage wrote %d entries into the engine cache, want 0", len(entries))
	}
	// Wrapped as NewTofuCLIResolved wraps it, the request is still recognisable.
	if !errors.As(errors.Join(errors.New("tofu init failed"), err), &need) {
		t.Fatal("a wrapped EngineNeededError is no longer recognisable")
	}
}

// TestEnsureBinary_SandboxedStageRefusesWhatTheSourceForbids: a sandboxed stage on a runner whose
// source allows no download gets step 6's refusal, not a request the runner would refuse anyway.
func TestEnsureBinary_SandboxedStageRefusesWhatTheSourceForbids(t *testing.T) {
	for _, src := range []string{"baked-only", "nonsense"} {
		t.Run(src, func(t *testing.T) {
			cache := stubDownloadRunner(t, testBase)
			noFetch(t)
			t.Setenv(StageEngineCacheDirEnv, cache)
			t.Setenv(engineSourceEnv, src)
			_, err := ensureBinary(context.Background(), "1.12.13")
			var need *EngineNeededError
			if err == nil || errors.As(err, &need) || !strings.Contains(err.Error(), "is not available on this runner") {
				t.Fatalf("ensureBinary err = %v, want the step-6 refusal", err)
			}
		})
	}
}

// TestEnsureCachedEngine_DownloadsOnceThenTheStageReadsIt is the acceptance path in this package:
// the runner verifies a non-baked version into its cache once, a second request is a cache hit with
// no download, and a sandboxed stage pointed at the cache runs that binary without downloading.
func TestEnsureCachedEngine_DownloadsOnceThenTheStageReadsIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in engine is a shell script")
	}
	rel := newFakeRelease("1.12.13", tofuZip(t, "tofu", "#!/bin/sh\necho '{\"terraform_version\":\"1.12.13\"}'\n"))
	base := serveRelease(t, rel)
	cache := stubDownloadRunner(t, base)
	rel.install(t)
	httpGet = defaultHTTPGet

	dir, err := EnsureCachedEngine(context.Background(), "v1.12.13")
	if err != nil {
		t.Fatalf("EnsureCachedEngine: %v", err)
	}
	if want := filepath.Join(cache, "1.12.13"); dir != want {
		t.Fatalf("EnsureCachedEngine = %q, want %q", dir, want)
	}
	if len(rel.verified) != 1 || !isExecutableFile(filepath.Join(dir, "tofu")) {
		t.Fatalf("first EnsureCachedEngine verified %d time(s), want one verified download into %s", len(rel.verified), dir)
	}

	noFetch(t)
	if again, err := EnsureCachedEngine(context.Background(), "1.12.13"); err != nil || again != dir {
		t.Fatalf("second EnsureCachedEngine = %q, %v; want the cached %q", again, err, dir)
	}

	t.Setenv(StageEngineCacheDirEnv, cache)
	eng, err := ensureBinary(context.Background(), "1.12.13")
	if err != nil {
		t.Fatalf("sandboxed ensureBinary: %v", err)
	}
	if want := filepath.Join(dir, "tofu"); eng.Source != EngineSourceCache || eng.Path != want || !eng.Matches() {
		t.Fatalf("sandboxed engine = %+v, want the cached engine at %s", eng, want)
	}
}

// TestEnsureCachedEngine_Refusals: the version is a stage's request, so it must be one exact,
// undenied version; the source must allow the cache; and a stage cannot call it.
func TestEnsureCachedEngine_Refusals(t *testing.T) {
	cases := []struct {
		name    string
		version string
		setup   func(t *testing.T, cache string)
		wantErr string
	}{
		{name: "traversal", version: "../../etc", wantErr: "not one exact OpenTofu version"},
		{name: "separator", version: "1.12.13/../x", wantErr: "not one exact OpenTofu version"},
		{name: "a constraint", version: "~> 1.12", wantErr: "not one exact OpenTofu version"},
		{name: "empty", version: "", wantErr: "not one exact OpenTofu version"},
		{
			name: "denied", version: "1.9.0",
			setup: func(t *testing.T, _ string) {
				loadCatalog = func() (compat.EngineCatalog, error) {
					return compat.EngineCatalog{Default: "1.13.11", Verify: testVerify, ReleaseBaseURL: testBase,
						Deny: []compat.EngineRule{{Versions: "= 1.9.0", Reason: "It corrupts state on apply."}}}, nil
				}
			},
			wantErr: "OpenTofu 1.9.0 is refused",
		},
		{
			name: "baked-only", version: "1.12.13",
			setup:   func(t *testing.T, _ string) { t.Setenv(engineSourceEnv, "baked-only") },
			wantErr: "is not available on this runner",
		},
		{
			name: "inside a stage", version: "1.12.13",
			setup:   func(t *testing.T, cache string) { t.Setenv(StageEngineCacheDirEnv, cache) },
			wantErr: "never by a stage",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cache := stubDownloadRunner(t, testBase)
			noFetch(t)
			if tc.setup != nil {
				tc.setup(t, cache)
			}
			_, err := EnsureCachedEngine(context.Background(), tc.version)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("EnsureCachedEngine(%q) err = %v, want one containing %q", tc.version, err, tc.wantErr)
			}
			if entries, _ := os.ReadDir(cache); len(entries) != 0 {
				t.Fatalf("a refused request left %d entries in the cache, want 0", len(entries))
			}
		})
	}
}
