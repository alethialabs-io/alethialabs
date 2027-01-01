// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The GOLDEN run (R-GOLDEN, #10729) — the PURE half. Deliberately UNTAGGED, like t2_templates.go,
// so every decision below is unit-tested without a cluster, a cloud or a build tag.
//
// # What it proves
//
// One small real app — the golden app, test/e2e/fixtures/golden-app — taken from a repository to a
// running, reachable service THROUGH THE PRODUCT, on one cloud, with every step recorded as evidence
// the programme roll-up reads (B10). The steps run in the order of goldenSteps:
//
//	G1   connect the cloud account (the pre-seeded e2e identity)       connection healthy
//	G2   create the project by scanning the golden app's repository     the design holds web, migrate,
//	                                                                    heartbeat, Postgres, Redis, the
//	                                                                    bucket, the registry, the DNS zone
//	                                                                    and the three bindings, unedited
//	G3   read the estimate and the plan price                           every billable resource in the
//	                                                                    plan is a priced line or a line
//	                                                                    that says why it is not priced;
//	                                                                    nothing is priced the plan does
//	                                                                    not build; the no-account price
//	                                                                    agrees with the estimate
//	G4   plan, then approve                                             the approval is bound to the plan
//	                                                                    digest; a changed plan voids it
//	G5   apply                                                          infrastructure converges
//	G6   image build                                                    a digest in this cloud's project
//	                                                                    registry, and the pods run it
//	G7   delivery                                                       one Argo CD Application per
//	                                                                    service, all Healthy and Synced
//	G8   reach the app                                                  https://web.<domain>/healthz?deep=1
//	                                                                    answers 200 over a valid chain and
//	                                                                    the body says Postgres, Redis and
//	                                                                    the bucket are OK at the commit,
//	                                                                    and no other identity in the
//	                                                                    project can read the bucket
//	G5a  one call answers "is it up, and where"                         health, URL and name servers in
//	                                                                    ONE read (GP-D1-10/-11)
//	G9   job and cron job                                               migrate completed; heartbeat ran
//	                                                                    at least twice (rows counted)
//	G10  ship: push commit B to the tracked branch                      with no other action B is built
//	                                                                    and served, and `deploy get` shows
//	                                                                    B with its title and author
//
// G5a runs after G8 although it is numbered after G5: the name servers exist after G5, but the
// health and the URL of `web` exist only once G8 serves it, and the step asserts all three in one
// call. G11–G17, G10b and G-HA are the day-2 legs (#10731); they add steps to this catalogue.
//
// # A missing step is a FAIL, never a skip
//
// Every step resolves to exactly one of PASS, FAIL or NOT_PROVABLE. NOT_PROVABLE means the product
// half the step drives has not merged yet, and it names the issue that delivers it. It is NOT a
// pass: the summary's verdict is PASS only when every required step passed, the integrity check
// (demos/proofs/check-proof-integrity.sh) refuses a `golden` bundle with any step missing or not
// passed, and the roll-up credits B10 only from a bundle that check accepts.
//
// # No spend while a step cannot be proven
//
// A step is provable once a DRIVER is registered for it (registerGoldenDriver) — the code that
// performs the step through the product and returns its observation's verdict. The workflow runs
// goldenPreflight in its resolve job, BEFORE any cloud is touched; while any required step has no
// driver the preflight writes a summary naming each blocker and the run stops there, at no cost.
// A lane that delivers a step's back end registers its driver in its own golden_<step>.go file.
//
// # No secrets in the evidence
//
// The summary carries verdicts, reasons, digests, counts, hostnames and the SHA-256 of the app's
// secret variable — never a credential. writeGoldenSummary refuses to write a summary that contains
// the value of any credential-shaped variable in the environment (TestGoldenSummaryRefusesACanary),
// and the workflow passes the file through the bundle scrub and its grep-clean tripwire as well.
package e2e

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	// envGolden is the dimension's switch. Set ONLY by scripts/e2e/resolve-dimension.sh's `golden`
	// fidelity, never by a repo variable.
	envGolden = "ALETHIA_E2E_GOLDEN"
	// envGoldenSummary is where the summary is written. The workflow folds it into the run's proof
	// bundle as golden-summary.json, after the scrub.
	envGoldenSummary = "ALETHIA_E2E_GOLDEN_SUMMARY"
	// envGoldenProvider names the cloud the run is for. The workflow passes the dispatched provider.
	envGoldenProvider = "ALETHIA_E2E_GOLDEN_PROVIDER"

	// goldenSummarySchema versions the summary. check-proof-integrity.sh refuses any other.
	goldenSummarySchema = "alethia.golden-summary/v1"
	// goldenFixtureDir is the golden app, relative to test/e2e.
	goldenFixtureDir = "fixtures/golden-app"
	// goldenComingProvider is shown "coming": it is refused before any spend until its golden run
	// can pass (the beta clouds are AWS, Azure and Hetzner).
	goldenComingProvider = "gcp"

	// goldenPriceBandPct is how far the no-account list price may sit from the estimate after
	// connecting, as a percentage of the estimate. The same judgement band the soak uses for the bill
	// against the estimate: a price that moves more than this between "before an account" and "after"
	// is two answers to one question.
	goldenPriceBandPct = 15.0
	// goldenHeartbeatMin is how many heartbeat rows G9 needs: "ran at least twice".
	goldenHeartbeatMin = 2
)

// goldenProviders are the clouds the golden dimension runs on. TestGoldenProvidersMatchTheResolver
// holds it to dimension_providers() in scripts/e2e/resolve-dimension.sh.
var goldenProviders = []string{"aws", "azure", "hetzner"}

// goldenVerdict is one step's result.
type goldenVerdict string

const (
	goldenPass        goldenVerdict = "PASS"
	goldenFail        goldenVerdict = "FAIL"
	goldenNotProvable goldenVerdict = "NOT_PROVABLE"
)

// goldenBlocker names the open issue that delivers what a step needs.
type goldenBlocker struct {
	Issue int    `json:"issue"`
	What  string `json:"what"`
}

// goldenStep is one step of the golden run: what it does, what it asserts, and — until a driver is
// registered — what blocks it.
type goldenStep struct {
	ID       string
	Does     string
	Asserts  string
	Blockers []goldenBlocker
}

// goldenSteps is the required catalogue, IN RUN ORDER. check-proof-integrity.sh's
// GOLDEN_REQUIRED_STEPS is the same list (TestGoldenStepsMatchTheIntegrityCheck).
var goldenSteps = []goldenStep{
	{ID: "G1", Does: "connect the cloud account (the pre-seeded e2e identity)", Asserts: "the connection is healthy",
		Blockers: []goldenBlocker{{10687, "the golden run starts from the scanned design; the T2 spine that connects the identity is wired to it once the design exists (RUN-SCAN)"}}},
	{ID: "G2", Does: "create the project by scanning the golden app repository", Asserts: "the design holds web, migrate, heartbeat, Postgres, Redis, the bucket, the registry, the DNS zone and the three bindings, with no hand edit",
		Blockers: []goldenBlocker{{10687, "the golden design from a repo with the bucket binding (RUN-SCAN)"}, {10680, "the service and cluster design fields (C-DESIGN)"}}},
	{ID: "G3", Does: "read the estimate and the plan price", Asserts: "every billable resource in the plan is priced or says why not; nothing priced is unbuilt; the no-account price agrees with the estimate",
		Blockers: []goldenBlocker{{10686, "every billable line priced at the cloud's own rates (RUN-COST)"}}},
	{ID: "G4", Does: "plan, then approve", Asserts: "the approval is bound to the plan digest and a changed plan voids it",
		Blockers: []goldenBlocker{{10687, "the plan is of the scanned golden design, which RUN-SCAN produces"}}},
	{ID: "G5", Does: "apply", Asserts: "the infrastructure of the golden design converges",
		Blockers: []goldenBlocker{{10687, "the apply is of the scanned golden design, which RUN-SCAN produces"}}},
	{ID: "G6", Does: "build the image", Asserts: "a digest exists in this cloud's project registry and the pods run it",
		Blockers: []goldenBlocker{{10682, "images built from the repo into each cloud's registry (RUN-BUILD)"}}},
	{ID: "G7", Does: "deliver", Asserts: "one Argo CD Application per service, all Healthy and Synced",
		Blockers: []goldenBlocker{{10677, "one Argo CD Application per service (RUN-RENDER)"}, {10681, "deployment, job and cron job workloads (RUN-WORKLOADS)"}}},
	{ID: "G8", Does: "reach the app", Asserts: "https://web.<domain>/healthz?deep=1 answers 200 over a valid chain and the body says Postgres, Redis and the bucket are OK; another service and a look-alike ServiceAccount are refused the bucket (golden_bucket_isolation.go); web is the only exposed service, every other Service stays ClusterIP (golden_hostnames.go)",
		Blockers: []goldenBlocker{{10685, "each service on its own HTTPS hostname (RUN-HOST)"}, {10683, "the service reaches Postgres, Redis and the bucket (RUN-BIND)"}, {10684, "secret environment variables through the cloud's store (RUN-SECRETS)"}}},
	{ID: "G5a", Does: "ask one call whether it is up, and where", Asserts: "health, URL and name servers in one read",
		Blockers: []goldenBlocker{{10674, "deployment status and the environment outputs allowlist in one call (AGT-STATUS)"}}},
	{ID: "G9", Does: "run the job and the cron job", Asserts: "migrate completed; heartbeat ran at least twice",
		Blockers: []goldenBlocker{{10681, "job and cron job workloads (RUN-WORKLOADS)"}}},
	{ID: "G10", Does: "ship: push commit B to the tracked branch", Asserts: "with no other action B is built and served, and deploy get shows B with its commit title and author",
		Blockers: []goldenBlocker{{10678, "build on push and commit the new digest (SHIP-PUSH)"}, {10676, "the release rule the push is shipped under (SHIP-RULE)"}, {10705, "deploy get (DEPLOY-PARITY)"}}},
}

// goldenStepIDs returns the catalogue's ids in run order.
func goldenStepIDs() []string {
	ids := make([]string, 0, len(goldenSteps))
	for _, s := range goldenSteps {
		ids = append(ids, s.ID)
	}
	return ids
}

// goldenEnabled reports whether this run is the golden dimension.
func goldenEnabled() bool { return t2Truthy(os.Getenv(envGolden)) }

// ── drivers ──────────────────────────────────────────────────────────────────────────────────────

// goldenRun is what a driver works with: the cloud, the fixture, and what earlier steps observed
// (G4 needs G2's design digest, G10 needs G8's commit). Spine handles — the kubeconfig, the console
// session — are added by the T2 call site that runs the drivers.
type goldenRun struct {
	Provider string
	BuildSHA string
	Fixture  goldenFixture
	// Facts carries values one step hands to a later one, keyed "<step>.<name>". Never a secret.
	Facts map[string]string
}

// goldenDriver performs one step through the product and returns its verdict.
type goldenDriver func(ctx context.Context, run *goldenRun) goldenStepResult

// goldenDrivers is the registry. Empty on this commit: every required step's product half is
// still open, so the preflight refuses before any spend. A lane registers its step's driver from
// an init() in its own golden_<step>.go file.
var goldenDrivers = map[string]goldenDriver{}

// registerGoldenDriver registers the driver for one catalogue step. It panics on an unknown step or
// a second registration, so a typo fails every test run rather than one real run.
func registerGoldenDriver(id string, d goldenDriver) {
	if goldenStepByID(id) == nil {
		panic(fmt.Sprintf("registerGoldenDriver: %q is not a golden step (want one of %v)", id, goldenStepIDs()))
	}
	if _, dup := goldenDrivers[id]; dup {
		panic(fmt.Sprintf("registerGoldenDriver: %q registered twice", id))
	}
	goldenDrivers[id] = d
}

// goldenStepByID returns the catalogue step, or nil.
func goldenStepByID(id string) *goldenStep {
	for i := range goldenSteps {
		if goldenSteps[i].ID == id {
			return &goldenSteps[i]
		}
	}
	return nil
}

// ── results and the summary ──────────────────────────────────────────────────────────────────────

// goldenStepResult is one step's line in the summary.
type goldenStepResult struct {
	ID       string          `json:"id"`
	Verdict  goldenVerdict   `json:"verdict"`
	Why      string          `json:"why"`
	Blockers []goldenBlocker `json:"blockers,omitempty"`
	// Evidence holds the step's non-secret observations: digests, hostnames, counts, commits.
	Evidence map[string]string `json:"evidence,omitempty"`
}

// goldenSummary is golden-summary.json.
type goldenSummary struct {
	Schema         string             `json:"schema"`
	Provider       string             `json:"provider"`
	BuildSHA       string             `json:"build_sha"`
	FixtureVersion string             `json:"fixture_version"`
	Phase          string             `json:"phase"` // "preflight" (nothing bought) or "run"
	Verdict        goldenVerdict      `json:"verdict"`
	Why            string             `json:"why"`
	Steps          []goldenStepResult `json:"steps"`
	WrittenAt      string             `json:"written_at"`
}

// goldenSummarize folds step results into the summary, in catalogue order. A catalogue step with no
// result is recorded FAIL ("missing"), never dropped; a result for an unknown step is refused.
func goldenSummarize(provider, buildSHA, fixtureVersion, phase string, results []goldenStepResult, now time.Time) (goldenSummary, error) {
	byID := map[string]goldenStepResult{}
	for _, r := range results {
		if goldenStepByID(r.ID) == nil && !goldenExtraStep(r.ID) {
			return goldenSummary{}, fmt.Errorf("golden: a result for %q, which is not a golden step", r.ID)
		}
		if _, dup := byID[r.ID]; dup {
			return goldenSummary{}, fmt.Errorf("golden: two results for step %s", r.ID)
		}
		byID[r.ID] = r
	}
	s := goldenSummary{Schema: goldenSummarySchema, Provider: provider, BuildSHA: buildSHA, FixtureVersion: fixtureVersion, Phase: phase, WrittenAt: now.UTC().Format(time.RFC3339)}
	var notPassed []string
	for _, step := range goldenSteps {
		r, ok := byID[step.ID]
		if !ok {
			r = goldenStepResult{ID: step.ID, Verdict: goldenFail, Why: "missing: the step left no result, and a missing step is a fail"}
		}
		if r.Verdict != goldenPass && r.Verdict != goldenFail && r.Verdict != goldenNotProvable {
			return goldenSummary{}, fmt.Errorf("golden: step %s has verdict %q", r.ID, r.Verdict)
		}
		if r.Verdict != goldenPass {
			notPassed = append(notPassed, fmt.Sprintf("%s %s", r.ID, r.Verdict))
		}
		s.Steps = append(s.Steps, r)
		delete(byID, step.ID)
	}
	// Extra steps (G-HA, the day-2 legs before they join the catalogue) are kept, after the required
	// ones, so B18 can read G-HA; they do not decide the verdict.
	extra := make([]string, 0, len(byID))
	for id := range byID {
		extra = append(extra, id)
	}
	sort.Strings(extra)
	for _, id := range extra {
		s.Steps = append(s.Steps, byID[id])
	}
	if len(notPassed) == 0 {
		s.Verdict, s.Why = goldenPass, fmt.Sprintf("all %d required steps passed", len(goldenSteps))
	} else {
		s.Verdict, s.Why = goldenFail, fmt.Sprintf("%d of %d required steps did not pass: %s", len(notPassed), len(goldenSteps), strings.Join(notPassed, ", "))
	}
	return s, nil
}

// goldenExtraStep reports whether id is a step this run may record beyond the required catalogue:
// G-HA (Hetzner's control-plane loss, read by B18) and the day-2 legs G10b, G11–G17.
func goldenExtraStep(id string) bool {
	return id == "G-HA" || id == "G10b" || goldenDay2StepRE.MatchString(id)
}

// goldenDay2StepRE matches the day-2 step ids G11–G17.
var goldenDay2StepRE = regexp.MustCompile(`^G1[1-7]$`)

// goldenSecretEnvRE matches the names of environment variables whose values are credentials.
var goldenSecretEnvRE = regexp.MustCompile(`(?i)(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY|CLIENT_KEY|CREDENTIAL|_KEY$)`)

// goldenSecretValues returns the values of every credential-shaped variable in env that is long
// enough to match meaningfully (8+ characters). Never printed; only matched.
func goldenSecretValues(env []string) []string {
	var out []string
	for _, kv := range env {
		name, value, ok := strings.Cut(kv, "=")
		if !ok || len(value) < 8 || !goldenSecretEnvRE.MatchString(name) {
			continue
		}
		out = append(out, value)
	}
	return out
}

// writeGoldenSummary writes the summary as JSON, REFUSING when any credential value from secrets
// appears in it. The refusal names the count, never the value.
func writeGoldenSummary(path string, s goldenSummary, secrets []string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return fmt.Errorf("golden: encode summary: %w", err)
	}
	leaked := 0
	for _, v := range secrets {
		if v != "" && strings.Contains(string(data), v) {
			leaked++
		}
	}
	if leaked > 0 {
		return fmt.Errorf("golden: refusing to write the summary: it contains the value of %d credential variable(s) from the environment", leaked)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("golden: summary directory: %w", err)
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

// ── the preflight: no spend while a step cannot be proven ────────────────────────────────────────

// errGoldenNotProvable is returned by the preflight when a required step has no driver.
var errGoldenNotProvable = errors.New("golden: a required step is not yet provable")

// goldenPreflight decides, before anything is built or bought, whether this run can prove every
// required step on provider. It returns the summary to record either way. An unknown provider and
// the "coming" provider are refused outright.
func goldenPreflight(provider, buildSHA, fixtureVersion string, drivers map[string]goldenDriver, now time.Time) (goldenSummary, error) {
	if provider == goldenComingProvider {
		return goldenSummary{}, fmt.Errorf("golden: %s is shown as coming, not a beta cloud — its golden run is refused before any spend (beta clouds: %s)", provider, strings.Join(goldenProviders, ", "))
	}
	if !goldenProviderAllowed(provider) {
		return goldenSummary{}, fmt.Errorf("golden: provider %q is not one the golden dimension runs on (%s)", provider, strings.Join(goldenProviders, ", "))
	}
	results := make([]goldenStepResult, 0, len(goldenSteps))
	blocked := false
	for _, step := range goldenSteps {
		if _, ok := drivers[step.ID]; ok {
			results = append(results, goldenStepResult{ID: step.ID, Verdict: goldenFail, Why: "provable: a driver is registered; not run in the preflight"})
			continue
		}
		blocked = true
		results = append(results, goldenStepResult{ID: step.ID, Verdict: goldenNotProvable, Why: "not yet provable: " + goldenBlockerText(step.Blockers), Blockers: step.Blockers})
	}
	s, err := goldenSummarize(provider, buildSHA, fixtureVersion, "preflight", results, now)
	if err != nil {
		return goldenSummary{}, err
	}
	if blocked {
		s.Why = "refused before any spend: " + s.Why
		return s, errGoldenNotProvable
	}
	s.Why = "every required step has a driver; the run may spend"
	return s, nil
}

// goldenBlockerText renders blockers as "#n (what); #m (what)".
func goldenBlockerText(bs []goldenBlocker) string {
	parts := make([]string, 0, len(bs))
	for _, b := range bs {
		parts = append(parts, fmt.Sprintf("#%d (%s)", b.Issue, b.What))
	}
	return strings.Join(parts, "; ")
}

// goldenSummaryPath is where the summary is written: ALETHIA_E2E_GOLDEN_SUMMARY, else
// $RUNNER_TEMP/golden-summary.json — the path the workflow's fold step reads — else "" (not written).
func goldenSummaryPath() string {
	if p := os.Getenv(envGoldenSummary); p != "" {
		return filepath.Clean(p)
	}
	if tmp := os.Getenv("RUNNER_TEMP"); tmp != "" {
		return filepath.Join(tmp, "golden-summary.json")
	}
	return ""
}

// goldenProviderAllowed reports whether p is a golden cloud.
func goldenProviderAllowed(p string) bool {
	for _, g := range goldenProviders {
		if g == p {
			return true
		}
	}
	return false
}

// runGoldenSteps runs every registered driver in catalogue order. A step after a failed or
// unprovable one is recorded FAIL "not reached", so the summary still lists every step.
func runGoldenSteps(ctx context.Context, run *goldenRun, drivers map[string]goldenDriver) []goldenStepResult {
	var out []goldenStepResult
	stopped := ""
	for _, step := range goldenSteps {
		if stopped != "" {
			out = append(out, goldenStepResult{ID: step.ID, Verdict: goldenFail, Why: "not reached: " + stopped + " did not pass"})
			continue
		}
		d, ok := drivers[step.ID]
		if !ok {
			out = append(out, goldenStepResult{ID: step.ID, Verdict: goldenNotProvable, Why: "not yet provable: " + goldenBlockerText(step.Blockers), Blockers: step.Blockers})
			stopped = step.ID
			continue
		}
		r := d(ctx, run)
		r.ID = step.ID
		out = append(out, r)
		if r.Verdict != goldenPass {
			stopped = step.ID
		}
	}
	return out
}

// ── the fixture ──────────────────────────────────────────────────────────────────────────────────

// goldenFixture is the golden app as the run sees it.
type goldenFixture struct {
	Version  string
	Expected goldenExpectedDesign
}

// goldenExpectedDesign is fixtures/golden-app/expected-design.json: what G2 requires.
type goldenExpectedDesign struct {
	Services []struct {
		Name      string `json:"name"`
		Type      string `json:"type"`
		Replicas  int    `json:"replicas,omitempty"`
		Port      int    `json:"port,omitempty"`
		ProbePath string `json:"probe_path,omitempty"`
	} `json:"services"`
	Resources []string `json:"resources"`
	Bindings  []struct {
		Service string `json:"service"`
		Target  string `json:"target"`
	} `json:"bindings"`
	Hostname struct {
		Service string `json:"service"`
		Label   string `json:"label"`
		TLS     bool   `json:"tls"`
	} `json:"hostname"`
	// SecretEnv are the secret variables the run sets after the scan (golden_secret_env.go); G2 does
	// not read them.
	SecretEnv []goldenSecretEnvWant `json:"secret_env"`
}

// loadGoldenFixture reads the fixture's version and expected design from dir.
func loadGoldenFixture(dir string) (goldenFixture, error) {
	v, err := os.ReadFile(filepath.Join(dir, "FIXTURE_VERSION"))
	if err != nil {
		return goldenFixture{}, fmt.Errorf("golden: fixture version: %w", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "expected-design.json"))
	if err != nil {
		return goldenFixture{}, fmt.Errorf("golden: expected design: %w", err)
	}
	var exp goldenExpectedDesign
	if err := json.Unmarshal(raw, &exp); err != nil {
		return goldenFixture{}, fmt.Errorf("golden: expected design is not JSON: %w", err)
	}
	return goldenFixture{Version: strings.TrimSpace(string(v)), Expected: exp}, nil
}

// ── the step predicates. Pure: a driver gathers the observation, the predicate judges it. ────────

// goldenJudge builds one result.
func goldenJudge(id string, ok bool, why string, evidence map[string]string) goldenStepResult {
	v := goldenFail
	if ok {
		v = goldenPass
	}
	return goldenStepResult{ID: id, Verdict: v, Why: why, Evidence: evidence}
}

// goldenConnection is G1's observation.
type goldenConnection struct {
	Healthy  bool
	Identity string // the connection's id, never a credential
	Reason   string
}

// judgeGoldenG1 passes when the connection reads healthy.
func judgeGoldenG1(c goldenConnection) goldenStepResult {
	if c.Identity == "" {
		return goldenJudge("G1", false, "no connection was observed", nil)
	}
	if !c.Healthy {
		return goldenJudge("G1", false, "the connection is not healthy: "+c.Reason, map[string]string{"connection": c.Identity})
	}
	return goldenJudge("G1", true, "the connection is healthy", map[string]string{"connection": c.Identity})
}

// goldenDesignFacts is G2's observation: the scanned design, reduced to the proof's vocabulary.
type goldenDesignFacts struct {
	Services  []goldenServiceFact
	Resources []string // postgres, redis, bucket, registry, dns_zone, …
	Bindings  [][2]string
	HandEdits int // edits to the design between the scan and the plan
	Digest    string
}

// goldenServiceFact is one service of the scanned design.
type goldenServiceFact struct {
	Name, Type string
	Replicas   int
	Port       int
	ProbePath  string
}

// judgeGoldenG2 passes when the scanned design holds everything expected-design.json names, and no
// one edited it.
func judgeGoldenG2(f goldenDesignFacts, want goldenExpectedDesign) goldenStepResult {
	var miss []string
	if f.HandEdits != 0 {
		miss = append(miss, fmt.Sprintf("%d hand edit(s) between the scan and the plan", f.HandEdits))
	}
	for _, w := range want.Services {
		var got *goldenServiceFact
		for i := range f.Services {
			if f.Services[i].Name == w.Name {
				got = &f.Services[i]
			}
		}
		switch {
		case got == nil:
			miss = append(miss, "service "+w.Name+" is missing")
		case got.Type != w.Type:
			miss = append(miss, fmt.Sprintf("service %s is a %s, want %s", w.Name, got.Type, w.Type))
		default:
			if w.Replicas != 0 && got.Replicas != w.Replicas {
				miss = append(miss, fmt.Sprintf("service %s has %d replicas, want %d", w.Name, got.Replicas, w.Replicas))
			}
			if w.Port != 0 && got.Port != w.Port {
				miss = append(miss, fmt.Sprintf("service %s listens on %d, want %d", w.Name, got.Port, w.Port))
			}
			if w.ProbePath != "" && got.ProbePath != w.ProbePath {
				miss = append(miss, fmt.Sprintf("service %s probes %q, want %q", w.Name, got.ProbePath, w.ProbePath))
			}
		}
	}
	have := map[string]bool{}
	for _, r := range f.Resources {
		have[r] = true
	}
	for _, r := range want.Resources {
		if !have[r] {
			miss = append(miss, "resource "+r+" is missing")
		}
	}
	bound := map[[2]string]bool{}
	for _, b := range f.Bindings {
		bound[b] = true
	}
	for _, b := range want.Bindings {
		if !bound[[2]string{b.Service, b.Target}] {
			miss = append(miss, fmt.Sprintf("binding %s → %s is missing", b.Service, b.Target))
		}
	}
	ev := map[string]string{"design_digest": f.Digest}
	if len(miss) > 0 {
		return goldenJudge("G2", false, strings.Join(miss, "; "), ev)
	}
	return goldenJudge("G2", true, fmt.Sprintf("the scanned design holds %d services, %d resources and %d bindings, unedited", len(want.Services), len(want.Resources), len(want.Bindings)), ev)
}

// goldenPriceLine is one line of the estimate.
type goldenPriceLine struct {
	Resource     string   // the plan address it prices
	MonthlyEUR   *float64 // nil when not priced
	NotPricedWhy string
}

// goldenPriceObservation is G3's observation: the plan's billable resources, the estimate's lines
// and total, and the no-account list price for the same design on this cloud (compare_providers).
type goldenPriceObservation struct {
	PlanBillable       []string
	Lines              []goldenPriceLine
	EstimateMonthlyEUR float64
	// NoAccountMonthlyEUR is nil when compare_providers gave this cloud no price.
	NoAccountMonthlyEUR *float64
	// NoAccountNotEstimated are the parts the no-account price says it leaves out.
	NoAccountNotEstimated []string
}

// judgeGoldenG3 passes when every billable resource maps to a priced line or a line saying why it
// is not priced, no line prices a resource the plan does not build, and the no-account price sits
// within goldenPriceBandPct of the estimate. A part the no-account price leaves out must be named
// there, never silently cheaper (GP-PRE-02 "must fail well").
func judgeGoldenG3(p goldenPriceObservation) goldenStepResult {
	var bad []string
	lines := map[string]goldenPriceLine{}
	for _, l := range p.Lines {
		lines[l.Resource] = l
	}
	billable := map[string]bool{}
	for _, r := range p.PlanBillable {
		billable[r] = true
		l, ok := lines[r]
		switch {
		case !ok:
			bad = append(bad, r+" is billable and has no line")
		case l.MonthlyEUR == nil && strings.TrimSpace(l.NotPricedWhy) == "":
			bad = append(bad, r+" is not priced and does not say why")
		}
	}
	for _, l := range p.Lines {
		if !billable[l.Resource] && l.MonthlyEUR != nil {
			bad = append(bad, l.Resource+" is priced but the plan does not build it")
		}
	}
	if len(p.PlanBillable) == 0 {
		bad = append(bad, "the plan lists no billable resource")
	}
	ev := map[string]string{"estimate_monthly_eur": fmt.Sprintf("%.2f", p.EstimateMonthlyEUR)}
	switch {
	case p.NoAccountMonthlyEUR == nil:
		bad = append(bad, "the no-account comparison gave this cloud no price")
	case p.EstimateMonthlyEUR <= 0:
		bad = append(bad, "the estimate is not a positive amount")
	default:
		ev["no_account_monthly_eur"] = fmt.Sprintf("%.2f", *p.NoAccountMonthlyEUR)
		delta := math.Abs(*p.NoAccountMonthlyEUR-p.EstimateMonthlyEUR) / p.EstimateMonthlyEUR * 100
		ev["delta_pct"] = fmt.Sprintf("%.1f", delta)
		if delta > goldenPriceBandPct {
			bad = append(bad, fmt.Sprintf("the no-account price %.2f is %.1f%% from the estimate %.2f (band %.0f%%)", *p.NoAccountMonthlyEUR, delta, p.EstimateMonthlyEUR, goldenPriceBandPct))
		}
		for _, part := range p.NoAccountNotEstimated {
			if strings.TrimSpace(part) == "" {
				bad = append(bad, "the no-account price leaves out a part it does not name")
			}
		}
	}
	if len(bad) > 0 {
		return goldenJudge("G3", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G3", true, fmt.Sprintf("%d billable resources each priced or explained; the no-account price agrees within %.0f%%", len(p.PlanBillable), goldenPriceBandPct), ev)
}

// goldenApprovalObservation is G4's observation.
type goldenApprovalObservation struct {
	PlanDigest       string
	ApprovedDigest   string
	ChangedDigest    string // the digest of a re-plan after a design change
	ChangedRefused   bool   // applying the changed plan under the old approval was refused
	ApprovalConsumed bool   // the approval was single-use: a replay was refused
}

// judgeGoldenG4 passes when the approval names the plan's digest and a changed plan cannot ride it.
func judgeGoldenG4(a goldenApprovalObservation) goldenStepResult {
	var bad []string
	if a.PlanDigest == "" || a.ApprovedDigest != a.PlanDigest {
		bad = append(bad, "the approval does not name the plan's digest")
	}
	if a.ChangedDigest == "" || a.ChangedDigest == a.PlanDigest {
		bad = append(bad, "no changed plan was produced to test the binding")
	} else if !a.ChangedRefused {
		bad = append(bad, "a changed plan was applied under the old approval")
	}
	if !a.ApprovalConsumed {
		bad = append(bad, "the approval was not single-use")
	}
	ev := map[string]string{"plan_digest": a.PlanDigest}
	if len(bad) > 0 {
		return goldenJudge("G4", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G4", true, "the approval is bound to the plan digest, single-use, and a changed plan was refused", ev)
}

// goldenApplyObservation is G5's observation.
type goldenApplyObservation struct {
	Converged           bool
	DesignDigest        string // G2's
	AppliedDesignDigest string
	Reason              string
}

// judgeGoldenG5 passes when the apply converged on the design G2 produced.
func judgeGoldenG5(a goldenApplyObservation) goldenStepResult {
	ev := map[string]string{"design_digest": a.AppliedDesignDigest}
	if a.DesignDigest == "" || a.AppliedDesignDigest != a.DesignDigest {
		return goldenJudge("G5", false, "the applied design is not the scanned one", ev)
	}
	if !a.Converged {
		return goldenJudge("G5", false, "the apply did not converge: "+a.Reason, ev)
	}
	return goldenJudge("G5", true, "the golden design's infrastructure converged", ev)
}

// goldenDigestRE matches an image reference pinned by digest.
var goldenDigestRE = regexp.MustCompile(`^([^/@]+)/[^@]+@sha256:[0-9a-f]{64}$`)

// goldenImageObservation is G6's observation.
type goldenImageObservation struct {
	Image        string   // <registry>/<repo>@sha256:…
	RegistryHost string   // the project registry on this cloud
	PodImages    []string // what the web pods run
}

// judgeGoldenG6 passes when the image is a digest in this cloud's project registry and every web
// pod runs exactly it.
func judgeGoldenG6(o goldenImageObservation) goldenStepResult {
	m := goldenDigestRE.FindStringSubmatch(o.Image)
	ev := map[string]string{"image": o.Image}
	switch {
	case m == nil:
		return goldenJudge("G6", false, "the built image is not pinned by digest", ev)
	case o.RegistryHost == "" || m[1] != o.RegistryHost:
		return goldenJudge("G6", false, fmt.Sprintf("the image is in %s, not the project registry %s", m[1], o.RegistryHost), ev)
	case len(o.PodImages) == 0:
		return goldenJudge("G6", false, "no pod runs the image", ev)
	}
	for _, p := range o.PodImages {
		if p != o.Image {
			return goldenJudge("G6", false, "a pod runs "+p+", not the built digest", ev)
		}
	}
	return goldenJudge("G6", true, fmt.Sprintf("the digest is in the project registry and %d pod(s) run it", len(o.PodImages)), ev)
}

// goldenApp is one Argo CD Application as G7 reads it.
type goldenApp struct {
	Name, Service, Health, Sync string
}

// judgeGoldenG7 passes when each service has exactly one Application and all are Healthy and Synced.
func judgeGoldenG7(apps []goldenApp, services []string) goldenStepResult {
	per := map[string][]goldenApp{}
	for _, a := range apps {
		per[a.Service] = append(per[a.Service], a)
	}
	var bad []string
	for _, s := range services {
		switch got := per[s]; {
		case len(got) == 0:
			bad = append(bad, s+" has no Application")
		case len(got) > 1:
			bad = append(bad, fmt.Sprintf("%s has %d Applications, want one", s, len(got)))
		case got[0].Health != "Healthy" || got[0].Sync != "Synced":
			bad = append(bad, fmt.Sprintf("%s is %s/%s", got[0].Name, got[0].Health, got[0].Sync))
		}
	}
	if len(bad) > 0 {
		return goldenJudge("G7", false, strings.Join(bad, "; "), nil)
	}
	return goldenJudge("G7", true, fmt.Sprintf("one Application per service (%d), all Healthy and Synced", len(services)), nil)
}

// goldenHealthBody is the golden app's /healthz?deep=1 body (fixtures/golden-app/app/web.py).
type goldenHealthBody struct {
	OK      bool   `json:"ok"`
	Service string `json:"service"`
	Commit  string `json:"commit"`
	Checks  map[string]struct {
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	} `json:"checks"`
	Heartbeats   *int    `json:"heartbeats"`
	Migrated     bool    `json:"migrated"`
	SecretSHA256 *string `json:"secret_sha256"`
}

// goldenProbe is G8's observation of https://web.<domain>/healthz?deep=1.
type goldenProbe struct {
	URL            string
	StatusCode     int
	CertChainValid bool
	Body           []byte
}

// judgeGoldenG8 passes when the deep health check answers 200 over a valid chain and the body says
// Postgres, Redis and the bucket are OK at wantCommit. wantSecretSHA, when set, must match the
// body's hash of the app's secret variable (RUN-SECRETS).
func judgeGoldenG8(p goldenProbe, wantCommit, wantSecretSHA string) goldenStepResult {
	ev := map[string]string{"url": p.URL, "status": fmt.Sprint(p.StatusCode)}
	if !strings.HasPrefix(p.URL, "https://") {
		return goldenJudge("G8", false, "the app was not reached over HTTPS", ev)
	}
	if !p.CertChainValid {
		return goldenJudge("G8", false, "the certificate chain is not valid", ev)
	}
	if p.StatusCode != 200 {
		return goldenJudge("G8", false, fmt.Sprintf("the deep health check answered %d", p.StatusCode), ev)
	}
	var b goldenHealthBody
	if err := json.Unmarshal(p.Body, &b); err != nil {
		return goldenJudge("G8", false, "the body is not the golden app's health JSON", ev)
	}
	ev["commit"] = b.Commit
	var bad []string
	for _, store := range []string{"postgres", "redis", "bucket"} {
		c, ok := b.Checks[store]
		if !ok || !c.OK {
			bad = append(bad, store+" is not OK")
		}
	}
	if !b.OK {
		bad = append(bad, "the body says ok=false")
	}
	if wantCommit != "" && b.Commit != wantCommit {
		bad = append(bad, fmt.Sprintf("serving commit %s, want %s", b.Commit, wantCommit))
	}
	if wantSecretSHA != "" && (b.SecretSHA256 == nil || *b.SecretSHA256 != wantSecretSHA) {
		bad = append(bad, "the secret variable's hash does not match")
	}
	if len(bad) > 0 {
		return goldenJudge("G8", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G8", true, "200 over a valid chain; Postgres, Redis and the bucket OK at "+b.Commit, ev)
}

// goldenStatusRead is G5a's observation: what ONE call returned.
type goldenStatusRead struct {
	Calls       int
	Health      string
	URL         string
	NameServers []string
	ObservedAt  string
}

// judgeGoldenG5a passes when one call returned the service's health, its URL and the zone's name
// servers. A stale read must say when it was observed rather than show a bare health.
func judgeGoldenG5a(r goldenStatusRead, wantURL string) goldenStepResult {
	var bad []string
	if r.Calls != 1 {
		bad = append(bad, fmt.Sprintf("took %d calls, want one", r.Calls))
	}
	if r.Health == "" {
		bad = append(bad, "no health")
	}
	if r.ObservedAt == "" {
		bad = append(bad, "the health carries no observed_at")
	}
	if r.URL == "" || (wantURL != "" && r.URL != wantURL) {
		bad = append(bad, fmt.Sprintf("url %q, want %q", r.URL, wantURL))
	}
	if len(r.NameServers) == 0 {
		bad = append(bad, "no name servers")
	}
	ev := map[string]string{"url": r.URL, "health": r.Health, "name_servers": strings.Join(r.NameServers, ",")}
	if len(bad) > 0 {
		return goldenJudge("G5a", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G5a", true, "one call returned health, URL and name servers", ev)
}

// judgeGoldenG9 passes when migrate completed and heartbeat wrote at least goldenHeartbeatMin rows.
func judgeGoldenG9(migrateCompleted bool, heartbeats int) goldenStepResult {
	ev := map[string]string{"heartbeats": fmt.Sprint(heartbeats)}
	if !migrateCompleted {
		return goldenJudge("G9", false, "migrate did not complete", ev)
	}
	if heartbeats < goldenHeartbeatMin {
		return goldenJudge("G9", false, fmt.Sprintf("heartbeat wrote %d row(s), want at least %d", heartbeats, goldenHeartbeatMin), ev)
	}
	return goldenJudge("G9", true, fmt.Sprintf("migrate completed; heartbeat wrote %d rows", heartbeats), ev)
}

// goldenShipObservation is G10's observation.
type goldenShipObservation struct {
	PushedCommit, PushedTitle, PushedAuthor string
	ServedCommit                            string // from /healthz after the push
	DeployCommit, DeployTitle, DeployAuthor string // from `deploy get`
	OtherActions                            int    // anything the run did besides the push
}

// judgeGoldenG10 passes when the pushed commit is served with no other action, and `deploy get`
// names it with its title and author.
func judgeGoldenG10(o goldenShipObservation) goldenStepResult {
	var bad []string
	if o.OtherActions != 0 {
		bad = append(bad, fmt.Sprintf("%d action(s) besides the push", o.OtherActions))
	}
	if o.PushedCommit == "" || o.ServedCommit != o.PushedCommit {
		bad = append(bad, fmt.Sprintf("serving %s, pushed %s", o.ServedCommit, o.PushedCommit))
	}
	if o.DeployCommit != o.PushedCommit || o.DeployTitle != o.PushedTitle || o.DeployAuthor != o.PushedAuthor {
		bad = append(bad, "deploy get does not show the pushed commit with its title and author")
	}
	ev := map[string]string{"commit": o.PushedCommit}
	if len(bad) > 0 {
		return goldenJudge("G10", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G10", true, "the push was built and served with no other action; deploy get shows it", ev)
}

// goldenSHA256 is the hex SHA-256 of s; the only form a secret value ever takes in the evidence.
func goldenSHA256(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}
