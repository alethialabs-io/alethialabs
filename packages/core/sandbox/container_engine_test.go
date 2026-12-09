// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The engine cache and the sandbox (docs/design/iac-engine-selection.md §5.5): the stage sees one
// verified version's directory, read-only, at its own path; only the runner writes the cache.

// mountsOf returns the `-v` values of an argv, in order.
func mountsOf(args []string) []string {
	var out []string
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-v" {
			out = append(out, args[i+1])
		}
	}
	return out
}

// TestBuildArgs_EngineDirMountedReadOnlyAlone: the engine directory is mounted read-only at its own
// path, it is the only mount added, the cache root is never mounted, and nothing but the workdir is
// read-write.
func TestBuildArgs_EngineDirMountedReadOnlyAlone(t *testing.T) {
	workDir := "/work/job-1"
	cacheRoot := "/var/cache/alethia/engines/tofu"
	engineDir := cacheRoot + "/1.12.13"
	spec := Spec{Kind: "deploy", JobID: "job-1", WorkDir: workDir}
	c := Container{Runtime: "docker", Image: "img"}
	env := buildChildEnv([]string{"PATH=/usr/bin"}, workDir, nil)

	before := mountsOf(c.buildArgs(spec, env))
	after := mountsOf(c.buildArgsWithEngine(spec, env, engineDir))
	if len(after) != len(before)+1 {
		t.Fatalf("mounts = %q, want %q plus one", after, before)
	}
	if want := engineDir + ":" + engineDir + ":ro"; after[len(after)-1] != want {
		t.Fatalf("mounts = %q, want the last to be %q", after, want)
	}
	for _, m := range after {
		if strings.HasPrefix(m, cacheRoot+":") {
			t.Errorf("the cache root must never be mounted: %q", m)
		}
		if strings.HasPrefix(m, cacheRoot) && !strings.HasSuffix(m, ":ro") {
			t.Errorf("an engine-cache mount must be read-only: %q", m)
		}
		if !strings.HasSuffix(m, ":ro") && m != workDir+":"+workDir+":rw" {
			t.Errorf("only the workdir may be mounted read-write: %q", m)
		}
	}
}

// engineStubRuntime writes a stub runtime CLI that logs each invocation's argv (one line per
// argument, then a separator) to log, and writes first as result.json on its first run and second
// on every later one.
func engineStubRuntime(t *testing.T, log, first, second string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stub-runtime.sh")
	script := "#!/bin/sh\n" +
		"wd=\n" +
		"for a in \"$@\"; do\n" +
		"  printf '%s\\n' \"$a\" >> " + shellQuote(log) + "\n" +
		"  case \"$a\" in ALETHIA_STAGE_WORKDIR=*) wd=${a#ALETHIA_STAGE_WORKDIR=} ;; esac\n" +
		"done\n" +
		"echo '--' >> " + shellQuote(log) + "\n" +
		"[ -n \"$wd\" ] || exit 90\n" +
		"if [ -e \"$wd/.ran\" ]; then printf '%s' " + shellQuote(second) + " > \"$wd/result.json\"\n" +
		"else : > \"$wd/.ran\"; printf '%s' " + shellQuote(first) + " > \"$wd/result.json\"; fi\n" +
		"exit 0\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// invocations splits the stub's log into one argv per run.
func invocations(t *testing.T, log string) [][]string {
	t.Helper()
	b, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	var runs [][]string
	var cur []string
	for _, l := range strings.Split(strings.TrimRight(string(b), "\n"), "\n") {
		if l == "--" {
			runs = append(runs, cur)
			cur = nil
			continue
		}
		cur = append(cur, l)
	}
	return runs
}

// engineCacheFixture is a cache root whose Ensure creates <root>/<version> and counts its calls.
func engineCacheFixture(t *testing.T) (*EngineCache, *[]string) {
	t.Helper()
	root := t.TempDir()
	var calls []string
	return &EngineCache{Dir: root, Ensure: func(_ context.Context, v string) (string, error) {
		calls = append(calls, v)
		dir := filepath.Join(root, v)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return "", err
		}
		return dir, os.WriteFile(filepath.Join(dir, "tofu"), []byte("#!/bin/sh\n"), 0o755)
	}}, &calls
}

const engineRequest = `{"engine_needed":"1.12.13","error":"failed to ensure OpenTofu binary: OpenTofu 1.12.13 is not in this sandbox"}`

// TestContainerRun_EngineRequestRestartsWithOnlyThatVersion is the acceptance path: a stage that
// needs a non-baked engine asks for it, the runner verifies it into its cache ONCE, and the stage
// runs again with exactly that version's directory mounted read-only, never the cache root.
func TestContainerRun_EngineRequestRestartsWithOnlyThatVersion(t *testing.T) {
	log := filepath.Join(t.TempDir(), "argv.log")
	engines, calls := engineCacheFixture(t)
	// A sibling version in the cache must stay invisible to the stage.
	if err := os.MkdirAll(filepath.Join(engines.Dir, "1.11.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	c := Container{Runtime: engineStubRuntime(t, log, engineRequest, `{"error":""}`), Image: "img", Operator: "self", Engines: engines}
	var warned []string
	spec := Spec{
		Kind: "deploy", JobID: "job-e", WorkDir: t.TempDir(),
		Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
		Warn:  func(s string) { warned = append(warned, s) },
	}

	if err := c.Run(context.Background(), spec, nil); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(*calls) != 1 || (*calls)[0] != "1.12.13" {
		t.Fatalf("Ensure calls = %q, want exactly one for 1.12.13 (no second download)", *calls)
	}
	runs := invocations(t, log)
	if len(runs) != 2 {
		t.Fatalf("runtime ran %d times, want 2 (the request, then the stage with the engine)", len(runs))
	}
	engineDir := filepath.Join(engines.Dir, "1.12.13")
	wantEnv := EnvEngineCacheDir + "=" + engines.Dir
	for i, argv := range runs {
		joined := "\n" + strings.Join(argv, "\n") + "\n"
		if !strings.Contains(joined, "\n"+wantEnv+"\n") {
			t.Errorf("run %d: child env lacks %s", i+1, wantEnv)
		}
		for _, m := range mountsOf(argv) {
			if strings.HasPrefix(m, engines.Dir+":") || strings.HasPrefix(m, filepath.Join(engines.Dir, "1.11.0")) {
				t.Errorf("run %d mounts %q: only the requested version's directory may be mounted", i+1, m)
			}
			if strings.HasPrefix(m, engines.Dir) && !strings.HasSuffix(m, ":ro") {
				t.Errorf("run %d mounts the engine cache writable: %q", i+1, m)
			}
		}
	}
	if strings.Contains(strings.Join(mountsOf(runs[0]), "\n"), engines.Dir) {
		t.Errorf("first run mounts %q; nothing from the cache is mounted before the stage asks", mountsOf(runs[0]))
	}
	var engineMounts []string
	for _, m := range mountsOf(runs[1]) {
		if strings.HasPrefix(m, engines.Dir) {
			engineMounts = append(engineMounts, m)
		}
	}
	if want := engineDir + ":" + engineDir + ":ro"; len(engineMounts) != 1 || engineMounts[0] != want {
		t.Fatalf("second run's engine mounts = %q, want exactly %q", engineMounts, want)
	}
	if len(warned) != 1 || !strings.Contains(warned[0], "OpenTofu 1.12.13") {
		t.Errorf("warnings = %q, want one naming the restart", warned)
	}
}

// TestContainerRun_EngineRequestRefusals: the request is the stage's word, so a malformed version,
// an Ensure answer outside <root>/<version>, a failed verification and a repeated request all stop
// the job instead of mounting anything.
func TestContainerRun_EngineRequestRefusals(t *testing.T) {
	cases := []struct {
		name       string
		first      string
		second     string
		ensure     func(root string) func(context.Context, string) (string, error)
		wantErr    string
		wantEnsure bool
	}{
		{
			name:    "path traversal in the version",
			first:   `{"engine_needed":"../../etc","error":"x"}`,
			wantErr: "not one exact OpenTofu version",
		},
		{
			name:    "a version with a separator",
			first:   `{"engine_needed":"1.12.13/../../x","error":"x"}`,
			wantErr: "not one exact OpenTofu version",
		},
		{
			name:  "Ensure answers with the cache root",
			first: engineRequest,
			ensure: func(root string) func(context.Context, string) (string, error) {
				return func(context.Context, string) (string, error) { return root, nil }
			},
			wantErr:    "want",
			wantEnsure: true,
		},
		{
			name:  "verification fails",
			first: engineRequest,
			ensure: func(string) func(context.Context, string) (string, error) {
				return func(context.Context, string) (string, error) {
					return "", errors.New("OpenTofu 1.12.13 failed signature verification and was not used")
				}
			},
			wantErr:    "failed signature verification",
			wantEnsure: true,
		},
		{
			name:       "the stage asks twice",
			first:      engineRequest,
			second:     engineRequest,
			wantErr:    "refusing to restart it twice",
			wantEnsure: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			log := filepath.Join(t.TempDir(), "argv.log")
			engines, calls := engineCacheFixture(t)
			called := false
			if tc.ensure != nil {
				inner := tc.ensure(engines.Dir)
				engines.Ensure = func(ctx context.Context, v string) (string, error) {
					called = true
					return inner(ctx, v)
				}
			}
			second := tc.second
			if second == "" {
				second = `{"error":""}`
			}
			c := Container{Runtime: engineStubRuntime(t, log, tc.first, second), Image: "img", Operator: "self", Engines: engines}
			spec := Spec{Kind: "deploy", JobID: "job-r", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
			err := c.Run(context.Background(), spec, nil)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("Run err = %v, want one containing %q", err, tc.wantErr)
			}
			if got := called || len(*calls) > 0; got != tc.wantEnsure {
				t.Errorf("Ensure called = %v, want %v", got, tc.wantEnsure)
			}
			if !tc.wantEnsure {
				if runs := invocations(t, log); len(runs) != 1 {
					t.Errorf("runtime ran %d times, want 1", len(runs))
				}
			}
		})
	}
}

// TestContainerRun_NoEngineCacheIgnoresARequest: without an engine cache nothing is mounted or
// restarted, and the stage's own error stands.
func TestContainerRun_NoEngineCacheIgnoresARequest(t *testing.T) {
	log := filepath.Join(t.TempDir(), "argv.log")
	c := Container{Runtime: engineStubRuntime(t, log, engineRequest, `{"error":""}`), Image: "img", Operator: "self"}
	spec := Spec{Kind: "deploy", JobID: "job-n", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	err := c.Run(context.Background(), spec, nil)
	if err == nil || !strings.Contains(err.Error(), "not in this sandbox") {
		t.Fatalf("Run err = %v, want the stage's own error", err)
	}
	runs := invocations(t, log)
	if len(runs) != 1 {
		t.Fatalf("runtime ran %d times, want 1", len(runs))
	}
	if strings.Contains(strings.Join(runs[0], "\n"), EnvEngineCacheDir) {
		t.Errorf("child env names %s with no engine cache configured", EnvEngineCacheDir)
	}
}

// TestEngineCache_Validate: a cache the stage could write through, or that is not an absolute
// directory, is refused before the container starts.
func TestEngineCache_Validate(t *testing.T) {
	ensure := func(context.Context, string) (string, error) { return "", nil }
	workDir := "/work/job-1"
	for _, tc := range []struct {
		name string
		e    EngineCache
		ok   bool
	}{
		{"absolute and apart", EngineCache{Dir: "/var/cache/engines", Ensure: ensure}, true},
		{"relative", EngineCache{Dir: "engines", Ensure: ensure}, false},
		{"root", EngineCache{Dir: "/", Ensure: ensure}, false},
		{"inside the workdir", EngineCache{Dir: workDir + "/engines", Ensure: ensure}, false},
		{"the workdir itself", EngineCache{Dir: workDir, Ensure: ensure}, false},
		{"above the workdir", EngineCache{Dir: "/work", Ensure: ensure}, false},
		{"no Ensure", EngineCache{Dir: "/var/cache/engines"}, false},
	} {
		if err := tc.e.validate(workDir); (err == nil) != tc.ok {
			t.Errorf("%s: validate = %v, want ok=%v", tc.name, err, tc.ok)
		}
	}
}

// TestEngineCacheEnvCrossesTheGuard: the stage key naming the cache is not a secret and passes the
// fail-closed guard by the ALETHIA_STAGE_ prefix, while the runner's own ALETHIA_ENGINE_CACHE_DIR
// stays denied.
func TestEngineCacheEnvCrossesTheGuard(t *testing.T) {
	if isDeniedEnvKey(EnvEngineCacheDir) {
		t.Fatalf("%s must reach the stage", EnvEngineCacheDir)
	}
	if !isDeniedEnvKey("ALETHIA_ENGINE_CACHE_DIR") {
		t.Fatal("ALETHIA_ENGINE_CACHE_DIR must stay denied")
	}
	if isSecretValueEnvKey(EnvEngineCacheDir) {
		t.Fatalf("%s is a path, not a secret value", EnvEngineCacheDir)
	}
}

// TestContainerRun_EngineCacheEdges covers the paths around a request: an invalid cache stops the
// job before the container starts, a missing or unparsable result.json is no request, an Ensure
// answer that is not a directory is refused, and a request that cannot be cleared stops the job.
func TestContainerRun_EngineCacheEdges(t *testing.T) {
	stage := &Stage{Kind: StageDeploy, Payload: []byte("{}")}

	t.Run("invalid cache", func(t *testing.T) {
		c := Container{Runtime: "true", Image: "img", Operator: "self",
			Engines: &EngineCache{Dir: "relative", Ensure: func(context.Context, string) (string, error) { return "", nil }}}
		err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: stage}, nil)
		if err == nil || !strings.Contains(err.Error(), "must be an absolute directory") {
			t.Fatalf("Run err = %v, want the cache refusal", err)
		}
	})

	t.Run("no result.json is no request", func(t *testing.T) {
		engines, calls := engineCacheFixture(t)
		c := Container{Runtime: "true", Image: "img", Operator: "self", Engines: engines}
		err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: stage}, nil)
		if err == nil || !strings.Contains(err.Error(), "wrote no result.json") || len(*calls) != 0 {
			t.Fatalf("Run err = %v, Ensure calls %q; want the missing-result error and no Ensure", err, *calls)
		}
	})

	t.Run("unparsable result.json is no request", func(t *testing.T) {
		engines, calls := engineCacheFixture(t)
		log := filepath.Join(t.TempDir(), "argv.log")
		c := Container{Runtime: engineStubRuntime(t, log, "not json", "not json"), Image: "img", Operator: "self", Engines: engines}
		if err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: stage}, nil); err != nil {
			t.Fatalf("Run: %v", err)
		}
		if len(*calls) != 0 || len(invocations(t, log)) != 1 {
			t.Fatalf("Ensure calls %q, runs %d; want none and one", *calls, len(invocations(t, log)))
		}
	})

	t.Run("Ensure answer is not a directory", func(t *testing.T) {
		root := t.TempDir()
		engines := &EngineCache{Dir: root, Ensure: func(_ context.Context, v string) (string, error) {
			p := filepath.Join(root, v)
			return p, os.WriteFile(p, []byte("x"), 0o644)
		}}
		log := filepath.Join(t.TempDir(), "argv.log")
		c := Container{Runtime: engineStubRuntime(t, log, engineRequest, `{"error":""}`), Image: "img", Operator: "self", Engines: engines}
		err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: stage}, nil)
		if err == nil || !strings.Contains(err.Error(), "is not a directory") {
			t.Fatalf("Run err = %v, want the not-a-directory refusal", err)
		}
	})

	t.Run("the request cannot be cleared", func(t *testing.T) {
		engines, _ := engineCacheFixture(t)
		workDir := t.TempDir()
		inner := engines.Ensure
		engines.Ensure = func(ctx context.Context, v string) (string, error) {
			// Replace result.json with a non-empty directory, which os.Remove cannot remove.
			res := filepath.Join(workDir, "result.json")
			if err := os.Remove(res); err != nil {
				return "", err
			}
			if err := os.MkdirAll(filepath.Join(res, "x"), 0o755); err != nil {
				return "", err
			}
			return inner(ctx, v)
		}
		log := filepath.Join(t.TempDir(), "argv.log")
		c := Container{Runtime: engineStubRuntime(t, log, engineRequest, `{"error":""}`), Image: "img", Operator: "self", Engines: engines}
		err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: workDir, Stage: stage}, nil)
		if err == nil || !strings.Contains(err.Error(), "clear the engine request") {
			t.Fatalf("Run err = %v, want the clear failure", err)
		}
	})
}
