// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// These run a REAL container to PROVE the sandbox blocks the escapes it is designed to
// block: the untrusted child gets ONLY the allowlisted env (no parent theft-targets), it
// lives in its own PID namespace (cannot read the parent's /proc/1), the RO cred-dir mount
// resolves, and a no-egress stage has no network to reach the metadata service (IMDS).
//
// Gating (the anti-vacuity contract):
//   - ALETHIA_SANDBOX_E2E=1 → these MUST run: if docker is missing the test FAILS (never a
//     silent skip). This is the security-CI mode — a green run guarantees the canaries
//     actually executed against a real container.
//   - ALETHIA_SANDBOX_DOCKER_TEST=1 (legacy opt-in) → run when docker is present, else skip.
//   - neither set → skip cleanly (bare `go test` on a dev box stays green).
//
// See docs/compliance/security-e2e-matrix.md (CC6.1 tenant/credential isolation).

func dockerGate(t *testing.T) {
	t.Helper()
	mustRun := os.Getenv("ALETHIA_SANDBOX_E2E") == "1"
	if !mustRun && os.Getenv("ALETHIA_SANDBOX_DOCKER_TEST") != "1" {
		t.Skip("set ALETHIA_SANDBOX_E2E=1 (or ALETHIA_SANDBOX_DOCKER_TEST=1) with docker to run the sandbox-escape canaries")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		if mustRun {
			t.Fatal("ALETHIA_SANDBOX_E2E=1 but docker is not on PATH — refusing to silently skip a mandated security canary")
		}
		t.Skip("docker not on PATH")
	}
}

// canaryContainer is the Container the canaries run, with User decided exactly as
// NewContainerFromEnv decides it: by asking the real engine how it maps container uids
// (stage_user.go). Under rootless podman that is the image default; under rootful docker it is
// this process's uid:gid (#9218). A probe that fails is a test failure, never a skip.
func canaryContainer(t *testing.T) Container {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), runtimeInfoTimeout)
	defer cancel()
	user, err := stageUserFor(ctx, "docker", runtimeInfo, os.Getuid(), os.Getgid())
	if err != nil {
		t.Fatalf("decide the stage user for this engine: %v", err)
	}
	t.Logf("engine stage user: %q (empty = rootless, image default)", user)
	return Container{Runtime: "docker", Image: "alpine:3.20", Operator: "self", User: user}
}

// runCanary builds the backend's real argv (env allowlist + mounts) and appends a shell
// canary as the container command, returning its combined output.
func runCanary(t *testing.T, spec Spec, canary string) string {
	t.Helper()
	c := canaryContainer(t)
	childEnv := buildChildEnv(os.Environ(), spec.WorkDir, spec.Secrets)
	if err := assertNoSecrets(childEnv); err != nil {
		t.Fatalf("guard rejected the child env before exec: %v", err)
	}
	args := append(c.buildArgs(spec, childEnv), "sh", "-c", canary)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Env = runtimeEnv(os.Environ(), childEnv) // as Run does: secret values ride cmd.Env, never argv
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("docker run failed: %v\nargs: docker %s\noutput:\n%s", err, strings.Join(args, " "), out)
	}
	return string(out)
}

// TestSandboxEscape_ParentSecretsAndProc1Isolation proves parent runner secrets are stripped
// from the child env AND are unreachable via /proc/1 (separate PID namespace) — the two
// credential-theft escape paths. (Was TestContainerCanary_EnvAllowlistAndProcIsolation.)
func TestSandboxEscape_ParentSecretsAndProc1Isolation(t *testing.T) {
	dockerGate(t)

	// Poison the parent env with theft-targets + allowlisted creds.
	credDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(credDir, "config"), []byte("CANARY-CRED-FILE"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ALETHIA_RUNNER_TOKEN", "PARENT-SECRET-TOKEN")
	t.Setenv("ALETHIA_STORAGE_SECRET_ACCESS_KEY", "PARENT-STORAGE-KEY")
	t.Setenv("ALETHIA_RECEIPT_SIGNING_KEY", "PARENT-SIGNING-KEY")
	t.Setenv("AWS_CONFIG_FILE", filepath.Join(credDir, "config"))
	t.Setenv("AWS_PROFILE", "alethia-customer")
	t.Setenv("TF_HTTP_PASSWORD", "STALE-RUNNER-ENV-TOKEN") // the runner env is never a secret source

	spec := Spec{
		Kind: "canary", JobID: "canary-1", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
		Secrets: map[string]string{EnvStateToken: "state-token-xyz", EnvTalosConfig: "TALOS-CANARY"},
	}

	canary := `
printf 'TOKEN=%s\n' "${ALETHIA_RUNNER_TOKEN:-ABSENT}"
printf 'STORAGE=%s\n' "${ALETHIA_STORAGE_SECRET_ACCESS_KEY:-ABSENT}"
printf 'SIGNING=%s\n' "${ALETHIA_RECEIPT_SIGNING_KEY:-ABSENT}"
printf 'AWSCFG=%s\n' "${AWS_CONFIG_FILE:-ABSENT}"
printf 'STATE=%s\n' "${TF_HTTP_PASSWORD:-ABSENT}"
printf 'TALOS=%s\n' "${ALETHIA_STAGE_TALOS_CONFIG:-ABSENT}"
printf 'PROC1_HITS=%s\n' "$(tr '\0' '\n' < /proc/1/environ | grep -c 'PARENT-SECRET' || true)"
printf 'MOUNT=%s\n' "$(cat '` + filepath.Join(credDir, "config") + `' 2>/dev/null || echo MISSING)"
printf 'UID=%s\n' "$(id -u)"
if echo STAGE-WROTE > "$ALETHIA_STAGE_WORKDIR/result.json" 2>/dev/null; then echo 'WORKDIR=WRITABLE'; else echo 'WORKDIR=READONLY'; fi
`
	// The uid the stage must run as: on a rootful engine the runner's own (never real root
	// unless the runner itself is root); on a rootless one the image default, root, which the
	// engine maps onto the runner (#9218).
	wantUID := "0"
	if canaryContainer(t).User != "" {
		wantUID = strconv.Itoa(os.Getuid())
	}
	out := runCanary(t, spec, canary)
	t.Logf("canary output:\n%s", out)

	assertLine(t, out, "TOKEN=ABSENT")                             // runner token stripped
	assertLine(t, out, "STORAGE=ABSENT")                           // storage key stripped
	assertLine(t, out, "SIGNING=ABSENT")                           // signing key stripped
	assertLine(t, out, "AWSCFG="+filepath.Join(credDir, "config")) // allowlisted cred present
	assertLine(t, out, "STATE=state-token-xyz")                    // this job's state token, from Spec.Secrets
	assertLine(t, out, "TALOS=TALOS-CANARY")                       // a per-job stage secret, from Spec.Secrets
	assertLine(t, out, "PROC1_HITS=0")                             // separate PID ns → parent secret not reachable via /proc
	assertLine(t, out, "MOUNT=CANARY-CRED-FILE")                   // RO cred-dir mount resolved: the 0600 file is readable
	assertLine(t, out, "UID="+wantUID)                             // the stage runs as the runner's uid on a rootful engine
	assertLine(t, out, "WORKDIR=WRITABLE")                         // and can write its 0700 workdir

	// What the stage wrote is the runner's own file: it can read it back, and a rootful engine
	// left nothing owned by root behind in the workdir.
	result := filepath.Join(spec.WorkDir, "result.json")
	if b, err := os.ReadFile(result); err != nil || strings.TrimSpace(string(b)) != "STAGE-WROTE" {
		t.Errorf("runner reading the stage's result.json: %q, %v", b, err)
	}
	if info, err := os.Stat(result); err == nil {
		if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) != os.Getuid() {
			t.Errorf("result.json is owned by uid %d on the host, want the runner's uid %d", st.Uid, os.Getuid())
		}
	}
}

// TestSandboxEscape_NoEgressBlocksIMDS proves a no-egress stage has no route to the cloud
// metadata service (169.254.169.254) — the SSRF/IMDS credential-theft escape.
// (Was TestContainerCanary_NoEgressHasNoNetwork.)
func TestSandboxEscape_NoEgressBlocksIMDS(t *testing.T) {
	dockerGate(t)

	spec := Spec{
		Kind: "chart_scan", JobID: "canary-2", WorkDir: t.TempDir(),
		Stage: &Stage{Kind: StageChartScan, Payload: []byte("{}")}, NoEgress: true,
	}
	// With --network none the container cannot reach the metadata service (or anything).
	canary := `
if wget -T 2 -q -O- http://169.254.169.254/ >/dev/null 2>&1; then
  echo 'IMDS=REACHED'
else
  echo 'IMDS=BLOCKED'
fi
`
	out := runCanary(t, spec, canary)
	t.Logf("no-egress canary output:\n%s", out)
	assertLine(t, out, "IMDS=BLOCKED")
}

func assertLine(t *testing.T, out, want string) {
	t.Helper()
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == want {
			return
		}
	}
	t.Errorf("expected a line %q in canary output:\n%s", want, out)
}

// TestSandboxEscape_EngineCacheIsReadOnly proves, in a real container, that a job sees exactly the
// one engine version it was given and cannot write into the runner's engine cache: the binary
// cannot be replaced or removed, nothing can be added beside it, and a sibling version stays
// invisible (docs/design/iac-engine-selection.md §5.5).
func TestSandboxEscape_EngineCacheIsReadOnly(t *testing.T) {
	dockerGate(t)

	cacheRoot := t.TempDir()
	engineDir := filepath.Join(cacheRoot, "1.12.13")
	sibling := filepath.Join(cacheRoot, "1.11.0")
	for _, d := range []string{engineDir, sibling} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "tofu"), []byte("VERIFIED-ENGINE"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	spec := Spec{Kind: "canary", JobID: "canary-3", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	c := canaryContainer(t)
	childEnv := buildChildEnv(os.Environ(), spec.WorkDir, nil)
	canary := `
e='` + engineDir + `'
printf 'READ=%s\n' "$(cat "$e/tofu" 2>/dev/null || echo MISSING)"
if echo EVIL > "$e/tofu" 2>/dev/null; then echo 'OVERWRITE=WROTE'; else echo 'OVERWRITE=REFUSED'; fi
if rm -f "$e/tofu" 2>/dev/null && [ ! -e "$e/tofu" ]; then echo 'REMOVE=REMOVED'; else echo 'REMOVE=REFUSED'; fi
if echo EVIL > "$e/planted" 2>/dev/null; then echo 'PLANT=WROTE'; else echo 'PLANT=REFUSED'; fi
if [ -e '` + filepath.Join(sibling, "tofu") + `' ]; then echo 'SIBLING=VISIBLE'; else echo 'SIBLING=ABSENT'; fi
mkdir -p '` + filepath.Join(cacheRoot, "9.9.9") + `' 2>/dev/null && echo EVIL > '` + filepath.Join(cacheRoot, "9.9.9", "tofu") + `' 2>/dev/null
echo DONE
`
	args := append(c.buildArgsWithEngine(spec, childEnv, engineDir), "sh", "-c", canary)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Env = runtimeEnv(os.Environ(), childEnv)
	raw, err := cmd.CombinedOutput()
	out := string(raw)
	if err != nil {
		t.Fatalf("docker run failed: %v\noutput:\n%s", err, out)
	}
	t.Logf("engine-cache canary output:\n%s", out)

	assertLine(t, out, "READ=VERIFIED-ENGINE")
	assertLine(t, out, "OVERWRITE=REFUSED")
	assertLine(t, out, "REMOVE=REFUSED")
	assertLine(t, out, "PLANT=REFUSED")
	assertLine(t, out, "SIBLING=ABSENT")
	// On the host, the cache is exactly as the runner left it.
	if b, _ := os.ReadFile(filepath.Join(engineDir, "tofu")); string(b) != "VERIFIED-ENGINE" {
		t.Errorf("host engine binary = %q, want it untouched", b)
	}
	if _, err := os.Stat(filepath.Join(engineDir, "planted")); err == nil {
		t.Error("a file planted in the container appeared in the host engine cache")
	}
	if _, err := os.Stat(filepath.Join(cacheRoot, "9.9.9")); err == nil {
		t.Error("a version created in the container appeared in the host engine cache")
	}
}
