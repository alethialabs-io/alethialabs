// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

var goldenNow = time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)

// TestGoldenStepsCatalogue holds the catalogue to its own rules: unique ids, the required G1–G10
// plus G5a, G5a after G8 (it reads G8's health and URL), and every step naming at least one open
// issue that delivers it — so a NOT_PROVABLE line always says what to wait for.
func TestGoldenStepsCatalogue(t *testing.T) {
	want := []string{"G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G5a", "G9", "G10"}
	if got := strings.Join(goldenStepIDs(), " "); got != strings.Join(want, " ") {
		t.Fatalf("golden steps = %s, want %s", got, strings.Join(want, " "))
	}
	for _, s := range goldenSteps {
		if s.Does == "" || s.Asserts == "" {
			t.Errorf("%s: says neither what it does nor what it asserts", s.ID)
		}
		if len(s.Blockers) == 0 {
			t.Errorf("%s: names no blocking issue, so its NOT_PROVABLE line would say nothing", s.ID)
		}
		for _, b := range s.Blockers {
			if b.Issue <= 0 || b.What == "" {
				t.Errorf("%s: blocker %+v names no issue or no reason", s.ID, b)
			}
		}
	}
}

// TestGoldenStepsMatchTheIntegrityCheck pins the catalogue to GOLDEN_REQUIRED_STEPS in
// check-proof-integrity.sh, which refuses a bundle missing any of them. Two lists in two languages
// drift unless one is read against the other.
func TestGoldenStepsMatchTheIntegrityCheck(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "demos", "proofs", "check-proof-integrity.sh"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^GOLDEN_REQUIRED_STEPS="([^"]+)"$`).FindSubmatch(raw)
	if m == nil {
		t.Fatal("check-proof-integrity.sh declares no GOLDEN_REQUIRED_STEPS")
	}
	if got, want := string(m[1]), strings.Join(goldenStepIDs(), " "); got != want {
		t.Fatalf("check-proof-integrity.sh requires %q, the catalogue is %q", got, want)
	}
}

// TestGoldenProvidersMatchTheResolver pins goldenProviders to dimension_providers() in
// resolve-dimension.sh, which the workflow uses to refuse any other cloud before anything is built.
func TestGoldenProvidersMatchTheResolver(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "scripts", "e2e", "resolve-dimension.sh"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^\s*golden\)\s*echo\s+"([^"]+)"`).FindSubmatch(raw)
	if m == nil {
		t.Fatal("resolve-dimension.sh has no golden arm in dimension_providers")
	}
	if got, want := string(m[1]), strings.Join(goldenProviders, " "); got != want {
		t.Fatalf("resolver allows %q, golden.go allows %q", got, want)
	}
	if goldenProviderAllowed(goldenComingProvider) {
		t.Fatalf("%s is shown as coming and must not be a golden cloud yet", goldenComingProvider)
	}
	if !regexp.MustCompile(`(?m)^\s*echo "ALETHIA_E2E_GOLDEN=1"$`).Match(raw) {
		t.Fatalf("resolve-dimension.sh's golden fidelity does not export %s=1", envGolden)
	}
}

// TestGoldenFixtureContract holds the golden app to what the run reads: three processes named in
// the Procfile and in expected-design.json, port 8080 and the build commit in the image, the three
// stores a scanner can see, and every key judgeGoldenG8 parses present in the app's health body.
func TestGoldenFixtureContract(t *testing.T) {
	read := func(rel string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(goldenFixtureDir, rel))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	fx, err := loadGoldenFixture(goldenFixtureDir)
	if err != nil {
		t.Fatal(err)
	}
	if fx.Version == "" {
		t.Fatal("FIXTURE_VERSION is empty")
	}
	procfile := read("Procfile")
	for _, s := range fx.Expected.Services {
		if !regexp.MustCompile(`(?m)^` + regexp.QuoteMeta(s.Name) + `: python -m app\.` + regexp.QuoteMeta(s.Name) + `$`).MatchString(procfile) {
			t.Errorf("Procfile does not run %s as app.%s", s.Name, s.Name)
		}
		if _, err := os.Stat(filepath.Join(goldenFixtureDir, "app", s.Name+".py")); err != nil {
			t.Errorf("service %s has no app/%s.py", s.Name, s.Name)
		}
	}
	types := map[string]string{}
	for _, s := range fx.Expected.Services {
		types[s.Name] = s.Type
	}
	if types["web"] != "deployment" || types["migrate"] != "job" || types["heartbeat"] != "cronjob" {
		t.Errorf("expected-design.json service types = %v, want web deployment, migrate job, heartbeat cronjob", types)
	}
	if fx.Expected.Services[0].Replicas != 2 || fx.Expected.Services[0].Port != 8080 {
		t.Errorf("web must be two replicas on 8080: %+v", fx.Expected.Services[0])
	}
	wantRes := "postgres redis bucket registry dns_zone"
	if got := strings.Join(fx.Expected.Resources, " "); got != wantRes {
		t.Errorf("resources = %q, want %q", got, wantRes)
	}
	if len(fx.Expected.Bindings) != 3 || !fx.Expected.Hostname.TLS || fx.Expected.Hostname.Label != "web" {
		t.Errorf("want three web bindings and a TLS hostname web.<domain>: %+v %+v", fx.Expected.Bindings, fx.Expected.Hostname)
	}
	docker := read("Dockerfile")
	for _, w := range []string{"EXPOSE 8080", "ARG GIT_COMMIT", "ENV GIT_COMMIT=${GIT_COMMIT}", "USER 10001"} {
		if !strings.Contains(docker, w) {
			t.Errorf("Dockerfile lacks %q", w)
		}
	}
	compose := read("compose.yaml")
	for _, w := range []string{"image: postgres:", "image: redis:", "image: minio/minio:"} {
		if !strings.Contains(compose, w) {
			t.Errorf("compose.yaml lacks %q — a scanner reads the stores from it", w)
		}
	}
	if strings.Contains(compose, ":latest") {
		t.Error("compose.yaml pins an image to :latest")
	}
	web := read("app/web.py")
	for _, key := range []string{`"ok"`, `"service"`, `"commit"`, `"checks"`, `"postgres"`, `"redis"`, `"bucket"`, `"heartbeats"`, `"migrated"`, `"secret_sha256"`, `query.get("deep") == ["1"]`, "golden-emit token=", "/crash"} {
		if !strings.Contains(web, key) {
			t.Errorf("app/web.py does not carry %s, which the run reads", key)
		}
	}
	if !strings.Contains(read("app/release.py"), "BROKEN = False") {
		t.Error("app/release.py must ship BROKEN = False; only G11's bad commit flips it")
	}
	if !strings.Contains(read("app/common.py"), "hashlib.sha256(value") {
		t.Error("the app must serve the secret's SHA-256 only, never its value")
	}
	for _, line := range strings.Split(web, "\n") {
		if strings.Contains(line, "print(") && strings.Contains(line, "secret") {
			t.Errorf("app/web.py prints something about the secret: %s", strings.TrimSpace(line))
		}
	}
}

// TestGoldenPreflightToday is the state of this commit: no step has a driver, so the preflight
// refuses before any spend on every golden cloud, every step NOT_PROVABLE with its blocker, and the
// verdict is FAIL — never a skip that reads green.
func TestGoldenPreflightToday(t *testing.T) {
	for _, p := range goldenProviders {
		s, err := goldenPreflight(p, "abc", "1", goldenDrivers, goldenNow)
		if !errors.Is(err, errGoldenNotProvable) {
			t.Fatalf("%s: err = %v, want errGoldenNotProvable", p, err)
		}
		if s.Verdict != goldenFail || s.Phase != "preflight" || !strings.HasPrefix(s.Why, "refused before any spend") {
			t.Fatalf("%s: summary %s/%s/%q", p, s.Verdict, s.Phase, s.Why)
		}
		if len(s.Steps) != len(goldenSteps) {
			t.Fatalf("%s: %d steps, want %d", p, len(s.Steps), len(goldenSteps))
		}
		for _, st := range s.Steps {
			if st.Verdict != goldenNotProvable || !strings.HasPrefix(st.Why, "not yet provable: #") || len(st.Blockers) == 0 {
				t.Errorf("%s %s: %s %q", p, st.ID, st.Verdict, st.Why)
			}
		}
	}
}

// TestGoldenPreflightRefusesOtherClouds: GCP is shown "coming" and refused; an unknown cloud too.
func TestGoldenPreflightRefusesOtherClouds(t *testing.T) {
	if _, err := goldenPreflight("gcp", "", "1", goldenDrivers, goldenNow); err == nil || !strings.Contains(err.Error(), "coming") {
		t.Fatalf("gcp: err = %v, want a 'coming' refusal", err)
	}
	for _, p := range []string{"alibaba", "civo", ""} {
		if _, err := goldenPreflight(p, "", "1", goldenDrivers, goldenNow); err == nil || errors.Is(err, errGoldenNotProvable) {
			t.Fatalf("%q: err = %v, want an outright refusal", p, err)
		}
	}
}

// goldenAllDrivers returns a driver per step that answers v.
func goldenAllDrivers(v goldenVerdict) map[string]goldenDriver {
	out := map[string]goldenDriver{}
	for _, s := range goldenSteps {
		out[s.ID] = func(context.Context, *goldenRun) goldenStepResult {
			return goldenStepResult{Verdict: v, Why: "fixture"}
		}
	}
	return out
}

// TestGoldenPreflightWithEveryDriver: once every step has a driver, the run may spend.
func TestGoldenPreflightWithEveryDriver(t *testing.T) {
	s, err := goldenPreflight("aws", "abc", "1", goldenAllDrivers(goldenPass), goldenNow)
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if !strings.Contains(s.Why, "may spend") {
		t.Fatalf("why = %q", s.Why)
	}
	// One step without a driver is enough to refuse.
	partial := goldenAllDrivers(goldenPass)
	delete(partial, "G10")
	if _, err := goldenPreflight("hetzner", "abc", "1", partial, goldenNow); !errors.Is(err, errGoldenNotProvable) {
		t.Fatalf("one missing driver: err = %v", err)
	}
}

// TestGoldenSummarize: a missing step is a FAIL, a NOT_PROVABLE step is not a pass, extra day-2
// steps are kept without deciding the verdict, and malformed input is refused.
func TestGoldenSummarize(t *testing.T) {
	all := func(v goldenVerdict) []goldenStepResult {
		var rs []goldenStepResult
		for _, s := range goldenSteps {
			rs = append(rs, goldenStepResult{ID: s.ID, Verdict: v, Why: "x"})
		}
		return rs
	}
	s, err := goldenSummarize("aws", "sha", "1", "run", all(goldenPass), goldenNow)
	if err != nil || s.Verdict != goldenPass || s.Schema != goldenSummarySchema || s.WrittenAt != "2027-01-01T00:00:00Z" {
		t.Fatalf("all pass: %v %+v", err, s)
	}
	missing := all(goldenPass)[1:]
	s, _ = goldenSummarize("aws", "sha", "1", "run", missing, goldenNow)
	if s.Verdict != goldenFail || s.Steps[0].ID != "G1" || s.Steps[0].Verdict != goldenFail || !strings.HasPrefix(s.Steps[0].Why, "missing") {
		t.Fatalf("missing G1: %+v", s.Steps[0])
	}
	np := all(goldenPass)
	np[3].Verdict = goldenNotProvable
	if s, _ = goldenSummarize("aws", "sha", "1", "run", np, goldenNow); s.Verdict != goldenFail || !strings.Contains(s.Why, "G4 NOT_PROVABLE") {
		t.Fatalf("not provable read as a pass: %+v", s)
	}
	extra := append(all(goldenPass), goldenStepResult{ID: "G-HA", Verdict: goldenFail, Why: "x"}, goldenStepResult{ID: "G12", Verdict: goldenPass})
	if s, _ = goldenSummarize("hetzner", "sha", "1", "run", extra, goldenNow); s.Verdict != goldenPass || len(s.Steps) != len(goldenSteps)+2 || s.Steps[len(s.Steps)-2].ID != "G-HA" {
		t.Fatalf("extra steps: %+v", s)
	}
	for name, bad := range map[string][]goldenStepResult{
		"unknown step":  {{ID: "G99", Verdict: goldenPass}},
		"duplicate":     {{ID: "G1", Verdict: goldenPass}, {ID: "G1", Verdict: goldenPass}},
		"wrong verdict": {{ID: "G1", Verdict: "SKIPPED"}},
	} {
		if _, err := goldenSummarize("aws", "sha", "1", "run", bad, goldenNow); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// TestRunGoldenSteps: drivers run in order; the first step that does not pass stops the run, and
// every later step is still listed, as FAIL "not reached".
func TestRunGoldenSteps(t *testing.T) {
	d := goldenAllDrivers(goldenPass)
	d["G3"] = func(context.Context, *goldenRun) goldenStepResult {
		return goldenStepResult{Verdict: goldenFail, Why: "boom"}
	}
	out := runGoldenSteps(context.Background(), &goldenRun{Provider: "aws"}, d)
	if len(out) != len(goldenSteps) || out[0].Verdict != goldenPass || out[2].Verdict != goldenFail || out[2].ID != "G3" {
		t.Fatalf("%+v", out)
	}
	if out[3].Verdict != goldenFail || !strings.Contains(out[3].Why, "not reached: G3") {
		t.Fatalf("after a failure: %+v", out[3])
	}
	none := runGoldenSteps(context.Background(), &goldenRun{}, map[string]goldenDriver{})
	if none[0].Verdict != goldenNotProvable || none[1].Verdict != goldenFail {
		t.Fatalf("no drivers: %+v", none[:2])
	}
}

// TestRegisterGoldenDriver: an unknown step and a second registration both panic.
func TestRegisterGoldenDriver(t *testing.T) {
	saved := goldenDrivers
	t.Cleanup(func() { goldenDrivers = saved })
	goldenDrivers = map[string]goldenDriver{}
	noop := func(context.Context, *goldenRun) goldenStepResult { return goldenStepResult{} }
	registerGoldenDriver("G6", noop)
	if _, ok := goldenDrivers["G6"]; !ok {
		t.Fatal("not registered")
	}
	for name, id := range map[string]string{"duplicate": "G6", "unknown": "G42"} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: no panic", name)
				}
			}()
			registerGoldenDriver(id, noop)
		}()
	}
}

// TestGoldenSummaryRefusesACanary is the no-secrets guarantee: a summary that carries the value of
// any credential-shaped variable is not written, and a clean one is — without the canary in it.
func TestGoldenSummaryRefusesACanary(t *testing.T) {
	const canary = "golden-canary-7f3c9a1e5b2d4c6f"
	env := []string{"GOLDEN_SECRET=" + canary, "E2E_GIT_TOKEN=ghs_shortlivedvalue", "PATH=/usr/bin:/bin", "SHORT_TOKEN=abc", "HOME=/home/runner"}
	secrets := goldenSecretValues(env)
	if len(secrets) != 2 {
		t.Fatalf("secret values = %d, want the two credential-shaped ones of 8+ characters", len(secrets))
	}
	dir := t.TempDir()
	leaky := goldenSummary{Schema: goldenSummarySchema, Steps: []goldenStepResult{{ID: "G8", Verdict: goldenFail, Why: "body echoed " + canary}}}
	path := filepath.Join(dir, "leaky.json")
	err := writeGoldenSummary(path, leaky, secrets)
	if err == nil || strings.Contains(err.Error(), canary) {
		t.Fatalf("err = %v — want a refusal that does not repeat the value", err)
	}
	if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
		t.Fatal("a refused summary was written anyway")
	}
	clean := goldenSummary{Schema: goldenSummarySchema, Steps: []goldenStepResult{{ID: "G8", Verdict: goldenPass, Evidence: map[string]string{"secret_sha256": goldenSHA256(canary)}}}}
	path = filepath.Join(dir, "sub", "clean.json")
	if err := writeGoldenSummary(path, clean, secrets); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), canary) || !strings.Contains(string(raw), goldenSHA256(canary)) {
		t.Fatal("the written summary must carry the hash and never the value")
	}
	var back goldenSummary
	if err := json.Unmarshal(raw, &back); err != nil || back.Steps[0].ID != "G8" {
		t.Fatalf("round trip: %v %+v", err, back)
	}
}

// ── the step predicates ──────────────────────────────────────────────────────────────────────────

// goldenWantPass asserts r is a PASS for id.
func goldenWantPass(t *testing.T, r goldenStepResult, id string) {
	t.Helper()
	if r.ID != id || r.Verdict != goldenPass {
		t.Fatalf("%s: want PASS, got %s %q", id, r.Verdict, r.Why)
	}
}

// goldenWantFail asserts r is a FAIL for id whose reason contains want.
func goldenWantFail(t *testing.T, r goldenStepResult, id, want string) {
	t.Helper()
	if r.ID != id || r.Verdict != goldenFail || !strings.Contains(r.Why, want) {
		t.Fatalf("%s: want FAIL containing %q, got %s %q", id, want, r.Verdict, r.Why)
	}
}

func TestJudgeGoldenG1(t *testing.T) {
	goldenWantPass(t, judgeGoldenG1(goldenConnection{Healthy: true, Identity: "ci-1"}), "G1")
	goldenWantFail(t, judgeGoldenG1(goldenConnection{Identity: "ci-1", Reason: "trust expired"}), "G1", "trust expired")
	goldenWantFail(t, judgeGoldenG1(goldenConnection{Healthy: true}), "G1", "no connection")
}

func TestJudgeGoldenG2(t *testing.T) {
	fx, err := loadGoldenFixture(goldenFixtureDir)
	if err != nil {
		t.Fatal(err)
	}
	good := goldenDesignFacts{
		Services:  []goldenServiceFact{{Name: "web", Type: "deployment", Replicas: 2, Port: 8080, ProbePath: "/healthz"}, {Name: "migrate", Type: "job"}, {Name: "heartbeat", Type: "cronjob"}},
		Resources: []string{"postgres", "redis", "bucket", "registry", "dns_zone"},
		Bindings:  [][2]string{{"web", "postgres"}, {"web", "redis"}, {"web", "bucket"}},
		Digest:    "d1",
	}
	goldenWantPass(t, judgeGoldenG2(good, fx.Expected), "G2")
	edited := good
	edited.HandEdits = 1
	goldenWantFail(t, judgeGoldenG2(edited, fx.Expected), "G2", "hand edit")
	noCron := good
	noCron.Services = []goldenServiceFact{good.Services[0], good.Services[1], {Name: "heartbeat", Type: "deployment"}}
	goldenWantFail(t, judgeGoldenG2(noCron, fx.Expected), "G2", "heartbeat is a deployment")
	oneReplica := good
	oneReplica.Services = []goldenServiceFact{{Name: "web", Type: "deployment", Replicas: 1, Port: 80, ProbePath: "/"}, good.Services[1], good.Services[2]}
	r := judgeGoldenG2(oneReplica, fx.Expected)
	goldenWantFail(t, r, "G2", "1 replicas")
	for _, w := range []string{"listens on 80", `probes "/"`} {
		if !strings.Contains(r.Why, w) {
			t.Errorf("G2 reason %q lacks %q", r.Why, w)
		}
	}
	noBucket := good
	noBucket.Resources = good.Resources[:2]
	noBucket.Bindings = good.Bindings[:2]
	r = judgeGoldenG2(noBucket, fx.Expected)
	goldenWantFail(t, r, "G2", "resource bucket is missing")
	if !strings.Contains(r.Why, "binding web → bucket is missing") {
		t.Errorf("G2 reason %q lacks the binding", r.Why)
	}
	noMigrate := good
	noMigrate.Services = good.Services[:1]
	goldenWantFail(t, judgeGoldenG2(noMigrate, fx.Expected), "G2", "service migrate is missing")
}

// goldenEUR returns a pointer to v.
func goldenEUR(v float64) *float64 { return &v }

func TestJudgeGoldenG3(t *testing.T) {
	good := goldenPriceObservation{
		PlanBillable:        []string{"aws_eks_cluster.main", "aws_rds_cluster.primary", "aws_route53_zone.main"},
		Lines:               []goldenPriceLine{{Resource: "aws_eks_cluster.main", MonthlyEUR: goldenEUR(67)}, {Resource: "aws_rds_cluster.primary", MonthlyEUR: goldenEUR(40)}, {Resource: "aws_route53_zone.main", NotPricedWhy: "billed per query"}},
		EstimateMonthlyEUR:  107,
		NoAccountMonthlyEUR: goldenEUR(110),
	}
	goldenWantPass(t, judgeGoldenG3(good), "G3")

	unexplained := good
	unexplained.Lines = []goldenPriceLine{good.Lines[0], good.Lines[1], {Resource: "aws_route53_zone.main"}}
	goldenWantFail(t, judgeGoldenG3(unexplained), "G3", "not priced and does not say why")

	unlined := good
	unlined.Lines = good.Lines[:2]
	goldenWantFail(t, judgeGoldenG3(unlined), "G3", "has no line")

	phantom := good
	phantom.Lines = append(append([]goldenPriceLine{}, good.Lines...), goldenPriceLine{Resource: "aws_nat_gateway.extra", MonthlyEUR: goldenEUR(30)})
	goldenWantFail(t, judgeGoldenG3(phantom), "G3", "the plan does not build it")

	drift := good
	drift.NoAccountMonthlyEUR = goldenEUR(140)
	goldenWantFail(t, judgeGoldenG3(drift), "G3", "from the estimate")

	noCompare := good
	noCompare.NoAccountMonthlyEUR = nil
	goldenWantFail(t, judgeGoldenG3(noCompare), "G3", "gave this cloud no price")

	zero := good
	zero.EstimateMonthlyEUR = 0
	goldenWantFail(t, judgeGoldenG3(zero), "G3", "not a positive amount")

	silent := good
	silent.NoAccountNotEstimated = []string{"  "}
	goldenWantFail(t, judgeGoldenG3(silent), "G3", "does not name")

	empty := good
	empty.PlanBillable, empty.Lines = nil, nil
	goldenWantFail(t, judgeGoldenG3(empty), "G3", "no billable resource")
}

func TestJudgeGoldenG4(t *testing.T) {
	good := goldenApprovalObservation{PlanDigest: "p1", ApprovedDigest: "p1", ChangedDigest: "p2", ChangedRefused: true, ApprovalConsumed: true}
	goldenWantPass(t, judgeGoldenG4(good), "G4")
	other := good
	other.ApprovedDigest = "p0"
	goldenWantFail(t, judgeGoldenG4(other), "G4", "does not name the plan's digest")
	rode := good
	rode.ChangedRefused = false
	goldenWantFail(t, judgeGoldenG4(rode), "G4", "applied under the old approval")
	untested := good
	untested.ChangedDigest = "p1"
	goldenWantFail(t, judgeGoldenG4(untested), "G4", "no changed plan")
	replay := good
	replay.ApprovalConsumed = false
	goldenWantFail(t, judgeGoldenG4(replay), "G4", "single-use")
}

func TestJudgeGoldenG5(t *testing.T) {
	goldenWantPass(t, judgeGoldenG5(goldenApplyObservation{Converged: true, DesignDigest: "d", AppliedDesignDigest: "d"}), "G5")
	goldenWantFail(t, judgeGoldenG5(goldenApplyObservation{Converged: true, DesignDigest: "d", AppliedDesignDigest: "e"}), "G5", "not the scanned one")
	goldenWantFail(t, judgeGoldenG5(goldenApplyObservation{DesignDigest: "d", AppliedDesignDigest: "d", Reason: "quota"}), "G5", "quota")
}

func TestJudgeGoldenG6(t *testing.T) {
	img := "123.dkr.ecr.eu-central-1.amazonaws.com/golden/web@sha256:" + strings.Repeat("a", 64)
	good := goldenImageObservation{Image: img, RegistryHost: "123.dkr.ecr.eu-central-1.amazonaws.com", PodImages: []string{img, img}}
	goldenWantPass(t, judgeGoldenG6(good), "G6")
	tag := good
	tag.Image = "123.dkr.ecr.eu-central-1.amazonaws.com/golden/web:latest"
	goldenWantFail(t, judgeGoldenG6(tag), "G6", "not pinned by digest")
	elsewhere := good
	elsewhere.RegistryHost = "ghcr.io"
	goldenWantFail(t, judgeGoldenG6(elsewhere), "G6", "not the project registry")
	noPods := good
	noPods.PodImages = nil
	goldenWantFail(t, judgeGoldenG6(noPods), "G6", "no pod")
	stale := good
	stale.PodImages = []string{img, "123.dkr.ecr.eu-central-1.amazonaws.com/golden/web@sha256:" + strings.Repeat("b", 64)}
	goldenWantFail(t, judgeGoldenG6(stale), "G6", "not the built digest")
}

func TestJudgeGoldenG7(t *testing.T) {
	svcs := []string{"web", "migrate", "heartbeat"}
	good := []goldenApp{{"golden-web", "web", "Healthy", "Synced"}, {"golden-migrate", "migrate", "Healthy", "Synced"}, {"golden-heartbeat", "heartbeat", "Healthy", "Synced"}}
	goldenWantPass(t, judgeGoldenG7(good, svcs), "G7")
	goldenWantFail(t, judgeGoldenG7(good[:2], svcs), "G7", "heartbeat has no Application")
	goldenWantFail(t, judgeGoldenG7(append(good, goldenApp{"apps", "web", "Healthy", "Synced"}), svcs), "G7", "2 Applications")
	sick := append([]goldenApp{}, good...)
	sick[0].Health = "Degraded"
	goldenWantFail(t, judgeGoldenG7(sick, svcs), "G7", "Degraded/Synced")
}

// goldenBody renders a health body the way app/web.py does.
func goldenBody(t *testing.T, mutate func(map[string]any)) []byte {
	t.Helper()
	sha := goldenSHA256("s3cr3t-value")
	b := map[string]any{
		"ok": true, "service": "web", "commit": "c0ffee", "heartbeats": 3, "migrated": true, "secret_sha256": sha,
		"checks": map[string]any{"postgres": map[string]any{"ok": true}, "redis": map[string]any{"ok": true}, "bucket": map[string]any{"ok": true}},
	}
	if mutate != nil {
		mutate(b)
	}
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestJudgeGoldenG8(t *testing.T) {
	sha := goldenSHA256("s3cr3t-value")
	ok := goldenProbe{URL: "https://web.golden.example/healthz?deep=1", StatusCode: 200, CertChainValid: true, Body: goldenBody(t, nil)}
	goldenWantPass(t, judgeGoldenG8(ok, "c0ffee", sha), "G8")
	goldenWantPass(t, judgeGoldenG8(ok, "", ""), "G8")

	plain := ok
	plain.URL = "http://web.golden.example/healthz?deep=1"
	goldenWantFail(t, judgeGoldenG8(plain, "", ""), "G8", "HTTPS")
	badChain := ok
	badChain.CertChainValid = false
	goldenWantFail(t, judgeGoldenG8(badChain, "", ""), "G8", "chain")
	down := ok
	down.StatusCode = 503
	goldenWantFail(t, judgeGoldenG8(down, "", ""), "G8", "answered 503")
	notJSON := ok
	notJSON.Body = []byte("OK")
	goldenWantFail(t, judgeGoldenG8(notJSON, "", ""), "G8", "not the golden app's")
	redisDown := ok
	redisDown.Body = goldenBody(t, func(b map[string]any) {
		b["ok"] = false
		b["checks"].(map[string]any)["redis"] = map[string]any{"ok": false, "error": "ConnectionError"}
	})
	r := judgeGoldenG8(redisDown, "", "")
	goldenWantFail(t, r, "G8", "redis is not OK")
	if !strings.Contains(r.Why, "ok=false") {
		t.Errorf("G8 reason %q lacks ok=false", r.Why)
	}
	noBucket := ok
	noBucket.Body = goldenBody(t, func(b map[string]any) { delete(b["checks"].(map[string]any), "bucket") })
	goldenWantFail(t, judgeGoldenG8(noBucket, "", ""), "G8", "bucket is not OK")
	goldenWantFail(t, judgeGoldenG8(ok, "deadbeef", ""), "G8", "want deadbeef")
	goldenWantFail(t, judgeGoldenG8(ok, "", goldenSHA256("other")), "G8", "hash does not match")
}

func TestJudgeGoldenG5a(t *testing.T) {
	good := goldenStatusRead{Calls: 1, Health: "healthy", URL: "https://web.golden.example", NameServers: []string{"ns1.example", "ns2.example"}, ObservedAt: "2027-01-01T00:00:00Z"}
	goldenWantPass(t, judgeGoldenG5a(good, "https://web.golden.example"), "G5a")
	two := good
	two.Calls = 2
	goldenWantFail(t, judgeGoldenG5a(two, ""), "G5a", "2 calls")
	bare := good
	bare.ObservedAt = ""
	goldenWantFail(t, judgeGoldenG5a(bare, ""), "G5a", "observed_at")
	noNS := good
	noNS.NameServers = nil
	goldenWantFail(t, judgeGoldenG5a(noNS, ""), "G5a", "name servers")
	goldenWantFail(t, judgeGoldenG5a(good, "https://other.example"), "G5a", "url")
	noHealth := good
	noHealth.Health = ""
	goldenWantFail(t, judgeGoldenG5a(noHealth, ""), "G5a", "no health")
}

func TestJudgeGoldenG9(t *testing.T) {
	goldenWantPass(t, judgeGoldenG9(true, 2), "G9")
	goldenWantFail(t, judgeGoldenG9(false, 5), "G9", "migrate did not complete")
	goldenWantFail(t, judgeGoldenG9(true, 1), "G9", "1 row")
}

func TestJudgeGoldenG10(t *testing.T) {
	good := goldenShipObservation{PushedCommit: "b", PushedTitle: "feat: B", PushedAuthor: "golden-bot", ServedCommit: "b", DeployCommit: "b", DeployTitle: "feat: B", DeployAuthor: "golden-bot"}
	goldenWantPass(t, judgeGoldenG10(good), "G10")
	helped := good
	helped.OtherActions = 1
	goldenWantFail(t, judgeGoldenG10(helped), "G10", "besides the push")
	stale := good
	stale.ServedCommit = "a"
	goldenWantFail(t, judgeGoldenG10(stale), "G10", "serving a")
	anon := good
	anon.DeployAuthor = ""
	goldenWantFail(t, judgeGoldenG10(anon), "G10", "deploy get")
}

// TestGoldenEnabled reads the switch the way every other scenario does.
func TestGoldenEnabled(t *testing.T) {
	t.Setenv(envGolden, "1")
	if !goldenEnabled() {
		t.Fatal("ALETHIA_E2E_GOLDEN=1 must enable the golden run")
	}
	t.Setenv(envGolden, "0")
	if goldenEnabled() {
		t.Fatal("ALETHIA_E2E_GOLDEN=0 must not enable the golden run")
	}
}

// TestLoadGoldenFixtureFailsClosed: a fixture directory without its files is an error, not an
// empty expectation that every design would satisfy.
func TestLoadGoldenFixtureFailsClosed(t *testing.T) {
	dir := t.TempDir()
	if _, err := loadGoldenFixture(dir); err == nil {
		t.Fatal("no FIXTURE_VERSION: accepted")
	}
	if err := os.WriteFile(filepath.Join(dir, "FIXTURE_VERSION"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadGoldenFixture(dir); err == nil {
		t.Fatal("no expected-design.json: accepted")
	}
	if err := os.WriteFile(filepath.Join(dir, "expected-design.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadGoldenFixture(dir); err == nil {
		t.Fatal("broken expected-design.json: accepted")
	}
}

// TestGoldenSummaryPath: the explicit knob wins, then the workflow's $RUNNER_TEMP default (the path
// the fold step reads), and with neither the summary is not written at all.
func TestGoldenSummaryPath(t *testing.T) {
	t.Setenv(envGoldenSummary, "")
	t.Setenv("RUNNER_TEMP", "")
	if got := goldenSummaryPath(); got != "" {
		t.Fatalf("no knob and no RUNNER_TEMP: got %q, want empty", got)
	}
	t.Setenv("RUNNER_TEMP", "/runner/tmp")
	if got := goldenSummaryPath(); got != "/runner/tmp/golden-summary.json" {
		t.Fatalf("RUNNER_TEMP default: got %q", got)
	}
	t.Setenv(envGoldenSummary, "/x/../y/s.json")
	if got := goldenSummaryPath(); got != "/y/s.json" {
		t.Fatalf("explicit knob: got %q, want the cleaned path", got)
	}
}
