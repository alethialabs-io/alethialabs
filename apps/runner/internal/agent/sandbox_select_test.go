// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// containerOK is a container factory whose engine initializes; it records that it was asked.
func containerOK(called *bool) containerFactory {
	return func(op string) (sandbox.Sandbox, error) {
		*called = true
		return sandbox.Container{Runtime: "podman", Image: "img", Operator: op}, nil
	}
}

// containerMissing is a container factory whose engine is not there.
func containerMissing(_ string) (sandbox.Sandbox, error) {
	return nil, errors.New(`sandbox runtime "podman" not found on PATH`)
}

// TestChooseSandbox_HostedNeverPassthrough is the core guarantee: for every operator that is not
// exactly "self", every backend setting, and either engine state, a published runner never gets a
// backend that runs a job in-process. The operator list includes the miscased and empty strings a
// misconfiguration produces, because only the exact "self" is single-tenant.
func TestChooseSandbox_HostedNeverPassthrough(t *testing.T) {
	for _, op := range []string{"managed", "", "Managed", "SELF", "self ", "hosted"} {
		for _, backend := range []string{"", "container", "passthrough", "PASSTHROUGH", " passthrough ", "none", "microvm"} {
			for name, factory := range map[string]containerFactory{
				"engine present": containerOK(new(bool)),
				"engine missing": containerMissing,
			} {
				sb := chooseSandbox(op, backend, false, factory)
				if _, ok := sb.(sandbox.Passthrough); ok {
					t.Errorf("operator=%q backend=%q (%s): a hosted runner got Passthrough", op, backend, name)
				}
			}
		}
	}
}

// TestChooseSandbox_HostedUsesTheContainer pins that a hosted runner with no backend named, or
// with the container named, gets the container backend — the default is isolation, not a choice.
func TestChooseSandbox_HostedUsesTheContainer(t *testing.T) {
	for _, backend := range []string{"", "container", " Container "} {
		called := false
		sb := chooseSandbox("managed", backend, false, containerOK(&called))
		if _, ok := sb.(sandbox.Container); !ok || !called {
			t.Errorf("backend=%q: hosted runner got %T (factory called: %v), want the container backend", backend, sb, called)
		}
	}
}

// TestChooseSandbox_RefusalsNameTheCause pins that each refusal says what to change, so the
// start-up preflight that prints it is actionable.
func TestChooseSandbox_RefusalsNameTheCause(t *testing.T) {
	cases := []struct {
		name, op, backend string
		factory           containerFactory
		want              []string
	}{
		{"hosted passthrough", "managed", "passthrough", containerOK(new(bool)), []string{"not allowed", "container"}},
		{"hosted engine missing", "managed", "", containerMissing, []string{"hosted runner", "not found on PATH", "no in-process fallback"}},
		{"self engine missing", "self", "", containerMissing, []string{"self-operated", "ALETHIA_SANDBOX_BACKEND=passthrough"}},
		{"self container requested but missing", "self", "container", containerMissing, []string{"self-operated"}},
		{"unknown backend", "self", "chroot", containerOK(new(bool)), []string{`"chroot"`, "names no isolation backend"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, ok := chooseSandbox(tc.op, tc.backend, false, tc.factory).(sandbox.Refusing)
			if !ok {
				t.Fatalf("want Refusing, got %T", chooseSandbox(tc.op, tc.backend, false, tc.factory))
			}
			for _, w := range tc.want {
				if !strings.Contains(r.Reason, w) {
					t.Errorf("reason %q does not contain %q", r.Reason, w)
				}
			}
		})
	}
}

// TestChooseSandbox_PassthroughOnlyByExplicitOptIn pins the two ways in-process execution is
// reachable — a self-operated runner, or a development build, that names passthrough — and that
// neither happens without the explicit setting.
func TestChooseSandbox_PassthroughOnlyByExplicitOptIn(t *testing.T) {
	if _, ok := chooseSandbox("self", "passthrough", false, containerMissing).(sandbox.Passthrough); !ok {
		t.Error("a self-operated runner that opts in must get Passthrough")
	}
	if _, ok := chooseSandbox("managed", "passthrough", true, containerMissing).(sandbox.Passthrough); !ok {
		t.Error("a development build that opts in must get Passthrough")
	}
	// Without the setting: the container, or a refusal — never in-process.
	for _, devBuild := range []bool{false, true} {
		for _, op := range []string{"self", "managed"} {
			if _, ok := chooseSandbox(op, "", devBuild, containerMissing).(sandbox.Passthrough); ok {
				t.Errorf("operator=%q devBuild=%v: Passthrough without an explicit opt-in", op, devBuild)
			}
		}
	}
}

// TestSandboxPreflight pins the start-up check: what lets a runner start and what stops it.
func TestSandboxPreflight(t *testing.T) {
	up := func() bool { return true }
	down := func() bool { return false }
	cases := []struct {
		name     string
		op       string
		sb       sandbox.Sandbox
		metadata func() bool
		wantErr  string
	}{
		{"refusing backend stops the runner", "managed", sandbox.Refusing{Reason: "no engine"}, down, "no engine"},
		{"self passthrough starts", "self", sandbox.Passthrough{Operator: "self"}, up, ""},
		{"self container starts", "self", sandbox.Container{Runtime: "docker"}, up, ""},
		{"hosted container without network control stops", "managed", sandbox.Container{Runtime: "podman"}, down, "no network control"},
		{"hosted separated network starts", "managed", sandbox.Container{Runtime: "podman", NetworkSeparated: true}, down, ""},
		{"hosted egress allowlist starts", "managed", sandbox.Container{Runtime: "podman", EgressEnforced: true}, down, ""},
		{"hosted separated network with metadata reachable stops", "managed", sandbox.Container{Runtime: "podman", NetworkSeparated: true}, up, "metadata"},
		{"hosted allowlist with metadata reachable stops", "managed", sandbox.Container{Runtime: "podman", EgressEnforced: true}, up, "metadata"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			desc, err := sandboxPreflight(tc.op, tc.sb, tc.metadata)
			if tc.wantErr == "" {
				if err != nil || desc == "" {
					t.Fatalf("want a start with a description, got %q, %v", desc, err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want one containing %q", err, tc.wantErr)
			}
		})
	}
}

// TestBundledTemplatesOnly pins which projects mark their stages Trusted: only a parsed config
// with no bring-your-own IaC source.
func TestBundledTemplatesOnly(t *testing.T) {
	if bundledTemplatesOnly(nil) {
		t.Error("a missing config must not be trusted")
	}
	if !bundledTemplatesOnly(&types.ProjectConfig{}) {
		t.Error("a bundled-template project must be trusted")
	}
	if bundledTemplatesOnly(&types.ProjectConfig{IacSource: &types.ProjectIacSourceConfig{}}) {
		t.Error("a bring-your-own IaC project must not be trusted")
	}
}

// TestRunSandboxCanary pins the canary's two outcomes that need no container engine: a runner that
// could not start fails the canary with the preflight's reason, and an in-process runner passes
// without starting anything.
func TestRunSandboxCanary(t *testing.T) {
	var out, errOut strings.Builder
	down := func() bool { return false }

	err := runSandboxCanary(t.Context(), "managed", sandbox.Refusing{Reason: "no engine here"}, down, nil, &out, &errOut)
	if err == nil || !strings.Contains(err.Error(), "no engine here") {
		t.Errorf("a refusing backend must fail the canary with its reason, got %v", err)
	}
	err = runSandboxCanary(t.Context(), "managed", sandbox.Container{Runtime: "podman"}, down, nil, &out, &errOut)
	if err == nil || !strings.Contains(err.Error(), "no network control") {
		t.Errorf("a hosted container without network control must fail the canary, got %v", err)
	}
	if err := runSandboxCanary(t.Context(), "self", sandbox.Passthrough{Operator: "self"}, down, nil, &out, &errOut); err != nil {
		t.Errorf("an in-process self-operated runner has no job container to start, got %v", err)
	}
}

// TestRunCanaryStage pins the stage half: it always leaves result.json (the proof the stage ran),
// with an error only when the metadata service answers.
func TestRunCanaryStage(t *testing.T) {
	dir := t.TempDir()
	err := runCanaryStage(dir, stageCanaryPayload{})
	b, rerr := readStageResultFile(dir)
	if rerr != nil {
		t.Fatalf("the canary stage left no result.json: %v", rerr)
	}
	if metadataReachable() {
		if err == nil || !strings.Contains(string(b), "metadata") {
			t.Errorf("metadata answers here, so the stage must fail and say so: %v %s", err, b)
		}
		return
	}
	if err != nil {
		t.Errorf("metadata does not answer here, so the stage must pass: %v", err)
	}
}

// TestRunCanaryStage_FailsOnAReachableService pins the must-not-reach half: a listening address
// fails the stage and is named; a name that does not resolve does not.
func TestRunCanaryStage_FailsOnAReachableService(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	dir := t.TempDir()
	err = runCanaryStage(dir, stageCanaryPayload{MustNotReach: []string{"no-such-host.invalid:5432", ln.Addr().String()}})
	if err == nil || !strings.Contains(err.Error(), ln.Addr().String()) || strings.Contains(err.Error(), "no-such-host") {
		t.Fatalf("want a failure naming only the listening address, got %v", err)
	}
}

// TestSandboxPreflight_PerJobEgress: per-job egress is network control on its own, and its jobs
// share no network with the runner, so the metadata check does not hold the runner back.
func TestSandboxPreflight_PerJobEgress(t *testing.T) {
	desc, err := sandboxPreflight("managed", sandbox.Container{Runtime: "podman", EgressPerJob: true}, func() bool { return true })
	if err != nil || !strings.Contains(desc, "per-job egress") {
		t.Fatalf("want a start described as per-job egress, got %q, %v", desc, err)
	}
}

// TestCheckJobLimits: the canary passes only when the job container's own cgroup carries the
// memory and pids limits the backend set; a missing cgroup or an unlimited one fails it, named.
func TestCheckJobLimits(t *testing.T) {
	p := stageCanaryPayload{ExpectMemoryMax: 2 << 30, ExpectPidsMax: 512}
	write := func(dir, mem, pids string) {
		_ = os.WriteFile(filepath.Join(dir, "memory.max"), []byte(mem+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "pids.max"), []byte(pids+"\n"), 0o644)
	}
	ok := t.TempDir()
	write(ok, "2147483648", "512")
	if err := checkJobLimits(ok, p); err != nil {
		t.Errorf("limits in force must pass: %v", err)
	}
	unlimited := t.TempDir()
	write(unlimited, "max", "512")
	if err := checkJobLimits(unlimited, p); err == nil || !strings.Contains(err.Error(), "memory.max") {
		t.Errorf("an unlimited memory.max must fail the canary, got %v", err)
	}
	if err := checkJobLimits(t.TempDir(), p); err == nil || !strings.Contains(err.Error(), "cannot read") {
		t.Errorf("a container with no cgroup of its own must fail the canary, got %v", err)
	}
	if err := checkJobLimits(t.TempDir(), stageCanaryPayload{}); err != nil {
		t.Errorf("no expectation, nothing to check: %v", err)
	}
}

// TestParseMemLimit pins the binary units the engine uses.
func TestParseMemLimit(t *testing.T) {
	for in, want := range map[string]int64{"2g": 2 << 30, "512m": 512 << 20, "64k": 64 << 10, "100b": 100, "1073741824": 1 << 30, "": 0, " 8G ": 8 << 30} {
		got, err := parseMemLimit(in)
		if err != nil || got != want {
			t.Errorf("parseMemLimit(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, bad := range []string{"g", "-1g", "two", "1.5g"} {
		if _, err := parseMemLimit(bad); err == nil {
			t.Errorf("parseMemLimit(%q) must fail", bad)
		}
	}
}
