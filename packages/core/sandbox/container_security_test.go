// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Pure-Go (docker-free) security regression tests for the container sandbox. The
// docker canaries in container_docker_test.go PROVE the isolation end-to-end, but they
// skip whenever docker is absent — so a regression that silently dropped `--cap-drop
// ALL` or `--network none` from the argv would sail through every PR that ran without
// docker. These tests assert the hardening flags and fail-closed refusals directly on
// the argv/decision, so a dropped flag fails CI unconditionally. See
// docs/compliance/security-e2e-matrix.md (CC6.1 / CC7 / CC8).

// hasFlagPair reports whether args contains the consecutive pair [flag, value].
func hasFlagPair(args []string, flag, value string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag && args[i+1] == value {
			return true
		}
	}
	return false
}

// hasFlag reports whether args contains flag as a whole token.
func hasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == flag {
			return true
		}
	}
	return false
}

// TestSandboxReadOnlyRoot_EveryWriteGoesToTheWorkdir pins the read-only root filesystem (#9232) on
// every argv shape the backend emits — egress and no-egress, with and without an engine mount —
// and that the only writable bind is the workdir, which holds the stage's HOME and TMPDIR. A
// --tmpfs would be a second writable location nobody measured a need for.
func TestSandboxReadOnlyRoot_EveryWriteGoesToTheWorkdir(t *testing.T) {
	workDir := t.TempDir()
	childEnv := buildChildEnv([]string{"PATH=/usr/bin", "TMPDIR=/runner/tmp"}, workDir, nil)
	c := Container{Runtime: "podman", Image: "alethia/runner:test", Operator: "managed", EgressEnforced: true, Network: "alethia-egress", User: "1000:1000", Userns: "keep-id"}
	for name, args := range map[string][]string{
		"egress":    c.buildArgs(Spec{Kind: "deploy", JobID: "ro-1", WorkDir: workDir}, childEnv),
		"no-egress": c.buildArgs(Spec{Kind: "chart_scan", JobID: "ro-2", WorkDir: workDir, NoEgress: true}, childEnv),
		"engine":    c.buildArgsWithEngine(Spec{Kind: "deploy", JobID: "ro-3", WorkDir: workDir}, childEnv, "/var/cache/alethia/engines/1.12.13"),
	} {
		if !hasFlag(args, "--read-only") {
			t.Errorf("%s: missing --read-only in argv: %v", name, args)
		}
		for i, a := range args {
			if strings.HasPrefix(a, "--tmpfs") || strings.HasPrefix(a, "--read-only-tmpfs") {
				t.Errorf("%s: unexpected %s in argv: %v", name, a, args)
			}
			if a == "-v" && i+1 < len(args) && strings.HasSuffix(args[i+1], ":rw") && args[i+1] != workDir+":"+workDir+":rw" {
				t.Errorf("%s: a writable bind other than the workdir: %s", name, args[i+1])
			}
		}
		// The read-only flag precedes the image; anything after the image is the container's command.
		ro, img := -1, -1
		for i, a := range args {
			switch a {
			case "--read-only":
				ro = i
			case c.Image:
				img = i
			}
		}
		if ro < 0 || img < 0 || ro > img {
			t.Errorf("%s: --read-only must come before the image: %v", name, args)
		}
	}
	// The stage's HOME and TMPDIR are under the workdir, and the runner's own TMPDIR never crosses.
	if !envHas(childEnv, "HOME="+filepath.Join(workDir, "home")) || !envHas(childEnv, "TMPDIR="+filepath.Join(workDir, "tmp")) {
		t.Errorf("child HOME and TMPDIR must be under the workdir, got %v", childEnv)
	}
	if envHas(childEnv, "TMPDIR=/runner/tmp") {
		t.Error("the runner's own TMPDIR crossed into the stage")
	}
}

// TestPrepareStageDirs_CreatesHomeAndTmpOwnerOnly checks Run's pre-start step: the stage's HOME
// and TMPDIR exist under the workdir before the container starts, owner-only.
func TestPrepareStageDirs_CreatesHomeAndTmpOwnerOnly(t *testing.T) {
	workDir := t.TempDir()
	if err := prepareStageDirs(workDir); err != nil {
		t.Fatalf("prepareStageDirs: %v", err)
	}
	for _, d := range []string{stageHome(workDir), stageTmp(workDir)} {
		info, err := os.Stat(d)
		if err != nil || !info.IsDir() {
			t.Fatalf("%s was not created: %v", d, err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Errorf("%s has mode %o, want 0700", d, perm)
		}
	}
	// Idempotent: a workdir that already has them is fine.
	if err := prepareStageDirs(workDir); err != nil {
		t.Errorf("second prepareStageDirs: %v", err)
	}
}

// TestRun_RefusesWhenTheStageDirsCannotBeCreated: a workdir where HOME or TMPDIR cannot be a
// directory is a refusal before any container starts, never a stage that finds nowhere to write.
func TestRun_RefusesWhenTheStageDirsCannotBeCreated(t *testing.T) {
	workDir := t.TempDir()
	if err := os.WriteFile(stageTmp(workDir), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := Container{Runtime: "no-such-runtime-binary", Image: "alethia/runner:test", Operator: "self"}
	err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "dirs-1", WorkDir: workDir, Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}, nil)
	if err == nil || !strings.Contains(err.Error(), "create the stage directory") {
		t.Fatalf("Run = %v, want the stage-directory refusal", err)
	}
}

// TestSandboxHardeningArgs_NoEgress asserts the exact isolation flags the container
// backend emits for a no-egress stage. Dropping any one of these is a sandbox escape
// (privilege escalation, network to the metadata service, or a writable host mount), so
// each is pinned. NON-VACUOUS: remove a flag from buildArgs → this fails.
func TestSandboxHardeningArgs_NoEgress(t *testing.T) {
	c := Container{Runtime: "docker", Image: "alethia/runner:test", Operator: "managed", PidsLimit: 512, MemLimit: "2g"}
	workDir := t.TempDir()
	spec := Spec{Kind: "chart_scan", JobID: "sec-1", WorkDir: workDir, NoEgress: true}
	childEnv := buildChildEnv([]string{"PATH=/usr/bin"}, workDir, nil)

	args := c.buildArgs(spec, childEnv)

	// Privilege-drop + no-new-privileges: block cap-based and setuid escalation.
	if !hasFlagPair(args, "--cap-drop", "ALL") {
		t.Errorf("missing --cap-drop ALL (privilege drop) in argv: %v", args)
	}
	if !hasFlagPair(args, "--security-opt", "no-new-privileges") {
		t.Errorf("missing --security-opt no-new-privileges in argv: %v", args)
	}
	// Read-only root filesystem (#9232): the stage writes only to its workdir.
	if !hasFlag(args, "--read-only") {
		t.Errorf("missing --read-only (read-only root filesystem) in argv: %v", args)
	}
	// No-egress ⇒ --network none (no route to 169.254.169.254 IMDS or anything else).
	if !hasFlagPair(args, "--network", "none") {
		t.Errorf("NoEgress stage MUST get --network none, got argv: %v", args)
	}
	// Resource caps (fork-bomb / memory-exhaustion containment).
	if !hasFlagPair(args, "--pids-limit", "512") {
		t.Errorf("missing --pids-limit 512 in argv: %v", args)
	}
	if !hasFlagPair(args, "--memory", "2g") {
		t.Errorf("missing --memory limit in argv: %v", args)
	}
	// Ephemeral: --rm --init (reaps zombies, no persistence across jobs).
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "--rm") || !strings.Contains(joined, "--init") {
		t.Errorf("expected --rm --init in argv: %v", args)
	}
	// The ONLY writable bind is the per-job workdir (mounted rw at its identical path).
	if !hasFlagPair(args, "-v", workDir+":"+workDir+":rw") {
		t.Errorf("expected the per-job workdir as the rw bind, got argv: %v", args)
	}
	// The image is the final token; no positional command overrides the entrypoint.
	if args[len(args)-1] != c.Image {
		t.Errorf("expected image %q as the last argv token, got %q", c.Image, args[len(args)-1])
	}
}

// TestSandboxHardeningArgs_EgressUsesConfiguredNetNotHost asserts that an egress-permitted
// stage is pinned to the configured (default-deny, IMDS-blocking) fleet network — NEVER the
// host network, which would expose the metadata service. NON-VACUOUS: if buildArgs stopped
// emitting --network for the configured net (falling back to the runtime default/host), the
// pair assertion fails.
func TestSandboxHardeningArgs_EgressUsesConfiguredNetNotHost(t *testing.T) {
	c := Container{Runtime: "docker", Image: "alethia/runner:test", Operator: "managed", EgressEnforced: true, Network: "alethia-egress"}
	workDir := t.TempDir()
	spec := Spec{Kind: "deploy", JobID: "sec-2", WorkDir: workDir}
	args := c.buildArgs(spec, buildChildEnv([]string{"PATH=/usr/bin"}, workDir, nil))

	if !hasFlagPair(args, "--network", "alethia-egress") {
		t.Errorf("expected the egress-filtered fleet net, got argv: %v", args)
	}
	if hasFlagPair(args, "--network", "host") {
		t.Fatalf("SANDBOX ESCAPE: --network host would expose the metadata service: %v", args)
	}
}

// TestSandboxHardeningArgs_CredDirsMountedReadOnly asserts that parent-activated credential
// directories cross into the child as READ-ONLY binds (so untrusted code cannot tamper with
// or exfiltrate-via-write the mounted cloud creds). NON-VACUOUS: an `:rw` cred mount fails.
func TestSandboxHardeningArgs_CredDirsMountedReadOnly(t *testing.T) {
	credDir := t.TempDir()
	workDir := t.TempDir()
	c := Container{Runtime: "docker", Image: "alethia/runner:test", Operator: "self"}
	// AWS_CONFIG_FILE points at a file under credDir → the backend RO-mounts its parent dir.
	childEnv := buildChildEnv([]string{"PATH=/usr/bin", "AWS_CONFIG_FILE=" + credDir + "/config"}, workDir, nil)
	args := c.buildArgs(Spec{Kind: "deploy", JobID: "sec-3", WorkDir: workDir}, childEnv)

	if !hasFlagPair(args, "-v", credDir+":"+credDir+":ro") {
		t.Errorf("expected cred dir %q mounted READ-ONLY, got argv: %v", credDir, args)
	}
	// It must NOT be writable.
	if hasFlagPair(args, "-v", credDir+":"+credDir+":rw") {
		t.Fatalf("cred dir mounted rw (tamperable): %v", args)
	}
}

// TestFailClosed_ManagedSandboxRefusesAmbiguousOperator pins the deny-on-AMBIGUITY property
// of the managed passthrough gate: with EnforceManaged set, ONLY an explicit "self" operator
// runs unsandboxed; every other operator string — including empty, mis-cased, and unknown
// values — REFUSES rather than silently downgrading to no isolation. This is the fail-closed
// (not fail-open) contract: a typo or unset ALETHIA_RUNNER_OPERATOR must not open the gate.
// NON-VACUOUS: flipping the check to fail-open (allowing on !=managed) makes the ambiguous
// cases run → these error assertions fail.
func TestFailClosed_ManagedSandboxRefusesAmbiguousOperator(t *testing.T) {
	spec := Spec{Kind: "deploy", JobID: "sec-4", WorkDir: t.TempDir()}
	run := func(operator string) error {
		return Passthrough{Operator: operator, EnforceManaged: true}.Run(context.Background(), spec, func(context.Context) error { return nil })
	}

	// Ambiguous / non-self operators MUST refuse (fail-closed).
	for _, operator := range []string{"", "managed", "Managed", "MANAGED", "self ", "sElF", "typo"} {
		if err := run(operator); err == nil {
			t.Errorf("EnforceManaged operator=%q ran unsandboxed — must fail closed", operator)
		}
	}
	// Only the exact "self" operator is lenient (customer's own cloud = their risk boundary).
	if err := run("self"); err != nil {
		t.Errorf("EnforceManaged operator=self should run (self is the trusted boundary): %v", err)
	}
	// And with EnforceManaged OFF, nothing refuses (today's trusted-managed default is unaffected).
	if err := (Passthrough{Operator: "managed"}).Run(context.Background(), spec, func(context.Context) error { return nil }); err != nil {
		t.Errorf("EnforceManaged=false should never refuse, got: %v", err)
	}
}

// TestFailClosed_ManagedContainerRefusesWithoutEgressEnforcement pins the container backend's
// fail-closed egress gate: a managed runner will NOT run an egress-permitted stage unless
// egress control is confirmed (EgressEnforced). Otherwise untrusted code could reach the
// metadata service and recover the fleet's storage key + bootstrap token. NON-VACUOUS:
// dropping the gate lets the deploy proceed → this error assertion fails.
func TestFailClosed_ManagedContainerRefusesWithoutEgressEnforcement(t *testing.T) {
	c := Container{Runtime: "docker", Image: "alethia/runner:test", Operator: "managed", EgressEnforced: false}
	spec := Spec{Kind: "deploy", JobID: "sec-5", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}

	err := c.Run(context.Background(), spec, func(context.Context) error {
		t.Fatal("job body must not execute — the egress gate should refuse first")
		return nil
	})
	if err == nil {
		t.Fatal("managed container without egress enforcement ran — must fail closed")
	}
	if !strings.Contains(err.Error(), "egress enforcement") {
		t.Errorf("expected an egress-enforcement refusal, got: %v", err)
	}
}

// TestFailClosed_ManagedSeparatedNetworkAdmitsOnlyTrustedStages pins what a separated network
// (NetworkSeparated, no allowlist) is enough for on a managed runner: a stage the runner marked
// Trusted passes the egress gate, and an unmarked stage — the zero value, so any call site that
// forgets — is refused exactly as before. NON-VACUOUS both ways: dropping the Trusted condition
// fails the second case; dropping NetworkSeparated from the gate fails the first.
func TestFailClosed_ManagedSeparatedNetworkAdmitsOnlyTrustedStages(t *testing.T) {
	c := Container{Runtime: "alethia-no-such-container-cli", Image: "alethia/runner:test", Operator: "managed", NetworkSeparated: true}
	run := func(trusted bool) error {
		spec := Spec{
			Kind: "deploy", JobID: "sec-sep", WorkDir: t.TempDir(), Trusted: trusted,
			Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
		}
		return c.Run(context.Background(), spec, func(context.Context) error {
			t.Fatal("the container backend never calls the in-process closure")
			return nil
		})
	}

	// Trusted: past the gate; it then fails only because the runtime CLI does not exist.
	if err := run(true); err == nil || strings.Contains(err.Error(), "egress enforcement") {
		t.Errorf("a trusted stage on a separated network must pass the egress gate, got: %v", err)
	}
	// Untrusted (the zero value): still refused by the gate.
	if err := run(false); err == nil || !strings.Contains(err.Error(), "egress enforcement") {
		t.Errorf("an untrusted stage needs the egress allowlist, not a separated network, got: %v", err)
	}
}

// TestFailClosed_TrustedStageStillNeedsSomeNetworkControl pins that Trusted alone relaxes nothing:
// a managed runner with neither the egress allowlist nor a separated network refuses a trusted
// stage too.
func TestFailClosed_TrustedStageStillNeedsSomeNetworkControl(t *testing.T) {
	c := Container{Runtime: "alethia-no-such-container-cli", Image: "alethia/runner:test", Operator: "managed"}
	spec := Spec{
		Kind: "deploy", JobID: "sec-trusted", WorkDir: t.TempDir(), Trusted: true,
		Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
	}
	err := c.Run(context.Background(), spec, nil)
	if err == nil || !strings.Contains(err.Error(), "egress enforcement") {
		t.Errorf("a trusted stage with no network control must be refused, got: %v", err)
	}
}
