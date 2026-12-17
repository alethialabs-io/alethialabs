// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Console→ACTIVE + snapshot fidelity (BYOC A0.5) — the PURE, reusable half. Deliberately
// UNTAGGED (like controlplane.go / t2_providers.go / t2_soak.go) so `go mod tidy` sees its
// deps and the pure helpers are unit-testable WITHOUT a cloud, a token, or the e2e_t2 tag.
//
// # What A0.5 closes (gap G11 / finding #4)
//
// The T2 harness drives the real runner against a Go control plane that runs the SAME
// authoritative SQL the console does (claim_next_job / update_job_status / insert_job_log) — but
// it STOPS at that SQL SSOT. It never ran the large TypeScript the real status route layers on a
// successful DEPLOY: finalizeDeployment (env → ACTIVE via the set_env_status CAS + persisted
// add-on health / security-posture rows). So a green T2 never proved "the console marks the env
// ACTIVE" — the FIDELITY BOUNDARY documented on controlplane.go's handleStatus. A0.5 closes it two
// ways, both WITHOUT re-implementing the console divergently in Go:
//
//   - SNAPSHOT FIDELITY: the T2 DEPLOY snapshot is checked against a shared fixture frozen by the
//     REAL buildConfigSnapshot (apps/console/tests/e2e-fixtures/t2-config-snapshot.test.ts →
//     test/e2e/fixtures/t2_config_snapshot.<cloud>.json, one per cloud since #3122). This kills
//     finding #4's synthetic-drift risk for the keys it compares — and "the keys it compares" is
//     the whole caveat: this line used to say "asserted key-for-key", a claim about 35 keys made
//     after comparing two. The comparator is SEED-DRIVEN (a05CheckFidelity's doc comment carries
//     the scope), and `addons` within it is compared element-wise by id, so its reach is stated on
//     every run rather than implied. With ALETHIA_E2E_A05_REAL_SNAPSHOT the harness SEEDS that real
//     console shape — now this run's cloud's, not hetzner's on every cloud — instead of the lean
//     map: full substitution, opt-in to protect the billable apply.
//
//   - CONSOLE → ACTIVE: after the runner reports SUCCESS, the harness replays the REAL
//     finalizeDeployment (via the tsx shim scripts/e2e/finalize-deployment.ts, the ACTUAL exported
//     console action, against the same Postgres) and asserts the env is ACTIVE with the persisted
//     add-on health row the finalize wrote from the runner's real execution_metadata.
//
// Everything A0.5 adds is WARN-ONLY until it has proven itself; ALETHIA_E2E_A05_ENFORCE flips the
// new assertions to HARD failures (per the spec: warn-only → hard-fail after 3 green nights).
//
// ⚠️ That ramp is NOT one toggle away, and this comment used to claim it was ("with no code change
// needed to enforce"). ALETHIA_E2E_A05_ENFORCE appears in ZERO workflow files, so `${{ vars.… }}`
// does not resolve and a maintainer setting a repo variable changes nothing. Flipping it requires
// editing .github/workflows/e2e-nightly.yml AND removing the allowlist row in
// nightly_reachability_test.go — whose own stale-entry guard then fires. Nor is the flip cheap:
// a05Soft becomes t.Fatalf, and a05CheckFidelity runs BEFORE seedT2DeployJob, so enforcing today
// would kill the whole provisioning proof rather than just the fidelity assertion.
//
// Nothing computes the ramp's exit condition either — no counter, no ledger field. Treat "3 green
// nights" as an aspiration with no owner until one exists (#1965).
//
// What #3122/#2499 changed about that ramp: arming it was not merely un-wired, it was UNUSABLE.
// Two divergences fired by construction — `provider`, because one hetzner fixture was compared
// against all five clouds, and `addons`, because a full-surface run seeds 18 against a canonical
// fixture carrying one. So ENFORCE would have hard-failed 4 of 5 clouds and every addons/full run,
// on the baseline rather than on the snapshot. Both are gone; the flag is now armable, and arming
// it is still a maintainer decision that touches e2e-nightly.yml, nightly_reachability_test.go and
// scripts/e2e/knobs-local-only.txt.
package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"time"
)

// a05Truthy reports whether an env flag is set to an on-value (1/true/yes/on, case-insensitive).
func a05Truthy(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// a05EnforceEnabled: when set, A0.5's new ACTIVE/health/fidelity assertions HARD-FAIL instead of
// warning. Left unset for the first nights so a shim/seed hiccup can't red the expensive real-apply
// nightly before the path has gone green ≥3 times (the spec's warn-only → enforce ramp).
func a05EnforceEnabled() bool { return a05Truthy(os.Getenv("ALETHIA_E2E_A05_ENFORCE")) }

// a05RealSnapshotEnabled: when set, the DEPLOY job is seeded with the FULL console-produced snapshot
// (the fixture, cheap-shaped) instead of the lean synthetic map — the true "use the real
// buildConfigSnapshot output" substitution. Gated (default off) because it changes what the runner
// provisions; the cheap 1+1 fixture is cost-equivalent to the lean default (both → 1 control-plane +
// 1 worker), so flipping it on is safe once a maintainer has eyeballed the fixture.
func a05RealSnapshotEnabled() bool { return a05Truthy(os.Getenv("ALETHIA_E2E_A05_REAL_SNAPSHOT")) }

// a05Graph is the seeded console object graph the finalize path drives: a project + a QUEUED
// environment + a reloader add-on row, all owned by one synthetic community org (org_id = user_id).
type a05Graph struct {
	orgID, userID, projectID, envID string
}

// SeedA05Graph inserts the minimal real console rows finalizeDeployment needs: a project, a
// project_environment in QUEUED (so the real deploySuccess CAS QUEUED→ACTIVE applies), and an
// enabled `reloader` project_addons row (so recordAddonHealth has a row to write the real ArgoCD
// health onto — the persisted "health row" A0.5 asserts). The runner never reads these; only the
// replayed finalizeDeployment does. Returns the graph so the DEPLOY job can be linked to it.
func (cp *ControlPlane) SeedA05Graph(ctx context.Context, project, env, region string) (*a05Graph, error) {
	g := &a05Graph{
		userID:    newUUID(),
		projectID: newUUID(),
		envID:     newUUID(),
	}
	g.orgID = g.userID // community tenancy: org_id == user_id
	if _, err := cp.pool.Exec(ctx, `
		INSERT INTO public.projects (id, user_id, org_id, project_name, slug, region, iac_version)
		VALUES ($1, $2, $2, $3, $4, $5, '1.0.0')`,
		g.projectID, g.userID, project, "a05-"+env, region); err != nil {
		return nil, fmt.Errorf("seed project: %w", err)
	}
	if _, err := cp.pool.Exec(ctx, `
		INSERT INTO public.project_environments
		  (id, project_id, user_id, org_id, name, stage, status, is_default)
		VALUES ($1, $2, $3, $3, $4, 'development', 'QUEUED', true)`,
		g.envID, g.projectID, g.userID, env); err != nil {
		return nil, fmt.Errorf("seed environment: %w", err)
	}
	if _, err := cp.pool.Exec(ctx, `
		INSERT INTO public.project_addons
		  (id, project_id, environment_id, addon_id, source, enabled, mode, status)
		VALUES ($1, $2, $3, 'reloader', 'catalog', true, 'managed', 'PENDING')`,
		newUUID(), g.projectID, g.envID); err != nil {
		return nil, fmt.Errorf("seed addon: %w", err)
	}
	return g, nil
}

// EnvStatus reads the seeded environment's current provisioning status straight from the row the
// replayed finalizeDeployment transitions.
func (cp *ControlPlane) EnvStatus(ctx context.Context, envID string) (string, error) {
	var status string
	err := cp.pool.QueryRow(ctx,
		`SELECT status::text FROM public.project_environments WHERE id = $1`, envID).Scan(&status)
	return status, err
}

// AddonHealth reads the add-on health row finalizeDeployment wrote from the runner's real
// execution_metadata.addon_status. ok=false when the row is absent. A non-empty `health` +
// status=ACTIVE proves recordAddonHealth ran off genuine post-apply ArgoCD health, not a stub.
func (cp *ControlPlane) AddonHealth(ctx context.Context, projectID, envID, addonID string) (health, status string, ok bool, err error) {
	var h *string
	err = cp.pool.QueryRow(ctx, `
		SELECT health, status::text FROM public.project_addons
		WHERE project_id = $1 AND environment_id = $2 AND addon_id = $3`,
		projectID, envID, addonID).Scan(&h, &status)
	if err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return "", "", false, nil
		}
		return "", "", false, err
	}
	if h != nil {
		health = *h
	}
	return health, status, true, nil
}

// SecurityRowExists reports whether finalizeDeployment persisted a Trivy security-posture row for
// the environment. Only written when the runner posted a security_report (Trivy-Operator installed),
// so its absence is not a failure — A0.5 treats it as a soft/bonus signal.
func (cp *ControlPlane) SecurityRowExists(ctx context.Context, projectID, envID string) (bool, error) {
	var n int
	err := cp.pool.QueryRow(ctx, `
		SELECT count(*) FROM public.environment_security
		WHERE project_id = $1 AND environment_id = $2`, projectID, envID).Scan(&n)
	return n > 0, err
}

// runFinalizeDeploymentShim replays the REAL console finalizeDeployment for a job by shelling the
// tsx shim against the same Postgres. NODE_PATH points at the committed server-only/client-only
// no-op stubs so the console's server modules load under a plain Node process (React stays on its
// normal build — a react-server condition would instead break next-runtime-env). Returns the shim's
// error; the caller decides warn vs fail.
func runFinalizeDeploymentShim(ctx context.Context, root, dbURL, jobID string, out io.Writer) error {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, "pnpm", "-F", "console", "exec", "tsx",
		"scripts/e2e/finalize-deployment.ts", jobID)
	cmd.Dir = root
	cmd.Env = append(os.Environ(),
		"ALETHIA_DATABASE_URL="+dbURL,
		"NODE_PATH="+filepath.Join(root, "apps", "console", "scripts", "e2e", "node-stubs"),
	)
	cmd.Stdout = out
	cmd.Stderr = out
	return cmd.Run()
}

// ─────────────────────────── snapshot fidelity ───────────────────────────

// a05FixturePath is the committed fixture the console vitest freezes from the REAL
// buildConfigSnapshot for a canonical cheap env ON THIS RUN'S CLOUD.
//
// PER-CLOUD since #3122/#2499, and the reason is the same one that split addon_catalog.<cloud>.json
// (see addon_surface.go): a single-cloud baseline does not measure the other four. There was one
// fixture, hetzner's, loaded on every provider — so `provider` diverged BY CONSTRUCTION on aws, gcp,
// azure and alibaba, on every run, regardless of correctness. That is 4 of 5 runs warning about the
// baseline rather than about the snapshot, and it made ALETHIA_E2E_A05_ENFORCE — the escalation the
// warning itself advertises — unusable: arming it would have hard-failed every managed-cloud run.
//
// The cloud is resolved the SAME way the rest of the harness resolves it (t2_provision_test.go's
// ALETHIA_E2E_PROVIDER, defaulting to hetzner), because a second, differently-defaulted answer to
// "which cloud is this" is how two files come to disagree.
func a05FixturePath(root, cloud string) string {
	return filepath.Join(root, "test", "e2e", "fixtures", "t2_config_snapshot."+cloud+".json")
}

// loadA05Fixture reads + parses the shared config-snapshot fixture for `cloud`.
func loadA05Fixture(root, cloud string) (map[string]any, error) {
	b, err := os.ReadFile(a05FixturePath(root, cloud))
	if err != nil {
		return nil, fmt.Errorf("read fixture: %w", err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("parse fixture: %w", err)
	}
	return m, nil
}

// a05DynamicSnapshotKeys are the per-run INPUTS that legitimately differ between the harness's
// seeded snapshot and the fixture (identity/tenancy/naming/region). They are excluded from the
// fidelity comparison — fidelity is about the FROZEN SHAPE, not the run-specific inputs.
var a05DynamicSnapshotKeys = map[string]bool{
	"id":                true,
	"user_id":           true,
	"org_id":            true,
	"cloud_identity_id": true,
	"project_name":      true,
	"slug":              true,
	"region":            true,
	"environment_stage": true,
	"environment_id":    true,
	// The run's `e2e-run` classification (#5096). A project's classification is a per-project input
	// like its name — the fixture's canonical project is unclassified — so it is dynamic, not shape.
	"classification": true,
}

// a05NormalizeSnapshot JSON round-trips a snapshot so every value is a plain JSON type
// (types.AddOnInstall → map, ints → float64), matching the parsed fixture for reflect.DeepEqual.
func a05NormalizeSnapshot(snap map[string]any) (map[string]any, error) {
	b, err := json.Marshal(snap)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// a05SnapshotFidelity returns the list of divergences between a seeded snapshot and the
// console-produced fixture: for every NON-dynamic key the seed carries, the key must exist in the
// fixture AND its value must deep-equal the fixture's. An empty result ⇒ the seeded snapshot is
// key-for-key faithful to what buildConfigSnapshot would freeze (finding #4's exact guard). `seeded`
// must already be normalized (a05NormalizeSnapshot). This catches a divergent key/value the console
// would never produce — e.g. an add-on install spec that drifted from the catalog.
func a05SnapshotFidelity(seeded, fixture map[string]any) []string {
	var diffs []string
	keys := make([]string, 0, len(seeded))
	for k := range seeded {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if a05DynamicSnapshotKeys[k] {
			continue
		}
		fv, ok := fixture[k]
		if !ok {
			diffs = append(diffs, fmt.Sprintf("key %q is not in the console-produced fixture (synthetic key?)", k))
			continue
		}
		if k == a05AddOnsKey {
			diffs = append(diffs, a05AddOnsFidelity(seeded[k], fv)...)
			continue
		}
		if !reflect.DeepEqual(seeded[k], fv) {
			diffs = append(diffs, fmt.Sprintf("key %q diverges from the console shape: seeded=%v fixture=%v", k, seeded[k], fv))
		}
	}
	return diffs
}

// a05AddOnsKey is the one compared key whose two sides legitimately describe DIFFERENT PROJECTS,
// and which therefore cannot be judged as a single value.
const a05AddOnsKey = "addons"

// a05AddOnsInstalls narrows a snapshot value to a list of add-on installs keyed by id. `ok` is false
// when the value is not the shape this comparator understands, which is itself a divergence — the
// caller reports it rather than silently comparing nothing.
func a05AddOnsInstalls(v any) (map[string]any, []string, bool) {
	list, isList := v.([]any)
	if !isList {
		return nil, nil, false
	}
	byID := make(map[string]any, len(list))
	ids := make([]string, 0, len(list))
	for _, e := range list {
		m, isMap := e.(map[string]any)
		if !isMap {
			return nil, nil, false
		}
		id, isString := m["id"].(string)
		if !isString || id == "" {
			return nil, nil, false
		}
		byID[id] = m
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return byID, ids, true
}

// a05AddOnsFidelity compares add-on installs ELEMENT-WISE, by id.
//
// Why not reflect.DeepEqual over the whole list. The fixture is frozen from a canonical project
// carrying ONE add-on (reloader); a run with ALETHIA_E2E_ALL_ADDONS=1 seeds all 18. Whole-list
// equality therefore diverged BY CONSTRUCTION on every full-surface run — hetzner's included — for
// exactly the reason `provider` diverged on the other four clouds. Two by-construction divergences,
// and fixing only the cloud one would have left ALETHIA_E2E_A05_ENFORCE just as unusable: it would
// have hard-failed every addons and full run instead of every non-hetzner one.
//
// So an add-on the run seeded that the fixture ALSO carries must deep-equal it — that is the drift
// signal, and `reloader` is on both sides on every tier. An add-on the fixture does not carry is
// NOT COMPARED (a05AddOnsScope names them), because the fixture does not describe that project.
// Those shapes are not unguarded: addon_catalog.<cloud>.json is generated from the same
// resolveAddOnInstall emitter and catalog-export.test.ts reds CI when it drifts (see
// addon_surface.go). Restating 18 chart shapes here would be a second source of truth, not a
// second check.
func a05AddOnsFidelity(seeded, fixture any) []string {
	seededByID, seededIDs, seededOK := a05AddOnsInstalls(seeded)
	fixtureByID, _, fixtureOK := a05AddOnsInstalls(fixture)
	if !seededOK || !fixtureOK {
		if reflect.DeepEqual(seeded, fixture) {
			return nil
		}
		return []string{fmt.Sprintf("key %q is not a list of id-keyed add-on installs on both sides, so it cannot be compared element-wise: seeded=%v fixture=%v", a05AddOnsKey, seeded, fixture)}
	}
	var diffs []string
	for _, id := range seededIDs {
		fv, inFixture := fixtureByID[id]
		if !inFixture {
			continue
		}
		if !reflect.DeepEqual(seededByID[id], fv) {
			diffs = append(diffs, fmt.Sprintf("add-on %q diverges from the console shape: seeded=%v fixture=%v", id, seededByID[id], fv))
		}
	}
	return diffs
}

// a05AddOnsScope reports which seeded add-ons the fixture could be compared against and which it
// could not, so the success line states its own reach instead of implying the whole surface.
// A0.5 used to log "seeded snapshot is key-for-key faithful", a claim about 35 keys made after
// comparing two; the same mistake one level down would be a claim about 18 add-ons made after
// comparing one.
func a05AddOnsScope(seeded, fixture any) (compared, notCompared []string) {
	_, seededIDs, seededOK := a05AddOnsInstalls(seeded)
	fixtureByID, _, fixtureOK := a05AddOnsInstalls(fixture)
	if !seededOK || !fixtureOK {
		return nil, nil
	}
	for _, id := range seededIDs {
		if _, ok := fixtureByID[id]; ok {
			compared = append(compared, id)
		} else {
			notCompared = append(notCompared, id)
		}
	}
	return compared, notCompared
}

// a05RealSnapshotFromFixture builds the FULL console-shape snapshot to seed when
// ALETHIA_E2E_A05_REAL_SNAPSHOT is on: a deep copy of the fixture with the per-run dynamic fields
// overridden to this run's identity. The cluster block stays the fixture's cheap 1+1 shape (the
// caller still applies t2MergeClusterJSON on top for any per-cloud override), so the runner
// provisions exactly the cheap cluster the lean path does — just from the real console config.
func a05RealSnapshotFromFixture(fixture map[string]any, project, env, provider, region, envID string) (map[string]any, error) {
	snap, err := a05NormalizeSnapshot(fixture) // deep copy via round-trip
	if err != nil {
		return nil, err
	}
	snap["id"] = "e2e-" + env
	snap["project_name"] = project
	snap["environment_stage"] = env
	snap["provider"] = provider
	snap["region"] = region
	snap["classification"] = e2eRunClassification(env)
	if envID != "" {
		snap["environment_id"] = envID
	}
	return snap, nil
}

// t2BaseSnapshot builds the config_snapshot fields shared by the DEPLOY job and the soak's
// follow-on DETECT_DRIFT job (BYOC A0.3). Both MUST carry the SAME `id`/project/env/provider/
// region so their ProviderTfvars resolve identically — the drift's refresh-only plan
// reconciles the deploy's exact recorded state. The seed add-ons are included for fidelity
// (they are post-apply Helm, inert to a refresh-only plan).
//
// `classification` carries the run's `e2e-run` handle (#5096) — the second sweep handle every e2e
// stack now carries, whoever authored it (e2e_run_tag.go).
//
// It carries NO environment id: the drift job is seeded unlinked. The DEPLOY job's snapshot is
// built by t2DeployBaseSnapshot, which stamps the seeded environment's id on top of this.
func t2BaseSnapshot(project, env, provider, region string) map[string]any {
	return map[string]any{
		"id":                "e2e-" + env,
		"project_name":      project,
		"environment_stage": env,
		"region":            region,
		"provider":          provider,
		"addons":            seedAddOns(),
		"classification":    e2eRunClassification(env),
	}
}

// t2DeployBaseSnapshot builds the base of the T2 DEPLOY job's config_snapshot: the REAL console
// shape from the fidelity fixture when realSnapshot is set, else the lean t2BaseSnapshot. On BOTH
// paths it carries envID — the A0.5 seeded console environment's id — as `environment_id`, the way
// the console's buildConfigSnapshot writes `environment_id: environment.id` on every deploy.
//
// Why it matters (#9549): the runner reads that key into ProjectConfig.EnvironmentID, and
// argocd.RepoSecretName(envID, repo) falls back to the LEGACY shared "repo-apps" Secret when it is
// empty. The lean path used to omit it, so T2 exercised the legacy branch while A0.6 asserts the
// per-environment "repo-apps-<hash>" a console deploy gets. An empty envID (A0.5 disabled, no
// graph) adds nothing: the lean snapshot then has no environment_id, and the real one keeps the
// fixture's placeholder.
func t2DeployBaseSnapshot(fixture map[string]any, realSnapshot bool, project, env, provider, region, envID string) (map[string]any, error) {
	if realSnapshot {
		return a05RealSnapshotFromFixture(fixture, project, env, provider, region, envID)
	}
	snap := t2BaseSnapshot(project, env, provider, region)
	if envID != "" {
		snap["environment_id"] = envID
	}
	return snap, nil
}
