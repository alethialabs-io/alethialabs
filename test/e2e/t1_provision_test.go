// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build e2e_t1

// T1 — the hermetic provisioning keystone driven by the REAL runner BINARY.
//
// Build-tagged `e2e_t1` so it is OFF for bare `go test` and every-PR CI, and ON only
// in the merge-queue job (`ci.yml` → provision-e2e) where docker + kind + tofu +
// kubectl + helm and a Postgres service are all present:
//
//	cd test/e2e
//	go test -tags=e2e_t1 ./... -run TestT1RealRunnerKindProvisioning -v
//
// It extends the in-process T0 (packages/core/provisioner/deploy_e2e_test.go): here a
// separate runner PROCESS claims a QUEUED job from a real control plane over HTTP,
// runs the FULL RunDeployV2 spine against a genuine kind cluster, and reports back —
// so the claim / auth / status-callback / log-shipping paths are exercised too.
//
// # How each way this test could go VACUOUS is defeated
//
//   - kind never boots → the DEPLOY fails; the job reaches FAILED (not SUCCESS) and
//     the assertions fail. In the merge-queue job (ALETHIA_E2E_T1_REQUIRE=1) a missing
//     tool is a hard FAIL, never a skip — so the signal can't hollow out to a no-op.
//   - the runner never claims → WaitTerminal is a BOUNDED poll; it returns an error
//     (never blocks forever), failing the test loudly.
//   - "tofu apply exited 0" masquerading as a working cluster → we assert
//     cluster_name (spine not skipped) AND cluster_ready==true (WaitClusterReady +
//     WaitPodToAPIServer proved a reachable API + pod datapath), written to the DB by
//     the runner's real status callback.
//   - a nil/empty receipt → we require a signed receipt in the persisted metadata,
//     sealed to a 64-hex plan sha256, whose ed25519 signature VERIFIES under our pub.
//   - the run only proves in-process work → we assert a status callback reached
//     `jobs` (SUCCESS + metadata) AND log lines reached `job_logs`.
//   - ArgoCD merely INSTALLED but broken (an app stuck Progressing/Degraded/OutOfSync
//     used to pass this tier) → every expected Application must reach Healthy+Synced
//     via the independent kubeconfig, bounded by ALETHIA_E2E_ARGO_TIMEOUT. The
//     expected set is DERIVED from the persisted infra_services + addon_status
//     metadata, and an EMPTY derived set FAILS (never a vacuous assertion) — the
//     harness seeds a tiny add-on so it never is (see argocd_assert.go).
//   - a leaked cluster / cloud state → guaranteed teardown (RunDestroy + docker rm
//     fallback) registered BEFORE the deploy, and the runner process is killed.
package e2e

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// requireOrSkip enforces a prerequisite. In the merge-queue job (ALETHIA_E2E_T1_REQUIRE
// truthy) a missing prerequisite is a hard FAIL — a broken environment must never
// masquerade as a green skip. Elsewhere (a dev laptop) it skips cleanly.
func requireOrSkip(t *testing.T, cond bool, msg string) {
	t.Helper()
	if cond {
		return
	}
	if isTruthy(os.Getenv("ALETHIA_E2E_T1_REQUIRE")) {
		t.Fatalf("T1 prerequisite missing (ALETHIA_E2E_T1_REQUIRE set): %s", msg)
	}
	t.Skipf("T1 prerequisite missing: %s", msg)
}

func isTruthy(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func haveBin(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

// repoRoot resolves the repository root relative to THIS file (test/e2e/<file>).
func repoRoot(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	root, err := filepath.Abs(filepath.Join(filepath.Dir(thisFile), "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	return root
}

func TestT1RealRunnerKindProvisioning(t *testing.T) {
	// Prerequisites: every tool the real spine shells out to, plus a Postgres URL.
	for _, bin := range []string{"docker", "tofu", "kubectl", "helm", "kind", "go"} {
		requireOrSkip(t, haveBin(bin), bin+" not on PATH")
	}
	requireOrSkip(t, dockerReachable(t), "docker daemon not reachable")
	dbURL := os.Getenv("ALETHIA_DATABASE_URL")
	requireOrSkip(t, dbURL != "", "ALETHIA_DATABASE_URL is unset (the migrated control-plane DB)")

	root := repoRoot(t)
	// 24m30s: up to waitTimeout (8m) for the deploy plus ArgoAssertTimeout for the ArgoCD
	// convergence assertion, with 4m of headroom for the runner build + kind boot.
	//
	// The argo term is 12m30s, not 8m. T1 is LEAN (ALETHIA_E2E_ALL_ADDONS unset), and #3580 stopped
	// the lean tier deriving its budget from zero add-on charts while converging three. The ctx has
	// to move with it: leaving it at 20m would have kept a 4m reserve on paper while really giving
	// the argo wait 1m30s less than its own budget, and a cold `go build` of the runner plus a kind
	// boot spends most of that reserve. The wait would then be cancelled short and the failure would
	// report as an ArgoCD convergence timeout rather than as a ctx nobody resized — a misattribution
	// that costs an investigation, not just a re-run.
	//
	// ci.yml's `-timeout 30m` on this test is the rung above and was raised in the same change.
	//
	// The literal is now DERIVED (t1CtxBudget, t1_platform.go): the same 24m30s for the lean tier,
	// and wide enough for a raised ALETHIA_E2E_T1_WAIT or the full add-on surface
	// (platform-kind.yml), which a fixed number cancelled short.
	ctx, cancel := context.WithTimeout(context.Background(), t1CtxBudget(t1WaitTimeout(), ArgoAssertTimeout()))
	defer cancel()

	// ── Build the REAL runner binary (this is what makes T1 more than T0). ──
	runnerBin := filepath.Join(t.TempDir(), "alethia-runner")
	buildRunner(t, root, runnerBin)

	// ── Stage the templates so the runner resolves the LOCAL kind module. The runner
	// computes its template dir as `<project-templates>/<provider>`; we drive the
	// local module as Provider="hetzner", so we place a copy of the local template at
	// `project-templates/hetzner` and run the runner with this dir as its CWD. No
	// production runner code is changed. ──
	stage := t.TempDir()
	localTemplateSrc := filepath.Join(root, "infra", "templates", "project", "local")
	stagedTemplate := filepath.Join(stage, "project-templates", "hetzner")
	copyDir(t, localTemplateSrc, stagedTemplate)

	// ── Receipt signing key: give the runner the private half, keep the public half
	// to VERIFY the sealed receipt it produces. ──
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}

	// The runner's helm --wait for ArgoCD must expire INSIDE the T1 wait, so a hung install ends
	// the job FAILED with helm's own error instead of timing T1 out as PROCESSING (#5947).
	wait := t1WaitTimeout()
	argoInstall := t1ArgoInstallTimeout()
	if err := t1ArgoBudgetFits(argoInstall, wait); err != nil {
		t.Fatal(err)
	}

	// ── Real control plane over real Postgres. ──
	cp, err := NewControlPlane(ctx, dbURL)
	if err != nil {
		t.Fatalf("control plane: %v", err)
	}
	// One owner owns both the runner and the job: claim_next_job's self-runner branch scopes to
	// `j.org_id = v_runner_org_id` (#392), so a runner in a different org never claims the job.
	owner := newUUID()
	runnerID, runnerToken, err := cp.SeedRunner(ctx, owner, owner)
	if err != nil {
		t.Fatalf("seed runner: %v", err)
	}
	cp.Start()
	// LIFO cleanups: Close registered FIRST so it runs LAST — after teardown, which
	// reads state over HTTP from this same server.
	t.Cleanup(cp.Close)

	project := "alethia"
	env := "e2t1" + shortHex(t)
	clusterName := project + "-" + env

	jobID, err := cp.SeedDeployJob(ctx, project, env, owner)
	if err != nil {
		t.Fatalf("seed job: %v", err)
	}
	t.Logf("seeded QUEUED DEPLOY job %s targeting local kind template (cluster %s)", jobID, clusterName)

	// GUARANTEED teardown — registered BEFORE launching the runner so a mid-deploy
	// failure still tears the cluster down. Runs before cp.Close (LIFO).
	t.Cleanup(func() {
		dctx, dcancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer dcancel()
		if derr := TeardownCluster(dctx, cp.URL(), jobID, project, env, stagedTemplate, clusterName, testLogWriter{t}); derr != nil {
			t.Logf("teardown RunDestroy failed (docker rm fallback attempted): %v", derr)
		} else {
			t.Log("teardown: cluster destroyed")
		}
	})
	// ArgoCD DIAGNOSIS on failure — registered AFTER the teardown so LIFO runs it FIRST, while the
	// kind cluster still exists. It reads the cluster over its own kind kubeconfig, so it works
	// whether or not the runner got as far as writing one.
	diagDir := t.TempDir()
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		dctx, dcancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer dcancel()
		t.Logf("──── argocd namespace on failure ────\n%s", dumpT1ArgoDiagnosis(dctx, clusterName, diagDir))
	})

	// ── Load ArgoCD's images into kind the moment the runner creates it (#6044), so the kubelet
	// never pulls them from a registry that rate-limits anonymous pulls. Started BEFORE the runner,
	// and collected after the job goes terminal. ──
	preload := startT1ImagePreload(t, ctx, clusterName)

	// ── Launch the REAL runner process pointed at the control plane. ──
	var runnerOut bytes.Buffer
	runnerCtx, killRunner := context.WithCancel(ctx)
	defer killRunner()
	cmd := exec.CommandContext(runnerCtx, runnerBin)
	cmd.Dir = stage
	cmd.Env = append(os.Environ(),
		"ALETHIA_WEB_ORIGIN="+cp.URL(),
		"ALETHIA_RUNNER_ID="+runnerID,
		"ALETHIA_RUNNER_TOKEN="+runnerToken,
		"ALETHIA_RUNNER_OPERATOR=self",
		// A single-tenant test runner on a CI host with no nested container engine: jobs run
		// in-process, which a self-operated runner must ask for by name (agent/sandbox_select.go).
		"ALETHIA_SANDBOX_BACKEND=passthrough",
		"ALETHIA_RECEIPT_SIGNING_KEY="+base64.StdEncoding.EncodeToString(priv),
		"ALETHIA_CLUSTER_READY_TIMEOUT="+clusterReadyTimeout(),
		t1ArgoInstallTimeoutEnv+"="+argoInstall.String(),
		"ALETHIA_ARGOCD_TEMPLATES_DIR="+filepath.Join(root, "infra", "templates", "argocd"),
	)
	var runnerSink io.Writer = &runnerOut
	if p := os.Getenv("ALETHIA_E2E_T1_RUNNER_LOG"); p != "" {
		if f, ferr := os.Create(p); ferr == nil {
			t.Cleanup(func() { _ = f.Close() })
			runnerSink = io.MultiWriter(&runnerOut, f)
		}
	}
	cmd.Stdout = runnerSink
	cmd.Stderr = runnerSink
	if err := cmd.Start(); err != nil {
		t.Fatalf("start runner process: %v", err)
	}
	t.Cleanup(func() {
		killRunner()
		_ = cmd.Wait()
		if t.Failed() {
			t.Logf("──── runner process output ────\n%s", runnerOut.String())
		}
	})

	// ── Wait (bounded) for the job to go terminal, then assert on the REAL DB rows. ──
	status, err := cp.WaitTerminal(ctx, jobID, wait)
	preload.finish(t, err == nil && status == "SUCCESS")
	if err != nil {
		t.Fatalf("waiting for job to finish: %v\n──── runner output ────\n%s", err, runnerOut.String())
	}
	if status != "SUCCESS" {
		t.Fatalf("job terminal status = %q, want SUCCESS\n──── runner output ────\n%s", status, runnerOut.String())
	}

	_, metaRaw, err := cp.JobState(ctx, jobID)
	if err != nil {
		t.Fatalf("read job metadata: %v", err)
	}
	if len(metaRaw) == 0 {
		t.Fatal("job execution_metadata is empty — no status callback carried the post-apply result")
	}
	var meta struct {
		ClusterName   string          `json:"cluster_name"`
		ClusterReady  bool            `json:"cluster_ready"`
		VerifyReceipt json.RawMessage `json:"verify_receipt"`
		VerifyResult  json.RawMessage `json:"verify_result"`
	}
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("decode execution_metadata: %v\nraw: %s", err, metaRaw)
	}

	// (1) ClusterName present + correct ⇒ ExtractClusterName found talos_cluster_name
	//     and the post-apply spine was NOT skipped (the whole block is gated on it).
	if meta.ClusterName == "" {
		t.Fatal("cluster_name is empty in metadata — the post-apply spine was SKIPPED")
	}
	if meta.ClusterName != clusterName {
		t.Fatalf("cluster_name = %q, want %q", meta.ClusterName, clusterName)
	}
	// (2) cluster_ready ⇒ WaitClusterReady + WaitPodToAPIServer proved a reachable
	//     cluster (API answered, a node reached Ready, a pod reached the apiserver) —
	//     not merely that `tofu apply` exited 0.
	if !meta.ClusterReady {
		t.Fatal("cluster_ready is not true — the reachability gate did not pass")
	}
	// (3) A signed evidence receipt, sealed to the real plan hash + verifying under pub.
	if len(meta.VerifyResult) == 0 {
		t.Fatal("verify_result is absent — the verification gate did not run on the plan JSON")
	}
	planSHA, err := VerifySignedReceipt(meta.VerifyReceipt, pub)
	if err != nil {
		t.Fatalf("signed receipt assertion: %v", err)
	}
	t.Logf("verified signed receipt sealed to plan sha256 %s", planSHA)

	// (4) The claim/callback/log-shipping paths reached the DB: log lines exist and
	//     carry the runner's activity (proof the real HTTP log path ran, not in-proc).
	logCount, logContent, err := cp.JobLogs(ctx, jobID)
	if err != nil {
		t.Fatalf("read job logs: %v", err)
	}
	if logCount == 0 {
		t.Fatal("no job_logs rows — the runner's log-shipping path did not reach the DB")
	}
	if !strings.Contains(logContent, "Job claimed") {
		t.Fatalf("shipped logs missing the claim banner — got %d lines:\n%s", logCount, truncate(logContent, 2000))
	}
	t.Logf("%d log lines shipped to job_logs", logCount)

	// (5) INDEPENDENT reachability: fetch a host-usable kubeconfig via `kind` (not the
	//     runner's side-effect, not the scrubbed DB metadata) and prove a node is Ready.
	kc := assertKubeconfigNodesReady(t, ctx, clusterName)

	// (6) GitOps actually CONVERGED (BYOC A0.2): every ArgoCD Application the deploy is
	//     on record as having shipped — derived from the persisted infra_services +
	//     addon_status metadata, never hardcoded, never empty — must reach Healthy AND
	//     Synced over the same independent kubeconfig. A degraded/missing app fails
	//     the tier instead of sliding by as "installed".
	// T1 drives the LOCAL kind module as Provider="hetzner" (see the template staging
	// above), so it takes the INSTALLING branch of the metrics-server gate — kind, like
	// Talos, ships no metrics-server. Unchanged behaviour from before #1722.
	expectedApps, err := DeriveExpectedArgoApps("hetzner", metaRaw)
	if err != nil {
		t.Fatalf("derive expected ArgoCD apps: %v\nraw metadata: %s", err, metaRaw)
	}
	// THE FULL SURFACE (platform-kind.yml, ALETHIA_E2E_ALL_ADDONS=1): the platform layer the
	// real-cloud full bar asserts, on kind. The derived set must still cover the whole catalog
	// (checked BEFORE the partition, as PartitionExcludedAddOns requires), and the add-ons whose
	// dependency is a cloud service kind cannot stand in for are withheld, reported and ratcheted
	// (t1_platform.go). The lean tier is unchanged: it asserts everything it derived.
	asserted := expectedApps
	var withheld []string
	if AllAddOnsEnabled() {
		if err := RequireAllAddOnsExpected(expectedApps); err != nil {
			t.Fatal(err)
		}
		asserted, withheld = PartitionKindPlatformAddOns("hetzner", expectedApps)
		t.Log(DescribeKindWithheld("hetzner", withheld))
	}
	t.Logf("asserting ArgoCD Applications reach Healthy+Synced: %v", asserted)
	if err := AssertArgoAppsHealthy(ctx, kc, asserted, ArgoAssertTimeout()); err != nil {
		t.Fatalf("ArgoCD application health assertion failed: %v", err)
	}
	t.Logf("all %d expected ArgoCD Applications are Healthy+Synced", len(asserted))
	if err := AssertNoStaleKindWithheld(ctx, kc, "hetzner", withheld); err != nil {
		t.Fatal(err)
	}
}

// assertKubeconfigNodesReady fetches the kind cluster's kubeconfig independently,
// asserts `kubectl get nodes` reports at least one Ready node, and returns the path
// of the written kubeconfig for follow-on assertions (the ArgoCD health check).
func assertKubeconfigNodesReady(t *testing.T, ctx context.Context, clusterName string) string {
	t.Helper()
	kubeconfig, err := KindKubeconfig(ctx, clusterName)
	if err != nil {
		t.Fatalf("fetch independent kubeconfig: %v", err)
	}
	kc := filepath.Join(t.TempDir(), "kubeconfig")
	if err := os.WriteFile(kc, kubeconfig, 0o600); err != nil {
		t.Fatal(err)
	}
	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "kubectl", "get", "nodes", "--no-headers")
	cmd.Env = append(os.Environ(), "KUBECONFIG="+kc)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("kubectl get nodes via independent kubeconfig failed: %v\n%s", err, out)
	}
	if !HasReadyNode(string(out)) {
		t.Fatalf("no Ready node via the independent kubeconfig:\n%s", out)
	}
	t.Logf("independent kubectl get nodes:\n%s", out)
	return kc
}

// buildRunner compiles the real runner binary from apps/runner/cmd/runner.
func buildRunner(t *testing.T, root, outBin string) {
	t.Helper()
	cctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, "go", "build", "-o", outBin, "./cmd/runner")
	cmd.Dir = filepath.Join(root, "apps", "runner")
	// Build in WORKSPACE mode (the repo go.work), exactly like the `go` CI job resolves
	// apps/runner + packages/core. Our own test process runs with GOWORK=off (the e2e
	// module is not in the workspace), so point the child explicitly at the go.work.
	cmd.Env = append(os.Environ(), "GOWORK="+filepath.Join(root, "go.work"))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build runner binary: %v\n%s", err, out)
	}
}

// copyDir copies the regular files of a flat template dir (the local module is flat).
func copyDir(t *testing.T, src, dst string) {
	t.Helper()
	if err := os.MkdirAll(dst, 0o755); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		t.Fatalf("read template dir: %v", err)
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(src, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dst, e.Name()), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func dockerReachable(t *testing.T) bool {
	t.Helper()
	cctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return exec.CommandContext(cctx, "docker", "info").Run() == nil
}

// clusterReadyTimeout is the runner's WaitClusterReady gate timeout — kind is slower
// than the in-process T0, so 3m by default (overridable for slow CI).
func clusterReadyTimeout() string {
	if v := strings.TrimSpace(os.Getenv("ALETHIA_CLUSTER_READY_TIMEOUT")); v != "" {
		return v
	}
	return "3m"
}

func shortHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand: %v", err)
	}
	return hex.EncodeToString(b)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…(truncated)"
}

// t1ImagePreload is the running PreloadIntoKind goroutine and the way to collect its result.
type t1ImagePreload struct {
	images []string
	done   chan error
	cancel context.CancelFunc
}

// startT1ImagePreload reads the image list the workflow pulled (T1PreloadImagesEnv) and starts
// loading it into clusterName in the background. In the merge-queue job (ALETHIA_E2E_T1_REQUIRE) a
// missing or unreadable list is a hard FAIL, so the pre-load cannot silently drop out of the
// workflow; elsewhere it is skipped and the kubelet pulls as it always did.
func startT1ImagePreload(t *testing.T, ctx context.Context, clusterName string) *t1ImagePreload {
	t.Helper()
	p := &t1ImagePreload{}
	path := strings.TrimSpace(os.Getenv(T1PreloadImagesEnv))
	if path == "" {
		if isTruthy(os.Getenv("ALETHIA_E2E_T1_REQUIRE")) {
			t.Fatalf("%s is unset: the workflow must pull ArgoCD's images for T1 to load into kind (#6044)", T1PreloadImagesEnv)
		}
		t.Logf("%s unset — not pre-loading ArgoCD's images; the kubelet will pull them", T1PreloadImagesEnv)
		return p
	}
	images, err := ReadImageList(path)
	if err != nil {
		t.Fatalf("read the pre-load image list: %v", err)
	}
	// The archive is what makes the load work on a containerd-store Docker (#7698). The merge-queue
	// job must provide it; a missing file there is a workflow bug, never a reason to fall back.
	archive := strings.TrimSpace(os.Getenv(T1PreloadArchiveEnv))
	if archive != "" {
		if _, err := os.Stat(archive); err != nil {
			t.Fatalf("the pre-load archive %s=%s: %v", T1PreloadArchiveEnv, archive, err)
		}
	} else if isTruthy(os.Getenv("ALETHIA_E2E_T1_REQUIRE")) {
		t.Fatalf("%s is unset: the workflow must archive ArgoCD's images for T1 to load into kind (#7698)", T1PreloadArchiveEnv)
	}
	p.images = images
	p.done = make(chan error, 1)
	lctx, cancel := context.WithCancel(ctx)
	p.cancel = cancel
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		p.done <- PreloadIntoKind(lctx, clusterName, images, ExecKind,
			PreloadOptions{Poll: 5 * time.Second, MaxFailures: 10, Archive: archive}, t.Logf)
	}()
	// A t.Fatal between here and finish would otherwise leave the goroutine logging into a test that
	// has completed. Registered after the teardown, so it runs BEFORE it: loading stops before the
	// cluster is deleted.
	t.Cleanup(func() {
		cancel()
		<-exited
	})
	return p
}

// finish collects the pre-load's result. After a SUCCESSFUL job the load is given up to three more
// minutes, and a failed or unfinished load is a WARNING, never a failure: the job passing already
// proved the provisioning, and a load that cannot work on this runner (see t1PreloadWarning) must
// not turn every queue build red. After a failed job the load is stopped at once and only logged,
// because the job's own failure is the one to report.
func (p *t1ImagePreload) finish(t *testing.T, jobSucceeded bool) {
	t.Helper()
	if p.done == nil {
		return
	}
	defer p.cancel()
	if !jobSucceeded {
		p.cancel()
		t.Logf("pre-load of %d image(s) after a failed job: %v", len(p.images), <-p.done)
		return
	}
	var err error
	select {
	case err = <-p.done:
	case <-time.After(3 * time.Minute):
		p.cancel()
		err = fmt.Errorf("not finished 3m after the job succeeded: %w", <-p.done)
	}
	if err != nil {
		msg := t1PreloadWarning(p.images, err)
		t.Log(msg)
		// Straight to stdout, unindented, so Actions reads it as a workflow command; t.Log indents.
		fmt.Printf("::warning title=T1 image pre-load did not complete (#6044)::%s\n", strings.ReplaceAll(msg, "\n", " "))
	}
}

// t1PreloadWarning says which images did not reach kind and the likeliest reason. kind v0.30 imports
// with `ctr images import --all-platforms`, so an archive holding an index whose other platforms'
// blobs were never pulled fails every import the same way — what `kind load docker-image` produced
// on a containerd-store Docker until the archive was saved for one platform (#7698).
func t1PreloadWarning(images []string, err error) string {
	return fmt.Sprintf("ArgoCD's images were NOT loaded into kind, so the kubelet pulled them itself "+
		"(the anonymous ECR Public exposure is back for this run): %s. Error: %v. If every attempt failed "+
		"in `ctr images import` with `content digest … not found`, the archive carries platforms it has "+
		"no blobs for: check that scripts/e2e/t1-kind-images.sh saved it with `--platform` (#7698), and "+
		"that the T1 step sets %s.", strings.Join(images, ", "), err, T1PreloadArchiveEnv)
}

// testLogWriter pipes provisioner teardown output into the test log.
type testLogWriter struct{ t *testing.T }

func (w testLogWriter) Write(p []byte) (int, error) {
	w.t.Logf("%s", bytes.TrimRight(p, "\n"))
	return len(p), nil
}

// dumpT1ArgoDiagnosis fetches the kind cluster's kubeconfig independently of the runner, writes it
// under dir, and renders the argocd namespace's pods and events plus a describe of every non-Ready
// pod. Every step's failure is rendered in place rather than returned, so a partial dump still
// reaches the log.
func dumpT1ArgoDiagnosis(ctx context.Context, clusterName, dir string) string {
	kubeconfig, err := KindKubeconfig(ctx, clusterName)
	if err != nil {
		return fmt.Sprintf("argocd diagnosis unavailable: %v", err)
	}
	kc := filepath.Join(dir, "kubeconfig-argocd-diag")
	if err := os.WriteFile(kc, kubeconfig, 0o600); err != nil {
		return fmt.Sprintf("argocd diagnosis unavailable: write kubeconfig: %v", err)
	}
	var b strings.Builder
	section := func(title string, out []byte, err error) {
		fmt.Fprintf(&b, "── kubectl %s ──\n", title)
		if len(out) > 0 {
			b.Write(out)
			if !strings.HasSuffix(string(out), "\n") {
				b.WriteString("\n")
			}
		}
		if err != nil {
			fmt.Fprintf(&b, "(error: %v)\n", err)
		}
	}
	get := t1ArgoGetArgv()
	out, err := kubectlRead(ctx, 60*time.Second, kc, get...)
	section(strings.Join(get, " "), out, err)
	// Every Application and every namespace's events: on the full surface (platform-kind.yml) the
	// loser is usually an add-on, not ArgoCD itself, and its namespace is not argocd.
	for _, argv := range [][]string{t1AppsWideArgv(), t1EventsArgv()} {
		out, err := kubectlRead(ctx, 60*time.Second, kc, argv...)
		section(strings.Join(argv, " "), out, err)
	}

	podsJSON, err := kubectlRead(ctx, 60*time.Second, kc, t1ArgoPodsJSONArgv()...)
	if err != nil {
		fmt.Fprintf(&b, "(cannot list argocd pods as JSON: %v)\n", err)
		return b.String()
	}
	names, err := notReadyPodNames(podsJSON)
	if err != nil {
		fmt.Fprintf(&b, "(cannot decode argocd pods: %v)\n", err)
		return b.String()
	}
	if len(names) == 0 {
		b.WriteString("every non-terminal argocd pod is Ready\n")
		return b.String()
	}
	for _, name := range names {
		desc := t1ArgoDescribeArgv(name)
		out, err := kubectlRead(ctx, 60*time.Second, kc, desc...)
		section(strings.Join(desc, " "), out, err)
	}
	return b.String()
}
