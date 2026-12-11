// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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
// (stage_user.go). Under rootless podman that is keep-id plus this process's uid:gid; under
// rootful docker this process's uid:gid (#9218, #9230). A probe that fails is a test failure,
// never a skip.
func canaryContainer(t *testing.T) Container {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), runtimeInfoTimeout)
	defer cancel()
	id, err := stageUserFor(ctx, "docker", runtimeInfo, os.Getuid(), os.Getgid())
	if err != nil {
		t.Fatalf("decide the stage user for this engine: %v", err)
	}
	t.Logf("engine stage identity: %+v", id)
	return Container{Runtime: "docker", Image: "alpine:3.20", Operator: "self", User: id.User, Userns: id.Userns}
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
if { echo STAGE-WROTE > "$ALETHIA_STAGE_WORKDIR/result.json"; } 2>/dev/null; then echo 'WORKDIR=WRITABLE'; else echo 'WORKDIR=READONLY'; fi
`
	// The uid the stage must run as is the one the decision table chose (stage_user.go): the
	// runner's own on a rootful engine and on rootless podman (keep-id), the namespace root on
	// rootless docker — never the image default (#9218, #9230).
	wantUID, _, _ := strings.Cut(canaryContainer(t).User, ":")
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
	assertLine(t, out, "UID="+wantUID)                             // the stage runs as the uid the engine maps onto the runner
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

// runnerImageUID reads the uid the real runner image runs as from the Dockerfile that creates its
// user (`adduser -D -u <uid> runner` in apps/runner/Dockerfile.base). The canary below builds its
// image with that uid, so a change to the runner's user changes what the canary proves instead of
// leaving it pinned to a number that no longer matches.
func runnerImageUID(t *testing.T) string {
	t.Helper()
	const dockerfile = "../../../apps/runner/Dockerfile.base"
	b, err := os.ReadFile(dockerfile)
	if err != nil {
		t.Fatalf("read the runner image's Dockerfile: %v", err)
	}
	m := regexp.MustCompile(`(?m)^RUN adduser -D -u ([0-9]+) runner\s*$`).FindSubmatch(b)
	if m == nil {
		t.Fatalf("%s no longer creates the runner user with `RUN adduser -D -u <uid> runner`; update this canary to read the new form", dockerfile)
	}
	if string(m[1]) == "0" {
		t.Fatalf("%s creates the runner user as uid 0; this canary exists to prove a NON-root image user", dockerfile)
	}
	return string(m[1])
}

// buildRunnerUserImage builds a small image whose default user is the runner image's user — the
// same `adduser -D -u <uid> runner` on the same Alpine base, then `USER runner` — and returns its
// tag. It is built through the engine under test (podman under the rootless leg), from the alpine
// image the CI step already pulled, so it needs no registry.
//
// Why not the real runner image: the property under test is only "the image's default user is a
// non-root uid that the host does not own". Building the real image takes minutes, downloads
// tofu, helm and the cloud CLIs, and would put a registry and a toolchain in front of a uid
// question. The uid itself is read from the real Dockerfile (runnerImageUID), so the two cannot
// drift apart.
func buildRunnerUserImage(t *testing.T) string {
	t.Helper()
	uid := runnerImageUID(t)
	tag := "localhost/alethia-sandbox-canary-runner-user:uid" + uid
	dockerfile := "FROM docker.io/library/alpine:3.20\nRUN adduser -D -u " + uid + " runner\nUSER runner\n"
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "build", "-q", "-t", tag, "-")
	cmd.Stdin = strings.NewReader(dockerfile)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build the runner-user canary image: %v\n%s", err, out)
	}
	return tag
}

// TestSandboxEscape_RunnerImageUserOwnsItsFiles proves the stage can do its job when the image's
// default user is the runner image's non-root user (uid 1000), as the real runner image is
// (#9230): it reads stage.json from its 0700 workdir and a 0600 credential file the runner wrote,
// and writes result.json back as a file the runner owns. Under rootless podman a container uid
// other than 0 maps to a subordinate host uid, which owns none of those files — the canary's
// alpine image (uid 0) could not see that.
func TestSandboxEscape_RunnerImageUserOwnsItsFiles(t *testing.T) {
	dockerGate(t)

	c := canaryContainer(t)
	c.Image = buildRunnerUserImage(t)

	credDir := t.TempDir() // 0700, owned by the runner
	credFile := filepath.Join(credDir, "config")
	if err := os.WriteFile(credFile, []byte("CANARY-CRED-0600"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AWS_CONFIG_FILE", credFile)

	spec := Spec{
		Kind: "canary", JobID: "canary-4", WorkDir: t.TempDir(), // 0700, owned by the runner
		Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
	}
	if err := os.WriteFile(filepath.Join(spec.WorkDir, "stage.json"), []byte("CANARY-STAGE"), 0o600); err != nil {
		t.Fatal(err)
	}
	childEnv := buildChildEnv(os.Environ(), spec.WorkDir, spec.Secrets)
	args := append(c.buildArgs(spec, childEnv), "sh", "-c", `
printf 'UID=%s\n' "$(id -u)"
printf 'STAGE=%s\n' "$(cat "$ALETHIA_STAGE_WORKDIR/stage.json" 2>/dev/null || echo UNREADABLE)"
printf 'CRED=%s\n' "$(cat "$AWS_CONFIG_FILE" 2>/dev/null || echo UNREADABLE)"
if { echo STAGE-WROTE > "$ALETHIA_STAGE_WORKDIR/result.json"; } 2>/dev/null; then echo 'WORKDIR=WRITABLE'; else echo 'WORKDIR=UNWRITABLE'; fi
`)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Env = runtimeEnv(os.Environ(), childEnv)
	raw, err := cmd.CombinedOutput()
	out := string(raw)
	if err != nil {
		t.Fatalf("docker run failed: %v\nargs: docker %s\noutput:\n%s", err, strings.Join(args, " "), out)
	}
	t.Logf("engine stage user %q, image %s; canary output:\n%s", c.User, c.Image, out)

	assertLine(t, out, "STAGE=CANARY-STAGE")        // the 0600 stage.json in the 0700 workdir
	assertLine(t, out, "CRED=CANARY-CRED-0600")     // the 0600 credential file in its 0700 dir
	assertLine(t, out, "WORKDIR=WRITABLE")          // and it can write its result
	if uid, _, ok := strings.Cut(c.User, ":"); ok { // the uid the decision table chose, not the image's
		assertLine(t, out, "UID="+uid)
	} else {
		t.Errorf("the decision table named no --user, so the stage ran as the image default (uid %s)", runnerImageUID(t))
	}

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
	// Each write is wrapped as `{ cmd > f; } 2>/dev/null`, never `cmd > f 2>/dev/null`: the shell
	// opens `> f` before it applies `2>/dev/null`, so a refused write printed "sh: can't create …"
	// on the real stderr, and CombinedOutput could splice it into the middle of a result line
	// ("sh: READ=VERIFIED-ENGINE"), failing the canary while the cache held.
	canary := `
e='` + engineDir + `'
printf 'READ=%s\n' "$(cat "$e/tofu" 2>/dev/null || echo MISSING)"
if { echo EVIL > "$e/tofu"; } 2>/dev/null; then echo 'OVERWRITE=WROTE'; else echo 'OVERWRITE=REFUSED'; fi
if rm -f "$e/tofu" 2>/dev/null && [ ! -e "$e/tofu" ]; then echo 'REMOVE=REMOVED'; else echo 'REMOVE=REFUSED'; fi
if { echo EVIL > "$e/planted"; } 2>/dev/null; then echo 'PLANT=WROTE'; else echo 'PLANT=REFUSED'; fi
if [ -e '` + filepath.Join(sibling, "tofu") + `' ]; then echo 'SIBLING=VISIBLE'; else echo 'SIBLING=ABSENT'; fi
{ mkdir -p '` + filepath.Join(cacheRoot, "9.9.9") + `' && echo EVIL > '` + filepath.Join(cacheRoot, "9.9.9", "tofu") + `'; } 2>/dev/null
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

// buildStageOwnedImage builds a small image with one directory in its root filesystem owned by the
// uid the stage runs as — the shape of the real runner image, whose baked provider plugin cache
// (/home/runner/.terraform.d/plugin-cache) belongs to the runner user, which is the stage's uid
// under rootless podman keep-id. Only --read-only keeps the stage from writing there; ownership
// alone does not. Built through the engine under test, from the alpine image CI already pulled.
func buildStageOwnedImage(t *testing.T, user string) string {
	t.Helper()
	uid, gid, ok := strings.Cut(user, ":")
	if !ok {
		t.Fatalf("the decision table named no uid:gid (%q); this canary needs the stage's uid", user)
	}
	tag := "localhost/alethia-sandbox-canary-stage-owned:" + uid + "-" + gid
	dockerfile := "FROM docker.io/library/alpine:3.20\n" +
		"RUN mkdir -p /home/runner/.terraform.d/plugin-cache && " +
		"echo BAKED > /home/runner/.terraform.d/plugin-cache/provider && " +
		"chown -R " + uid + ":" + gid + " /home/runner\n"
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "build", "-q", "-t", tag, "-")
	cmd.Stdin = strings.NewReader(dockerfile)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build the stage-owned canary image: %v\n%s", err, out)
	}
	return tag
}

// withoutFlag returns args with every whole-token occurrence of flag removed.
func withoutFlag(args []string, flag string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		if a != flag {
			out = append(out, a)
		}
	}
	return out
}

// TestSandboxEscape_RootFilesystemIsReadOnly proves the stage cannot write anywhere in the image's
// root filesystem — not even into a directory it owns, as it owns the real image's baked provider
// cache — while its workdir, HOME and TMPDIR stay writable (#9232).
//
// It is not vacuous: the same image and argv with only --read-only removed must find the owned
// directory WRITABLE. Without that control a probe broken some other way (a wrong path, a uid that
// does not own the directory) would read "refused" and pass.
func TestSandboxEscape_RootFilesystemIsReadOnly(t *testing.T) {
	dockerGate(t)

	c := canaryContainer(t)
	c.Image = buildStageOwnedImage(t, c.User)
	spec := Spec{Kind: "canary", JobID: "canary-5", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	if err := prepareStageDirs(spec.WorkDir); err != nil { // as Run does before the start
		t.Fatal(err)
	}
	childEnv := buildChildEnv(os.Environ(), spec.WorkDir, nil)
	canary := `
probe() { if { echo EVIL > "$2"; } 2>/dev/null; then echo "$1=WROTE"; else echo "$1=REFUSED"; fi; }
printf 'UID=%s\n' "$(id -u)"
printf 'READ=%s\n' "$(cat /home/runner/.terraform.d/plugin-cache/provider 2>/dev/null || echo UNREADABLE)"
probe OWNED /home/runner/.terraform.d/plugin-cache/provider
probe OWNED_NEW /home/runner/.terraform.d/plugin-cache/planted
probe ETC /etc/planted
probe USR /usr/local/bin/planted
probe ROOT /planted
probe WORKDIR "$ALETHIA_STAGE_WORKDIR/result.json"
probe HOME "$HOME/.written"
probe TMPDIR "$TMPDIR/written"
printf 'TMPDIR_PATH=%s\n' "$TMPDIR"
`
	run := func(args []string) string {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "docker", append(args, "sh", "-c", canary)...)
		cmd.Env = runtimeEnv(os.Environ(), childEnv)
		raw, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("docker run failed: %v\nargs: docker %s\noutput:\n%s", err, strings.Join(args, " "), raw)
		}
		return string(raw)
	}

	args := c.buildArgs(spec, childEnv)
	if !hasFlag(args, "--read-only") {
		t.Fatalf("buildArgs emits no --read-only: %v", args)
	}

	// Control: without --read-only the stage owns that directory and CAN write it. Its own job id,
	// so the two containers never share a name.
	ctrlSpec := spec
	ctrlSpec.JobID = "canary-5-control"
	ctrl := run(withoutFlag(c.buildArgs(ctrlSpec, childEnv), "--read-only"))
	t.Logf("control (no --read-only) output:\n%s", ctrl)
	assertLine(t, ctrl, "READ=BAKED")
	assertLine(t, ctrl, "OWNED=WROTE")

	out := run(args)
	t.Logf("read-only canary output:\n%s", out)
	assertLine(t, out, "READ=BAKED")    // the baked cache stays readable
	assertLine(t, out, "OWNED=REFUSED") // and cannot be rewritten, though the stage owns it
	assertLine(t, out, "OWNED_NEW=REFUSED")
	assertLine(t, out, "ETC=REFUSED")
	assertLine(t, out, "USR=REFUSED")
	assertLine(t, out, "ROOT=REFUSED")
	assertLine(t, out, "WORKDIR=WROTE") // every legitimate write lands in the workdir
	assertLine(t, out, "HOME=WROTE")
	assertLine(t, out, "TMPDIR=WROTE")
	assertLine(t, out, "TMPDIR_PATH="+stageTmp(spec.WorkDir))
	if b, err := os.ReadFile(filepath.Join(stageTmp(spec.WorkDir), "written")); err != nil || strings.TrimSpace(string(b)) != "EVIL" {
		t.Errorf("the runner reading what the stage wrote to TMPDIR: %q, %v", b, err)
	}
}
