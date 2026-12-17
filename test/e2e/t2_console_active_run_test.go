// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build e2e_t2

// Console→ACTIVE + snapshot fidelity (BYOC A0.5) — the ORCHESTRATION half, driven via *testing.T.
// Compiled only under the e2e_t2 tag (like t2_provision_test.go / t2_soak_run_test.go); the pure
// helpers it calls live in the untagged t2_console_active.go so they stay unit-testable without a
// cloud. See that file's header for what A0.5 closes (gap G11 / finding #4).
//
// Every step here is WARN-ONLY by default (a05Soft logs) and becomes a HARD failure only under
// ALETHIA_E2E_A05_ENFORCE — the spec's warn-only → hard-fail-after-3-green-nights ramp. It is NOT
// "flippable with no code change", as this comment used to say: the variable is in no workflow file,
// so no repo variable reaches it. See the ramp note in t2_console_active.go. If A0.5 setup fails
// (or the fixture is missing) the whole feature disables itself and the base T2 proof runs exactly
// as before.
package e2e

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
)

// a05Session carries the A0.5 run state: whether it is active (graph seeded + fixture loaded),
// whether assertions enforce, the seeded console graph, and the fidelity fixture.
type a05Session struct {
	enabled bool
	enforce bool
	graph   *a05Graph
	fixture map[string]any
	// provider is the run's cloud — which fixture was loaded, and what every A0.5 line says it
	// compared against. Recorded even when loading FAILED, so the warning can name the cloud whose
	// fixture is missing rather than "the fixture".
	provider string
}

// jobGraph returns the graph to LINK the DEPLOY job to, or nil when A0.5 is disabled (so the job is
// seeded unlinked and provisioning is untouched).
func (s *a05Session) jobGraph() *a05Graph {
	if s == nil || !s.enabled {
		return nil
	}
	return s.graph
}

// a05Soft is the warn-vs-enforce gate: a HARD t.Fatalf under ALETHIA_E2E_A05_ENFORCE, else a logged
// warning that lets the test continue (and the base T2 proof stand).
func a05Soft(t *testing.T, s *a05Session, msg string) {
	t.Helper()
	if s.enforce {
		t.Fatalf("A0.5 (ENFORCE): %s", msg)
	}
	t.Logf("A0.5 WARN (set ALETHIA_E2E_A05_ENFORCE to hard-fail): %s", msg)
}

// setupA05 loads the fidelity fixture and seeds the console object graph. Best-effort: any failure
// disables A0.5 (base T2 unaffected) with a warning, or hard-fails under enforce.
func setupA05(t *testing.T, ctx context.Context, cp *ControlPlane, root, project, env, provider, region string) *a05Session {
	t.Helper()
	s := &a05Session{enforce: a05EnforceEnabled(), provider: provider}
	// The fixture is THIS RUN'S CLOUD's since #3122: one hetzner baseline compared against five
	// clouds made `provider` diverge by construction on four of them, every run.
	fx, err := loadA05Fixture(root, provider)
	if err != nil {
		a05Soft(t, s, fmt.Sprintf("load fidelity fixture for %s: %v", provider, err))
		return s
	}
	g, err := cp.SeedA05Graph(ctx, project, env, region)
	if err != nil {
		a05Soft(t, s, fmt.Sprintf("seed console graph: %v", err))
		return s
	}
	s.fixture, s.graph, s.enabled = fx, g, true
	t.Logf("A0.5: seeded console graph (project=%s env=%s) + loaded the %s fidelity fixture; enforce=%v real_snapshot=%v",
		g.projectID, g.envID, provider, s.enforce, a05RealSnapshotEnabled())
	return s
}

// t2DeploySnapshot builds the DEPLOY snapshot. `base` is the pre-repos/pre-cluster-json snapshot the
// fidelity check runs against: the lean synthetic map by default, or the REAL console fixture shape
// (with per-run dynamic overrides) under ALETHIA_E2E_A05_REAL_SNAPSHOT. `full` clones `base` and
// layers the A0.6 apps/BYO repo wiring + the per-cloud cluster-json override — the exact snapshot
// the runner consumes. Cloning keeps `base` pristine so fidelity is judged on the un-mutated shape.
func t2DeploySnapshot(t *testing.T, project, env, provider, region string, repos t2ArgoRepos, reposEnabled bool, xacct secretsXacctConfig, xacctEnabled bool, keyless keylessDBConfig, keylessEnabled bool, registry xacctRegistryConfig, registryEnabled bool, acmCert acmCertConfig, acmCertEnabled bool, tmpl templatesConfig, tmplEnabled bool, s *a05Session) (base, full map[string]any, err error) {
	t.Helper()
	// #9549: the seeded environment's id rides on BOTH paths, as a console deploy's does — without
	// it the runner names the ArgoCD repo Secret the legacy "repo-apps", and A0.6 fails.
	envID := ""
	if g := s.jobGraph(); g != nil {
		envID = g.envID
	}
	realSnapshot := s.enabled && a05RealSnapshotEnabled()
	base, err = t2DeployBaseSnapshot(s.fixture, realSnapshot, project, env, provider, region, envID)
	if err != nil {
		return nil, nil, err
	}
	if realSnapshot {
		t.Log("A0.5: seeding the DEPLOY job with the REAL console buildConfigSnapshot shape (ALETHIA_E2E_A05_REAL_SNAPSHOT)")
	}
	if envID == "" {
		t.Log("#9549: no seeded console environment (A0.5 disabled) — the DEPLOY snapshot carries no environment_id, so the runner names the ArgoCD apps-repo Secret the legacy \"repo-apps\"")
	}
	// full = deep copy of base (never mutate the fidelity target) + repos + cluster-json override.
	full, err = a05NormalizeSnapshot(base)
	if err != nil {
		return nil, nil, err
	}
	// FT-5: layer the full 11-kind max-config surface onto `full` (never `base`, the A0.5 fidelity
	// target). Placed BEFORE the cluster-json merge so the workflow's heavy/cheap node-shape override
	// still wins over max-config's default cluster block. Fail-closed: a partial surface is a hard
	// error, so a max-config run can never silently provision fewer kinds and report green.
	if MaxConfigEnabled() {
		if err := MaxConfigSnapshot(full, provider); err != nil {
			return nil, nil, err
		}
		t.Log("FT-5: seeding the DEPLOY job with the full 11-kind max-config surface (ALETHIA_E2E_MAX_CONFIG)")
	}
	// A0.6: wire the apps-destination repo + append the BYO chart add-on when enabled. The git token
	// is NOT written into the snapshot — it crosses via the control plane's git-token handler.
	if reposEnabled {
		if err := repos.applyToSnapshot(full); err != nil {
			return nil, nil, fmt.Errorf("A0.6 repos: %w", err)
		}
	}
	// #4113: the starter templates take the apps-destination slot (decide() has already made sure
	// A0.6 is not also wiring it), add both templates' charts as BYO charts, and carry the AI
	// Workloads template's webhook-CA marker. AFTER MaxConfigSnapshot for the reason every layer
	// below gives — decide() refuses the heavy combination, but the ordering is what would keep a
	// wholesale assignment from erasing this. On `full` ONLY (never `base`, the A0.5 fidelity target).
	if tmplEnabled {
		if reposEnabled {
			return nil, nil, fmt.Errorf("#4113 starter templates: the A0.6 repos are also enabled — both would write repositories.apps_destination_repo")
		}
		if err := tmpl.applyToSnapshot(full); err != nil {
			return nil, nil, fmt.Errorf("#4113 starter templates: %w", err)
		}
		t.Logf("#4113: seeding phase A — apps repo %s, BYO charts %s + %s, webhook_ca_consumers=[%s]",
			starterAIRepo, starterChartRepo, starterAIRepo, templatesWebhookCAConsumer)
	}
	// #1268: layer the cross-account secret + the service binding that consumes it. MUST come AFTER
	// MaxConfigSnapshot, which assigns whole snapshot keys (base[key] = decoded) and would otherwise
	// overwrite the `secrets`/`services` this adds — a full-bar Sunday run would then silently drop
	// the cross-account secret and still report green. applyToSnapshot appends for the same reason.
	// On `full` ONLY (never `base`, the A0.5 fidelity target).
	if xacctEnabled {
		if err := xacct.applyToSnapshot(full); err != nil {
			return nil, nil, fmt.Errorf("#1268 cross-account secrets: %w", err)
		}
		t.Logf("#1268: seeding the DEPLOY job with a %s secret + a secret-kind binding on service %q", xacct.connectorSlug(), xacct.serviceName)
	}
	// #1511: mark the database keyless and add the service that binds it. AFTER MaxConfigSnapshot for
	// the same reason as #1268, and it OVERLAYS databases[0] rather than appending — the AWS template
	// reads only the first entry, so a second database would provision nothing while the binding
	// resolved against the first one's endpoint, and the run would report green having proven the
	// wrong database. On `full` ONLY (never `base`, the A0.5 fidelity target).
	if keylessEnabled {
		if err := keyless.applyToSnapshot(full); err != nil {
			return nil, nil, fmt.Errorf("#1511 keyless DB: %w", err)
		}
		t.Logf("#1511: seeding the DEPLOY job with an iam_auth %s database + a database binding on service %q",
			keyless.engine, keyless.serviceName)
	}
	// #1047: append the cross-account registry row + the service whose image lives in it. AFTER
	// MaxConfigSnapshot for the same reason as #1268 — it assigns `container_registries` wholesale,
	// so an earlier layer would be silently dropped on a full-bar run. Appending (not assigning) also
	// leaves max-config's NATIVE registry row intact: a keyless registry sets the separate
	// `registry_pull_provider` guard rather than `registry_provider`, so the cluster keeps its own
	// registry and gains a foreign-account pull. On `full` ONLY (never `base`, the A0.5 fidelity
	// target).
	if registryEnabled {
		if err := registry.applyToSnapshot(full); err != nil {
			return nil, nil, fmt.Errorf("cross-account registry: %w", err)
		}
		t.Logf("#1047: seeding the DEPLOY job with a %s registry row + service %q running %q",
			registry.connectorSlug(), registry.serviceName, registry.image)
	}
	// #1773: bring the pre-delegated zone and ask for the certificate. This call was MISSING, and its
	// absence is why the scenario could never pass: acmCertConfig.decide() turned the layer on, the
	// provision test logged "ACM certificate ENABLED", and runT2AcmCert then asserted a certificate
	// that nothing had ever asked the template to build. Run 32838291742 is the record — the plan
	// carried no aws_acm_certificate at all, `route53_zone_id = ""`, and the verdict was
	// `no aws_acm_certificate_validation in state — the certificate was never validated`.
	//
	// A scenario that ASSERTS without CONFIGURING cannot go green, so this was never a flake and no
	// number of retries would have moved it.
	//
	// AFTER MaxConfigSnapshot for the same reason as every layer above, and more sharply: this one
	// ASSIGNS snap["dns"] wholesale (a brought zone and a created zone are contradictory by
	// construction), so running it earlier would have max-config silently overwrite the brought zone
	// and the run would validate against a zone nobody delegated. decide() refuses the max-config
	// combination outright, but the ordering is what makes that refusal the only thing standing
	// between the two configurations. On `full` ONLY (never `base`, the A0.5 fidelity target).
	if acmCertEnabled {
		acmCert.applyToSnapshot(full)
		t.Logf("#1773: seeding the DEPLOY job with the delegated zone %s and acm_certificate=true for *.%s",
			acmCert.zoneID, acmCert.domainName)
	}
	// Merge the per-cloud cluster shape override into the `cluster` block. Malformed JSON is a loud
	// failure — a workflow typo must not silently provision the wrong shape.
	if err := t2MergeClusterJSON(full); err != nil {
		return nil, nil, err
	}
	// #1268: make the cluster ADOPT the standing external-secrets identity account B's grant names
	// (gcp only; a no-op elsewhere). AFTER the cluster-json merge, which assigns top-level cluster
	// keys wholesale and would replace a provider_config written any earlier. On `full` ONLY (never
	// `base`, the A0.5 fidelity target).
	if xacctEnabled {
		if err := xacct.adoptStandingIdentity(full); err != nil {
			return nil, nil, fmt.Errorf("#1268 cross-account secrets: %w", err)
		}
	}
	// A2.2: append the Azure AKS admin-group object id (self-admin) into cluster.provider_config
	// when ALETHIA_E2E_AZURE_ADMIN_GROUP_OBJECT_ID is set (azure only) — AFTER the cluster-json
	// merge so it augments, never clobbers, any id supplied there. On `full` ONLY (never `base`,
	// the A0.5 fidelity target).
	t2MergeAzureAdminGroup(full, provider)
	// Merge the per-cloud network override into the `network` block (AWS: single_nat_gateway). On
	// `full` ONLY — never `base`, the fidelity target — so A0.5's key-for-key fixture check stays
	// intact while the real DEPLOY provisions the cheaper single-NAT shape.
	if err := t2MergeNetworkJSON(full); err != nil {
		return nil, nil, err
	}
	return base, full, nil
}

// a05CheckFidelity compares the seeded (base) snapshot against the console buildConfigSnapshot
// fixture. Warn-only unless enforce; a no-op when A0.5 is disabled.
//
// ⚠️ READ THE SCOPE BEFORE TRUSTING A GREEN LINE FROM THIS. The comparator is one-directional and
// seed-driven — it examines only the keys the SEED carries, and the default seed (t2BaseSnapshot)
// carries 6, of which 4 are dynamic-excluded. The fixture has 35. So this examines ~2 keys, and one
// of them is `provider`, which the hetzner-only fixture makes unmatchable on the other four clouds.
//
// It used to log "seeded snapshot is key-for-key faithful to the console buildConfigSnapshot
// fixture" on success — a claim about all 35 keys made after comparing two. That sentence is how a
// warn-only check graduates into a false proof, so it now states the compared set verbatim and lets
// the reader judge. The REAL guard is now TestA05SeedIsFaithfulToTheConsoleFixture: same comparison,
// but untagged, hard, and on every PR instead of warn-only against a real cloud (#1965).
func a05CheckFidelity(t *testing.T, s *a05Session, base map[string]any) {
	t.Helper()
	if !s.enabled {
		return
	}
	norm, err := a05NormalizeSnapshot(base)
	if err != nil {
		a05Soft(t, s, fmt.Sprintf("normalize seeded snapshot: %v", err))
		return
	}
	compared := make([]string, 0, len(norm))
	for k := range norm {
		if !a05DynamicSnapshotKeys[k] {
			compared = append(compared, k)
		}
	}
	sort.Strings(compared)
	diffs := a05SnapshotFidelity(norm, s.fixture)
	// `addons` is compared element-wise, so its reach is stated separately: "no divergence" over a
	// list whose fixture side carries one entry and whose seeded side carries eighteen is a claim
	// about one add-on, not eighteen.
	addonScope := ""
	if seededAddOns, ok := norm[a05AddOnsKey]; ok {
		cmp, skipped := a05AddOnsScope(seededAddOns, s.fixture[a05AddOnsKey])
		addonScope = fmt.Sprintf("; addons compared element-wise by id: %d of %d [%s]",
			len(cmp), len(cmp)+len(skipped), strings.Join(cmp, " "))
		if len(skipped) > 0 {
			addonScope += fmt.Sprintf(", NOT compared (absent from the canonical fixture, guarded instead by addon_catalog.%s.json): %s",
				s.provider, strings.Join(skipped, " "))
		}
	}
	if len(diffs) == 0 {
		t.Logf("A0.5: no divergence across the %d key(s) this compares [%s] against the %s fixture — NOT a statement about "+
			"the other %d fixture key(s), which the seed does not carry%s",
			len(compared), strings.Join(compared, " "), s.provider, len(s.fixture)-len(compared), addonScope)
		return
	}
	a05Soft(t, s, fmt.Sprintf("snapshot fidelity vs the %s fixture — %d divergence(s) across the %d compared key(s) [%s]: %s%s",
		s.provider, len(diffs), len(compared), strings.Join(compared, " "), strings.Join(diffs, "; "), addonScope))
}

// runA05ConsoleActive replays the REAL finalizeDeployment and asserts the env reached ACTIVE with a
// persisted add-on health row (the console→ACTIVE proof that closes gap G11). Warn-only unless
// enforce; a no-op when A0.5 is disabled.
func runA05ConsoleActive(t *testing.T, ctx context.Context, cp *ControlPlane, s *a05Session, root, jobID string) {
	t.Helper()
	if !s.enabled {
		return
	}
	dbURL := os.Getenv("ALETHIA_DATABASE_URL")
	var out bytes.Buffer
	if err := runFinalizeDeploymentShim(ctx, root, dbURL, jobID, &out); err != nil {
		a05Soft(t, s, fmt.Sprintf("replay finalizeDeployment shim: %v\n──── shim output ────\n%s",
			err, t2Truncate(out.String(), 2000)))
		return
	}
	t.Logf("A0.5: replayed real finalizeDeployment; shim: %s", strings.TrimSpace(out.String()))

	// (a) env → ACTIVE via the REAL set_env_status deploySuccess CAS inside finalizeDeployment.
	status, err := cp.EnvStatus(ctx, s.graph.envID)
	if err != nil {
		a05Soft(t, s, fmt.Sprintf("read env status: %v", err))
	} else if status != "ACTIVE" {
		a05Soft(t, s, fmt.Sprintf("env status = %q, want ACTIVE — finalizeDeployment's deploySuccess CAS did not move it", status))
	} else {
		t.Logf("A0.5: env %s is ACTIVE (real finalizeDeployment)", s.graph.envID)
	}

	// (b) persisted health row: the reloader add-on's ArgoCD health, written by recordAddonHealth
	//     from the runner's REAL execution_metadata.addon_status. Empty/absent ⇒ the writeback the
	//     console UI depends on never happened.
	health, addonStatus, ok, err := cp.AddonHealth(ctx, s.graph.projectID, s.graph.envID, "reloader")
	if err != nil {
		a05Soft(t, s, fmt.Sprintf("read add-on health row: %v", err))
	} else if !ok || health == "" {
		a05Soft(t, s, "reloader add-on health row absent/empty — finalizeDeployment.recordAddonHealth did not persist real ArgoCD health")
	} else {
		t.Logf("A0.5: persisted reloader health row: health=%q status=%q", health, addonStatus)
	}

	// (c) bonus — the Trivy security-posture row, only written when the runner posted a report.
	//     Absence is not a failure (Trivy-Operator may not be installed), so this only logs.
	if secOK, serr := cp.SecurityRowExists(ctx, s.graph.projectID, s.graph.envID); serr == nil && secOK {
		t.Log("A0.5: persisted Trivy security-posture row present (bonus)")
	}
}
