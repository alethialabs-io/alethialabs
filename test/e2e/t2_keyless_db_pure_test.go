// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure tests for the keyless-DB real-apply scenario (#1511). Everything here runs without a cloud,
// a cluster or a build tag — the run half is orchestration only, so this is where the scenario's
// decisions are actually pinned.
package e2e

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	gogit "github.com/go-git/go-git/v5"
	gogitconfig "github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
)

// keylessTestEnv sets the scenario env for one test and restores it after.
func keylessTestEnv(t *testing.T, kv map[string]string) {
	t.Helper()
	for k, v := range kv {
		t.Setenv(k, v)
	}
}

// fullyConfigured is the env of a correctly-enabled run, so each test can remove exactly one thing.
func fullyConfigured() map[string]string {
	return map[string]string{
		envKeylessDB:        "1",
		envKeylessDBEngine:  keylessEnginePostgres,
		envKeylessDBVersion: "16",
		envKeylessDBClass:   "db.r6g.large",
		envArgoAppsRepo:     "https://github.com/acme/apps",
		envArgoGitToken:     "ghp_notreal",
		// Read on gcp only; harmless on the other clouds, so every test starts from a runnable gcp.
		envKeylessDBGCPAppSA: "alethia-e2e-appdb@proj.iam.gserviceaccount.com",
		// Read on azure × mysql only.
		envKeylessDBAzureMySQLServerIdentity: testAzureMySQLServerIdentity,
	}
}

// testAzureMySQLServerIdentity is a well-formed standing MySQL server identity resource id.
const testAzureMySQLServerIdentity = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/alethia-e2e-meta/providers/Microsoft.ManagedIdentity/userAssignedIdentities/alethia-e2e-mysql-server-id"

// TestKeylessDecide_AzureMySQLRequiresTheServerIdentity: run 47393296608 bought an AKS cluster and a
// MySQL server, then the bootstrap Job's CREATE AADUSER failed with ERROR 9127 because the server's
// identity could not read the directory. The fix attaches a STANDING, Directory-Readers identity, so
// unset or malformed is a refusal before spend — on azure × mysql only.
func TestKeylessDecide_AzureMySQLRequiresTheServerIdentity(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBEngine] = keylessEngineMySQL
	env[envKeylessDBAzureMySQLServerIdentity] = ""
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("azure").decide(); err == nil || !strings.Contains(err.Error(), envKeylessDBAzureMySQLServerIdentity) {
		t.Fatalf("azure × mysql with no server identity must be refused naming %s, got %v", envKeylessDBAzureMySQLServerIdentity, err)
	}
	for _, p := range []string{"aws", "gcp"} {
		if run, _, err := keylessDBFromEnv(p).decide(); err != nil || !run {
			t.Errorf("%s × mysql must not require the azure-only identity, got run=%v err=%v", p, run, err)
		}
	}
	env[envKeylessDBEngine] = keylessEnginePostgres
	keylessTestEnv(t, env)
	if run, _, err := keylessDBFromEnv("azure").decide(); err != nil || !run {
		t.Errorf("azure × postgres must not require the mysql server identity, got run=%v err=%v", run, err)
	}

	env[envKeylessDBEngine] = keylessEngineMySQL
	env[envKeylessDBAzureMySQLServerIdentity] = "alethia-e2e-mysql-server-id"
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("azure").decide(); err == nil || !strings.Contains(err.Error(), "resource id") {
		t.Fatalf("a bare identity name must be refused before spend, got %v", err)
	}

	env[envKeylessDBAzureMySQLServerIdentity] = testAzureMySQLServerIdentity
	keylessTestEnv(t, env)
	if run, _, err := keylessDBFromEnv("azure").decide(); err != nil || !run {
		t.Fatalf("a well-formed server identity must run, got run=%v err=%v", run, err)
	}
}

// TestApplyToSnapshot_AzureMySQLAttachesTheServerIdentity: the identity reaches tofu through the
// DATABASE's provider_config, only on azure × mysql, and a different one already there is refused.
func TestApplyToSnapshot_AzureMySQLAttachesTheServerIdentity(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBEngine] = keylessEngineMySQL
	keylessTestEnv(t, env)
	c := keylessDBFromEnv("azure")
	snap := map[string]any{}
	if err := c.applyToSnapshot(snap); err != nil {
		t.Fatalf("applyToSnapshot: %v", err)
	}
	pc, _ := snap["databases"].([]any)[0].(map[string]any)["provider_config"].(map[string]any)
	if pc[keylessAzureMySQLServerIdentityKey] != testAzureMySQLServerIdentity {
		t.Fatalf("provider_config = %v, want %s set", pc, keylessAzureMySQLServerIdentityKey)
	}

	env[envKeylessDBEngine] = keylessEnginePostgres
	keylessTestEnv(t, env)
	pg := map[string]any{}
	if err := keylessDBFromEnv("azure").applyToSnapshot(pg); err != nil {
		t.Fatalf("postgres applyToSnapshot: %v", err)
	}
	if _, has := pg["databases"].([]any)[0].(map[string]any)["provider_config"]; has {
		t.Error("the mysql server identity must not reach an azure postgres snapshot")
	}

	conflict := map[string]any{"databases": []any{map[string]any{
		"name": "maindb", "provider_config": map[string]any{keylessAzureMySQLServerIdentityKey: "/subscriptions/x/resourceGroups/y/providers/Microsoft.ManagedIdentity/userAssignedIdentities/other"},
	}}}
	if err := c.applyToSnapshot(conflict); err == nil {
		t.Fatal("a different server identity already on the entry must be refused, not replaced")
	}
}

// TestKeylessAzureMySQLServerIdentityKeyIsATemplateVariable: the key the harness writes is one the
// azure template DECLARES. A renamed variable would otherwise be an undeclared tfvar found at plan.
func TestKeylessAzureMySQLServerIdentityKeyIsATemplateVariable(t *testing.T) {
	path := filepath.Join(e2ePackageDir(t), "..", "..", "infra", "templates", "project", "azure", "variables.tf")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if decl := `variable "` + keylessAzureMySQLServerIdentityKey + `" {`; !strings.Contains(string(raw), decl) {
		t.Fatalf("%s declares no %s", path, decl)
	}
}

// TestKeylessDecide_GCPRequiresTheAdoptedAppAccount: run 36711784359 bought a GKE cluster and a Cloud
// SQL instance, then failed the binding closed with "no cloud_sql_app_gsa_email output" — because the
// template only wires keyless around an ADOPTED account, and nothing set one. Unset or malformed is
// now a refusal before spend, and ONLY on gcp: no other cloud reads the variable.
func TestKeylessDecide_GCPRequiresTheAdoptedAppAccount(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBGCPAppSA] = ""
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("gcp").decide(); err == nil || !strings.Contains(err.Error(), envKeylessDBGCPAppSA) {
		t.Fatalf("gcp with no adopted app account must be refused naming %s, got %v", envKeylessDBGCPAppSA, err)
	}
	for _, p := range []string{"aws", "azure"} {
		if run, _, err := keylessDBFromEnv(p).decide(); err != nil || !run {
			t.Errorf("%s must not require the gcp-only account, got run=%v err=%v", p, run, err)
		}
	}

	env[envKeylessDBGCPAppSA] = "alethia-e2e-appdb"
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("gcp").decide(); err == nil || !strings.Contains(err.Error(), "full service-account email") {
		t.Fatalf("a bare account id must be refused before spend, got %v", err)
	}

	env[envKeylessDBGCPAppSA] = "alethia-e2e-appdb@proj.iam.gserviceaccount.com"
	keylessTestEnv(t, env)
	if run, _, err := keylessDBFromEnv("gcp").decide(); err != nil || !run {
		t.Fatalf("a well-formed adopted account must run, got run=%v err=%v", run, err)
	}
}

// TestApplyToSnapshot_GCPAdoptsTheAppAccount: the account reaches tofu through the DATABASE's
// provider_config, merged into what an overlaid max-config entry already carries; another cloud's
// snapshot gets no such key; and a different account already present is refused, not overwritten.
func TestApplyToSnapshot_GCPAdoptsTheAppAccount(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	c := keylessDBFromEnv("gcp")
	snap := map[string]any{"databases": []any{map[string]any{
		"name": "maindb", "provider_config": map[string]any{"cloud_sql_tier_override": "x"},
	}}}
	if err := c.applyToSnapshot(snap); err != nil {
		t.Fatalf("applyToSnapshot: %v", err)
	}
	db := snap["databases"].([]any)[0].(map[string]any)
	pc, _ := db["provider_config"].(map[string]any)
	if pc[keylessGCPAppSAKey] != c.gcpAppSA || pc["cloud_sql_tier_override"] != "x" {
		t.Fatalf("provider_config = %v, want %s merged in beside the existing key", pc, keylessGCPAppSAKey)
	}

	aws := map[string]any{}
	if err := keylessDBFromEnv("aws").applyToSnapshot(aws); err != nil {
		t.Fatalf("aws applyToSnapshot: %v", err)
	}
	if _, has := aws["databases"].([]any)[0].(map[string]any)["provider_config"]; has {
		t.Error("the gcp adoption key must not reach another cloud's snapshot")
	}

	conflict := map[string]any{"databases": []any{map[string]any{
		"name": "maindb", "provider_config": map[string]any{keylessGCPAppSAKey: "someone-else@p.iam.gserviceaccount.com"},
	}}}
	if err := c.applyToSnapshot(conflict); err == nil {
		t.Fatal("a different adopted account already on the entry must be refused, not replaced")
	}
}

// TestKeylessGCPAppSAKeyIsATemplateVariable: the key the harness writes is one the gcp template
// DECLARES, and the template validates it with the same pattern decide() checks before spend. A
// renamed variable would otherwise be an undeclared tfvar the run discovers at plan.
func TestKeylessGCPAppSAKeyIsATemplateVariable(t *testing.T) {
	path := filepath.Join(e2ePackageDir(t), "..", "..", "infra", "templates", "project", "gcp", "variables.tf")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	tf := string(raw)
	decl := `variable "` + keylessGCPAppSAKey + `" {`
	start := strings.Index(tf, decl)
	if start < 0 {
		t.Fatalf("%s declares no %s", path, decl)
	}
	block := tf[start+len(decl):]
	if next := strings.Index(block, "\nvariable \""); next >= 0 {
		block = block[:next]
	}
	m := regexp.MustCompile(`can\(regex\("((?:[^"\\]|\\.)*)"`).FindStringSubmatch(block)
	if m == nil {
		t.Fatalf("no can(regex(\"…\")) validation in the %s block", keylessGCPAppSAKey)
	}
	if tmpl := strings.ReplaceAll(m[1], `\\`, `\`); tmpl != gcpSAEmail.String() {
		t.Fatalf("gcpSAEmail = %q but the template validates %s with %q", gcpSAEmail.String(), keylessGCPAppSAKey, tmpl)
	}
}

// TestKeylessAppsRepoRefusal: a repo whose ROOT holds YAML is bring-your-own to the product, which then
// renders nothing keyless — the shared e2e apps repo's root configmap.yaml did exactly that to gcp and
// azure. YAML only below the root, or none, is a repo the product writes into.
func TestKeylessAppsRepoRefusal(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "configmap.yaml"), []byte("kind: ConfigMap\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := keylessAppsRepoRefusal(root, "https://github.com/acme/apps"); err == nil || !strings.Contains(err.Error(), "bring-your-own") {
		t.Fatalf("a root YAML must be refused as bring-your-own, got %v", err)
	}

	nested := t.TempDir()
	if err := os.MkdirAll(filepath.Join(nested, "charts"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "charts", "values.yaml"), []byte("a: 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "README.md"), []byte("x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := keylessAppsRepoRefusal(nested, "https://github.com/acme/apps"); err != nil {
		t.Fatalf("YAML only below the root is a repo the product writes into, got %v", err)
	}
	if err := keylessAppsRepoRefusal(t.TempDir(), "https://github.com/acme/apps"); err != nil {
		t.Fatalf("an empty repo must pass, got %v", err)
	}
}

// TestKeylessLane_DelegatesToTheProductTable is the anti-drift assertion. The lane must not know
// which clouds honour keyless — it must ASK. If this test ever needs updating because a cell opened
// or closed, the delegation has been replaced by a copy.
func TestKeylessLane_DelegatesToTheProductTable(t *testing.T) {
	for _, provider := range []string{"aws", "gcp", "azure", "alibaba", "hetzner"} {
		for _, engine := range []string{keylessEnginePostgres, keylessEngineMySQL} {
			state, reason, err := manifests.KeylessCell(provider, engine)
			if err != nil {
				t.Fatalf("the product table refuses %s × %s: %v", provider, engine, err)
			}
			ok, blocked := keylessLane(provider, engine)
			if want := state == manifests.KeylessCellLive; ok != want {
				t.Errorf("%s × %s: lane provable=%v but the product cell is %q", provider, engine, ok, state)
			}
			if ok {
				continue
			}
			// A blocked cell must carry the CELL's own sentence — the same string the canvas shows on
			// the disabled toggle. A lane that paraphrased would give two answers to one question.
			if !strings.Contains(blocked, reason) {
				t.Errorf("%s × %s blocked reason %q does not carry the cell's reason %q", provider, engine, blocked, reason)
			}
		}
	}
}

// TestKeylessLane_UnknownCellIsBlocked: fail-closed on a cloud or engine the product does not know,
// rather than treating an unrecognised cell as provable.
func TestKeylessLane_UnknownCellIsBlocked(t *testing.T) {
	if ok, blocked := keylessLane("nimbus", keylessEnginePostgres); ok || blocked == "" {
		t.Errorf("an unknown provider must be blocked with a reason, got ok=%v reason=%q", ok, blocked)
	}
	if ok, blocked := keylessLane("aws", "cockroach"); ok || blocked == "" {
		t.Errorf("an unknown engine must be blocked with a reason, got ok=%v reason=%q", ok, blocked)
	}
}

// TestKeylessDecide_OffIsSilent: the base T2 proof is untouched unless a maintainer opts in.
func TestKeylessDecide_OffIsSilent(t *testing.T) {
	run, blocked, err := keylessDBFromEnv("aws").decide()
	if run || blocked != "" || err != nil {
		t.Errorf("unrequested scenario must be a silent no-op, got run=%v blocked=%q err=%v", run, blocked, err)
	}
}

// TestKeylessDecide_ExcludedCloudSkipsWithTheReason: enabling the scenario on hetzner is not an
// error — it is a documented exclusion, and the run half logs the sentence rather than failing a
// nightly leg for a cell the product deliberately does not serve.
func TestKeylessDecide_ExcludedCloudSkipsWithTheReason(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	run, blocked, err := keylessDBFromEnv("hetzner").decide()
	if err != nil {
		t.Fatalf("an excluded cloud must skip, not error: %v", err)
	}
	if run {
		t.Fatal("hetzner is an excluded cell — the scenario must not run")
	}
	if !strings.Contains(blocked, "CloudNativePG") {
		t.Errorf("the skip reason should be the product's own exclusion prose, got %q", blocked)
	}
}

// TestKeylessDecide_MissingConfigFailsBeforeSpend: a partial MySQL configuration is a LOUD error
// naming every missing key, raised before anything provisions. The alternative — discovering a
// missing instance class when `tofu apply` rejects it — costs minutes and money per leg. MySQL has no
// per-cloud default (keylessPostgresDefaults is Postgres-only), so the refusal is still reachable.
func TestKeylessDecide_MissingConfigFailsBeforeSpend(t *testing.T) {
	for _, missing := range []string{envKeylessDBVersion, envKeylessDBClass} {
		env := fullyConfigured()
		env[envKeylessDBEngine] = keylessEngineMySQL
		env[missing] = ""
		keylessTestEnv(t, env)
		_, _, err := keylessDBFromEnv("aws").decide()
		if err == nil {
			t.Fatalf("unset %s must fail the scenario", missing)
		}
		if !strings.Contains(err.Error(), missing) {
			t.Errorf("the error must name %s, got %v", missing, err)
		}
	}
}

// TestKeylessDecide_PostgresDefaultsPerCloud: the `keyless_db: postgres` dispatch input runs with no
// version or class variable at all — that is what lets the proof ride a floor night — and each managed
// cloud gets a value in ITS OWN grammar. The per-cloud values are asserted by source, not restated:
// gcp/azure must be max-config's shape, aws the provisioner's own Aurora default on the template's
// serverless class (the floor's cost ceiling would price max-config's provisioned r6g.large).
func TestKeylessDecide_PostgresDefaultsPerCloud(t *testing.T) {
	for _, provider := range []string{"aws", "gcp", "azure"} {
		t.Run(provider, func(t *testing.T) {
			env := fullyConfigured()
			env[envKeylessDBVersion] = ""
			env[envKeylessDBClass] = ""
			keylessTestEnv(t, env)
			c := keylessDBFromEnv(provider)
			run, blocked, err := c.decide()
			if err != nil || !run || blocked != "" {
				t.Fatalf("postgres with no version/class vars must run on %s, got run=%v blocked=%q err=%v", provider, run, blocked, err)
			}
			if !c.defaulted {
				t.Error("a defaulted shape must be flagged so the run log names it")
			}
			wantV, wantC := maxConfigPostgresShape(provider)
			if provider == "aws" {
				wantV, wantC = cloud.DefaultAuroraPostgresVersion, "db.serverless"
			}
			if c.engineVersion != wantV || c.instanceClass != wantC {
				t.Errorf("%s default = (%q, %q), want (%q, %q)", provider, c.engineVersion, c.instanceClass, wantV, wantC)
			}
		})
	}
}

// TestKeylessDecide_VariablesBeatThePostgresDefault: a variable a maintainer set is never overridden
// by the default, and a per-cloud sibling still wins over the base name.
func TestKeylessDecide_VariablesBeatThePostgresDefault(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBClass] = ""
	env[envKeylessDBVersion+"_GCP"] = "17"
	keylessTestEnv(t, env)
	c := keylessDBFromEnv("gcp")
	if c.engineVersion != "17" {
		t.Errorf("the per-cloud version variable must win, got %q", c.engineVersion)
	}
	if _, wantC := maxConfigPostgresShape("gcp"); c.instanceClass != wantC {
		t.Errorf("only the UNSET field defaults: class = %q, want %q", c.instanceClass, wantC)
	}
}

// TestKeylessDecide_RequiresTheGitToken is the precondition nobody would guess. The workload AND its
// bootstrap Job reach the cluster only through the scenario's own apps repo, which the product clones
// and pushes — and the harness resets — with the control plane's git token. The A0.6 apps repo is NOT
// required any more: keyless brings its own (keylessAppsRepoFor).
func TestKeylessDecide_RequiresTheGitToken(t *testing.T) {
	env := fullyConfigured()
	env[envArgoGitToken] = ""
	keylessTestEnv(t, env)
	_, _, err := keylessDBFromEnv("aws").decide()
	if err == nil || !strings.Contains(err.Error(), envArgoGitToken) {
		t.Fatalf("unset %s must fail the scenario naming it, got %v", envArgoGitToken, err)
	}

	env = fullyConfigured()
	env[envArgoAppsRepo] = ""
	keylessTestEnv(t, env)
	if run, _, err := keylessDBFromEnv("aws").decide(); err != nil || !run {
		t.Fatalf("the A0.6 apps repo must not be required — keyless brings its own; got run=%v err=%v", run, err)
	}
}

// TestKeylessDecide_RejectsAnUnknownEngine: the engine is half the cell key; a typo must not resolve
// into the other engine's wiring.
func TestKeylessDecide_RejectsAnUnknownEngine(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBEngine] = "postgres-ish"
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("aws").decide(); err == nil {
		t.Fatal("an unknown engine must be rejected")
	}
}

// TestKeylessDecide_RejectsAForeignNamespace: the per-cloud templates pin the workload-identity
// subject to `default`, so a pod anywhere else cannot federate an identity at all. Caught at
// configuration time rather than as an unexplained authentication failure in the cluster.
func TestKeylessDecide_RejectsAForeignNamespace(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessDBNamespace] = "team-a"
	keylessTestEnv(t, env)
	_, _, err := keylessDBFromEnv("aws").decide()
	if err == nil || !strings.Contains(err.Error(), "workload-identity subject") {
		t.Fatalf("a foreign namespace must be refused with the reason, got %v", err)
	}
}

// TestKeylessDecide_HappyPath: a fully-configured live cell runs.
func TestKeylessDecide_HappyPath(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	run, blocked, err := keylessDBFromEnv("aws").decide()
	if err != nil || !run || blocked != "" {
		t.Fatalf("a configured live cell must run, got run=%v blocked=%q err=%v", run, blocked, err)
	}
}

// TestKeylessPortMatchesEngine pins the wire ports the snapshot carries. A MySQL database that
// inherited 5432 would fail to connect with an error pointing nowhere near the cause.
func TestKeylessPortMatchesEngine(t *testing.T) {
	if got := keylessEnginePort(keylessEnginePostgres); got != 5432 {
		t.Errorf("postgres port = %d, want 5432", got)
	}
	if got := keylessEnginePort(keylessEngineMySQL); got != 3306 {
		t.Errorf("mysql port = %d, want 3306", got)
	}
}

// TestApplyToSnapshot_CreatesTheDatabaseAndService covers the green-floor run: no databases yet, so
// the scenario supplies one and the service that binds it.
func TestApplyToSnapshot_CreatesTheDatabaseAndService(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	c := keylessDBFromEnv("aws")
	snap := map[string]any{}
	c.applyToSnapshot(snap)

	dbs := snapshotListOrNil(snap, "databases")
	if len(dbs) != 1 {
		t.Fatalf("expected exactly one database, got %v", dbs)
	}
	db := dbs[0].(map[string]any)
	if db["iam_auth"] != true {
		t.Error("the database must be marked iam_auth — the scenario has no subject otherwise")
	}
	if db["engine_family"] != keylessEnginePostgres || db["engine_version"] != "16" || db["instance_class"] != "db.r6g.large" {
		t.Errorf("engine trio not applied: %+v", db)
	}
	svcs := snapshotListOrNil(snap, "services")
	if len(svcs) != 1 {
		t.Fatalf("expected one service, got %v", svcs)
	}
	svc := svcs[0].(map[string]any)
	binding := svc["bindings"].([]any)[0].(map[string]any)
	if target := binding["target"].(map[string]any)["name"]; target != db["name"] {
		t.Errorf("the binding targets %v but the database is %v", target, db["name"])
	}
	// The password facet must be REQUESTED, so that asserting the pod has none means something.
	var sawPassword bool
	for _, inj := range binding["inject"].([]any) {
		if inj.(map[string]any)["from"] == "password" {
			sawPassword = true
		}
	}
	if !sawPassword {
		t.Error("the binding must ask for `password` — a pod with no password env proves nothing if nothing asked for one")
	}
}

// TestApplyToSnapshot_OverlaysDatabaseZero is the max-config composition case, and it guards a bug
// that would still look green: the AWS template reads only databases[0], so APPENDING a second
// database would provision nothing while the binding's endpoint resolved from the single per-cloud
// output — proving something about the FIRST database instead.
func TestApplyToSnapshot_OverlaysDatabaseZero(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	c := keylessDBFromEnv("aws")
	snap := map[string]any{
		"databases": []any{map[string]any{
			"name":                  "appdb",
			"engine_family":         "postgres",
			"engine_version":        "16.6",
			"backup_retention_days": 7,
		}},
	}
	c.applyToSnapshot(snap)

	dbs := snapshotListOrNil(snap, "databases")
	if len(dbs) != 1 {
		t.Fatalf("the scenario must OVERLAY databases[0], not append: %v", dbs)
	}
	db := dbs[0].(map[string]any)
	if db["name"] != "appdb" {
		t.Errorf("the existing database's name must survive, got %v", db["name"])
	}
	if db["backup_retention_days"] != 7 {
		t.Error("max-config's other knobs must survive the overlay — the two dimensions compose")
	}
	if db["iam_auth"] != true || db["engine_version"] != "16" {
		t.Errorf("the scenario's own fields must win: %+v", db)
	}
	// The binding must follow the overlaid name, not the scenario's default.
	svc := snapshotListOrNil(snap, "services")[0].(map[string]any)
	binding := svc["bindings"].([]any)[0].(map[string]any)
	if got := binding["target"].(map[string]any)["name"]; got != "appdb" {
		t.Errorf("the binding targets %v, but the overlaid database is appdb", got)
	}
	if got := c.snapshotDBName(snap); got != "appdb" {
		t.Errorf("snapshotDBName = %q, want the overlaid name", got)
	}
}

// TestApplyToSnapshot_AppendsServices is the #1268 trap, restated: MaxConfigSnapshot assigns whole
// snapshot keys, so a layer that ASSIGNED `services` would silently drop a full-bar run's own
// surface and still report green.
func TestApplyToSnapshot_AppendsServices(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	c := keylessDBFromEnv("aws")
	snap := map[string]any{"services": []any{map[string]any{"name": "xacct-probe"}}}
	c.applyToSnapshot(snap)
	svcs := snapshotListOrNil(snap, "services")
	if len(svcs) != 2 {
		t.Fatalf("the scenario must APPEND to services, got %v", svcs)
	}
	if svcs[0].(map[string]any)["name"] != "xacct-probe" {
		t.Error("an existing service was clobbered")
	}
}

// TestKeylessDecisionFor_MissingIsDistinctFromFailedClosed. These two outcomes send an operator to
// completely different places — "the render never considered the binding" versus "it considered it
// and refused" — so the lookup must not collapse them into one.
func TestKeylessDecisionFor_MissingIsDistinctFromFailedClosed(t *testing.T) {
	_, found, err := keylessDecisionFor([]byte(`{"infra_services":[]}`), "api", "orders-db")
	if err != nil {
		t.Fatal(err)
	}
	if found {
		t.Error("no keyless_bindings key must read as NOT FOUND, never as a decision")
	}

	meta := []byte(`{"keyless_bindings":[
		{"service":"other","target_kind":"database","target_name":"other-db","engine":"mysql","status":"wired","reason":"x"},
		{"service":"api","target_kind":"database","target_name":"orders-db","engine":"postgres","status":"failed_closed","reason":"Unavailable on Hetzner."}
	]}`)
	rec, found, err := keylessDecisionFor(meta, "api", "orders-db")
	if err != nil || !found {
		t.Fatalf("the matching decision was not found: found=%v err=%v", found, err)
	}
	if rec.Status != "failed_closed" || !strings.Contains(rec.Reason, "Hetzner") {
		t.Errorf("wrong decision matched: %+v", rec)
	}
}

// TestParseJobOutcome covers the three states the bootstrap Job can be in. "Neither" must keep the
// caller polling — treating an unwritten status as failure would fail every run at second zero.
func TestParseJobOutcome(t *testing.T) {
	running, err := parseJobOutcome([]byte(`{"status":{}}`))
	if err != nil || running.Succeeded || running.Failed {
		t.Errorf("an empty status is still running, got %+v (%v)", running, err)
	}
	done, err := parseJobOutcome([]byte(`{"status":{"succeeded":1,"conditions":[{"type":"Complete","status":"True","reason":"done"}]}}`))
	if err != nil || !done.Succeeded {
		t.Errorf("a Complete Job must read as succeeded, got %+v (%v)", done, err)
	}
	failed, err := parseJobOutcome([]byte(`{"status":{"failed":1,"conditions":[{"type":"Failed","status":"True","reason":"BackoffLimitExceeded","message":"PAM authentication failed"}]}}`))
	if err != nil || !failed.Failed || failed.Succeeded {
		t.Errorf("a Failed Job must read as failed and NOT succeeded, got %+v (%v)", failed, err)
	}
	// The message is the diagnosis — the bootstrap Job is where a real cloud trust error finally
	// speaks, and a verdict without it would send someone to read logs by hand.
	if !strings.Contains(failed.Detail, "PAM authentication failed") {
		t.Errorf("the failure detail must carry the cloud's message, got %q", failed.Detail)
	}
}

// TestDeploymentAvailable covers the rendered workload's readiness.
func TestDeploymentAvailable(t *testing.T) {
	if _, ok, err := deploymentAvailable([]byte(`{"status":{"conditions":[{"type":"Available","status":"True"}]}}`)); err != nil || !ok {
		t.Errorf("Available=True must read ready, got ok=%v err=%v", ok, err)
	}
	if _, ok, _ := deploymentAvailable([]byte(`{"status":{"conditions":[{"type":"Available","status":"False","reason":"MinimumReplicasUnavailable"}]}}`)); ok {
		t.Error("Available=False must not read ready")
	}
	if _, ok, _ := deploymentAvailable([]byte(`{"status":{}}`)); ok {
		t.Error("an unreconciled Deployment must not read ready")
	}
}

// deployWithPassword is a rendered pod that took the PASSWORD path — the exact regression this
// scenario exists to catch, since it renders and deploys perfectly well.
const deployWithPassword = `{"spec":{"template":{"spec":{"serviceAccountName":"default","containers":[
	{"name":"api","env":[
		{"name":"DATABASE_HOST","value":"db.abc.rds.amazonaws.com"},
		{"name":"DATABASE_PASSWORD","valueFrom":{"secretKeyRef":{"name":"api-secret-orders-db","key":"password"}}}]}]}}}}`

// deployKeyless is the keyless render: a proxy sidecar, loopback endpoint, no Secret anywhere.
const deployKeyless = `{"spec":{"template":{"spec":{"serviceAccountName":"alethia-app","containers":[
	{"name":"api","env":[
		{"name":"DATABASE_HOST","value":"127.0.0.1"},
		{"name":"DATABASE_PORT","value":"5432"},
		{"name":"DATABASE_USER","value":"alethia_app"}]},
	{"name":"db-authproxy","env":[]}]}}}}`

// TestPodTemplate_NoPasswordMaterial is the POSITIVE shape of keyless, asserted on the object the
// cluster holds. Absence of an error is not evidence; a pod with no Secret reference is.
func TestPodTemplate_NoPasswordMaterial(t *testing.T) {
	bad, err := parsePodTemplate([]byte(deployWithPassword))
	if err != nil {
		t.Fatal(err)
	}
	problems := bad.assertNoPasswordMaterial()
	if len(problems) == 0 {
		t.Fatal("a secretKeyRef'd DATABASE_PASSWORD must be reported — that IS the password path")
	}
	if !strings.Contains(problems[0], "api-secret-orders-db") {
		t.Errorf("the report must name the Secret, got %q", problems[0])
	}

	good, err := parsePodTemplate([]byte(deployKeyless))
	if err != nil {
		t.Fatal(err)
	}
	if problems := good.assertNoPasswordMaterial(); len(problems) != 0 {
		t.Errorf("the keyless render must be clean, got %v", problems)
	}
	if !good.hasContainer(keylessSidecarName) {
		t.Error("the proxy sidecar must be found by name")
	}
	if good.ServiceAccount != "alethia-app" {
		t.Errorf("the pod must run as the workload-identity KSA, got %q", good.ServiceAccount)
	}
	if host, ok := good.appEndpointEnv("api"); !ok || host != "127.0.0.1" {
		t.Errorf("a keyless app's endpoint must be the loopback proxy, got %q (found=%v)", host, ok)
	}
}

// TestKeylessProbeSQL_PerEngine: the probe writes and reads back, on both dialects.
func TestKeylessProbeSQL_PerEngine(t *testing.T) {
	pg := keylessProbeSQL(keylessEnginePostgres, "alethia_e2e_canary", "abc123")
	if !strings.Contains(pg, "ON CONFLICT") || !strings.Contains(pg, "SELECT v FROM") {
		t.Errorf("the postgres probe must upsert then read back, got %q", pg)
	}
	my := keylessProbeSQL(keylessEngineMySQL, "alethia_e2e_canary", "abc123")
	if !strings.Contains(my, "REPLACE INTO") || strings.Contains(my, "ON CONFLICT") {
		t.Errorf("the mysql probe must use the mysql dialect, got %q", my)
	}
}

// TestKeylessClientArgv_NeverPassesAPassword. There is no password to pass — the proxy authenticates
// upstream — and a client invocation that carried one would quietly turn this into a password test.
func TestKeylessClientArgv_NeverPassesAPassword(t *testing.T) {
	for _, engine := range []string{keylessEnginePostgres, keylessEngineMySQL} {
		argv := keylessClientArgv(engine, "alethia_app", "keylessdb", keylessEnginePort(engine), "SELECT 1;")
		joined := strings.Join(argv, " ")
		for _, forbidden := range []string{"--password=", "-p", "PGPASSWORD", "MYSQL_PWD"} {
			for _, arg := range argv {
				// `-p` is checked as a whole argument: `--protocol=TCP` contains it as a substring, and
				// a substring match would make this assertion permanently and silently true.
				if arg == forbidden || (strings.HasSuffix(forbidden, "=") && strings.HasPrefix(arg, forbidden)) {
					t.Errorf("%s client argv carries a password (%q): %q", engine, forbidden, joined)
				}
			}
		}
		if !strings.Contains(joined, "127.0.0.1") {
			t.Errorf("%s client must connect to the local proxy, got %q", engine, joined)
		}
	}
}

// TestParseProbeValue: the canary is the last row, and an empty result is an ERROR. Comparing an
// empty string against a digest would be a check that can never explain itself.
func TestParseProbeValue(t *testing.T) {
	v, err := parseProbeValue("CREATE TABLE\nINSERT 0 1\ndeadbeef\n")
	if err != nil || v != "deadbeef" {
		t.Errorf("got %q (%v), want the canary row", v, err)
	}
	if _, err := parseProbeValue("CREATE TABLE\n\n"); err == nil {
		t.Error("a query that returned no row must be an error — an empty success proves nothing")
	}
}

// TestKeylessSummary_CarriesNoSecrets: the proof bundle records verdicts, never the canary.
func TestKeylessSummary_CarriesNoSecrets(t *testing.T) {
	b, err := keylessSummaryJSON(keylessSummary{
		Provider: "aws", Engine: "postgres", Database: "keylessdb",
		DwellSeconds: int(keylessDefaultDwell / time.Second), Verdict: "PASS",
	})
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if !strings.Contains(s, `"feature": "keyless-db-auth"`) {
		t.Errorf("the summary must identify the feature, got %s", s)
	}
	if !strings.Contains(s, `"rotation_dwell_seconds": 960`) {
		t.Errorf("the dwell must be recorded so a run cannot claim a proof it did not perform, got %s", s)
	}
}

// readAzureDBModule reads the COMMITTED azure-db module, resolved from this file's own location
// (test/e2e/<file> ⇒ ../.. is the repository root).
func readAzureDBModule(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	path := filepath.Join(filepath.Dir(thisFile), "..", "..", filepath.FromSlash(azureDBModulePath))
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(b)
}

// TestAzureMySQLPublicNetworkAccessDisabled pins #1450's offline half: the azure-db module STATES
// that both servers are private — MySQL as `public_network_access = "Disabled"`, PostgreSQL as
// `public_network_access_enabled = false` — at the top level of each server block, next to a
// delegated subnet. Before #1450 the MySQL server set nothing and relied on the delegated subnet.
func TestAzureMySQLPublicNetworkAccessDisabled(t *testing.T) {
	if problems := azureDBPrivacyProblems(readAzureDBModule(t)); len(problems) > 0 {
		t.Fatalf("the azure-db module does not state that its servers are private:\n  %s", strings.Join(problems, "\n  "))
	}
}

// TestAzureDBPrivacyCoversEveryServer: every `*_flexible_server` resource TYPE the module declares
// is one azureDBPrivacyAttrs names. Without this, a third engine added to the module would be
// checked by nothing, and the test above would stay green about the two it knows.
func TestAzureDBPrivacyCoversEveryServer(t *testing.T) {
	src := readAzureDBModule(t)
	known := map[string]bool{}
	for _, p := range azureDBPrivacyAttrs {
		known[p.resourceType] = true
	}
	found := regexp.MustCompile(`(?m)^resource[ \t]+"(azurerm_[a-z0-9_]+_flexible_server)"`).FindAllStringSubmatch(src, -1)
	if len(found) == 0 {
		t.Fatalf("found no *_flexible_server resource in %s — the matcher no longer sees the module's servers", azureDBModulePath)
	}
	for _, m := range found {
		if !known[m[1]] {
			t.Errorf("%s declares %s, which azureDBPrivacyAttrs does not pin — add its public-access attribute", azureDBModulePath, m[1])
		}
	}
}

// azureDBFixture renders a two-server module whose MySQL body is the argument, so each mutation below
// changes exactly one thing. The PostgreSQL half is fixed and correct.
func azureDBFixture(mysqlBody string) string {
	return `resource "azurerm_postgresql_flexible_server" "this" {
  delegated_subnet_id           = var.subnet_id
  public_network_access_enabled = false
}

resource "azurerm_mysql_flexible_server" "this" {
  delegated_subnet_id = var.subnet_id
` + mysqlBody + `
}
`
}

// TestAzureDBPrivacyProblems_Mutations: each way the MySQL server can fail to state its privacy is
// reported, and the correct shape is not. The mutations are the ones a text reader gets wrong most
// easily — the attribute in a comment, in a string, only under a dynamic block, or spelled with
// PostgreSQL's `_enabled` suffix.
func TestAzureDBPrivacyProblems_Mutations(t *testing.T) {
	if p := azureDBPrivacyProblems(azureDBFixture(`  public_network_access = "Disabled"`)); len(p) > 0 {
		t.Fatalf("the correct shape must pass, got %v", p)
	}
	cases := map[string]string{
		"absent":                 ``,
		"enabled":                `  public_network_access = "Enabled"`,
		"unquoted":               `  public_network_access = var.public_access`,
		"postgres spelling":      `  public_network_access_enabled = false`,
		"only in a # comment":    `  # public_network_access = "Disabled"`,
		"only in a // comment":   `  // public_network_access = "Disabled"`,
		"only in a /* comment":   "  /*\n  public_network_access = \"Disabled\"\n  */",
		"only in a string":       `  tags = { note = "public_network_access = \"Disabled\"" }`,
		"only in an interp":      `  name = "${join("", ["public_network_access = x"])}"`,
		"only in a dynamic":      "  dynamic \"x\" {\n    content {\n      public_network_access = \"Disabled\"\n    }\n  }",
		"assigned twice":         "  public_network_access = \"Disabled\"\n  public_network_access = \"Disabled\"",
		"trailing comment lying": `  public_network_access = "Enabled" # "Disabled"`,
	}
	for name, body := range cases {
		if p := azureDBPrivacyProblems(azureDBFixture(body)); len(p) == 0 {
			t.Errorf("%s: reported no problem for a MySQL server that does not state it is private:\n%s", name, azureDBFixture(body))
		}
	}
}

// TestAzureDBPrivacyProblems_StructuralRefusals: a missing, duplicated or unreadable server is a
// problem of its own, never a silent pass — "found no block" must not read as "nothing to fix".
func TestAzureDBPrivacyProblems_StructuralRefusals(t *testing.T) {
	good := azureDBFixture(`  public_network_access = "Disabled"`)
	cases := map[string]string{
		"no mysql server":       strings.Replace(good, `resource "azurerm_mysql_flexible_server"`, `resource "azurerm_mysql_flexible_database"`, 1),
		"header only commented": strings.Replace(good, `resource "azurerm_mysql_flexible_server"`, `# resource "azurerm_mysql_flexible_server" "x" {}`+"\n"+`resource "azurerm_mysql_flexible_database"`, 1),
		"two mysql servers":     good + azureDBFixture(`  public_network_access = "Disabled"`),
		"no delegated subnet":   strings.Replace(good, "resource \"azurerm_mysql_flexible_server\" \"this\" {\n  delegated_subnet_id = var.subnet_id\n", "resource \"azurerm_mysql_flexible_server\" \"this\" {\n", 1),
		"heredoc":               good + "locals {\n  x = <<EOT\n}\nEOT\n}\n",
		"unterminated block":    strings.TrimSuffix(strings.TrimSpace(good), "}"),
		"unterminated comment":  good + "/* never closed",
		"unterminated string":   good + `x = "never closed`,
	}
	for name, src := range cases {
		if p := azureDBPrivacyProblems(src); len(p) == 0 {
			t.Errorf("%s: reported no problem:\n%s", name, src)
		}
	}
}

// TestHCLResourceTopLevelAttrs_ValuesAndNesting pins the reader's two load-bearing behaviours
// directly: a value is read up to (not including) a trailing comment, and an attribute one block down
// is not top-level.
func TestHCLResourceTopLevelAttrs_ValuesAndNesting(t *testing.T) {
	src := "resource \"t\" \"a\" {\n  x = \"v\" # note {\n  storage {\n    y = 1\n  }\n  z = \"${a[\"}\"]}\"\n}\n"
	attrs, blocks, err := hclResourceTopLevelAttrs(src, "t")
	if err != nil || blocks != 1 {
		t.Fatalf("blocks=%d err=%v, want 1 block and no error", blocks, err)
	}
	if got := attrs["x"]; len(got) != 1 || got[0] != `"v"` {
		t.Errorf("x = %v, want [\"v\"] — the trailing comment (and its brace) must not be read as the value", got)
	}
	if _, ok := attrs["y"]; ok {
		t.Error("y sits inside a nested block and must not be reported as top-level")
	}
	if got := attrs["z"]; len(got) != 1 {
		t.Errorf("z = %v — a brace inside an interpolated string must not end the block early", got)
	}
}

// TestKeylessDefaultedNote: the run log says when the bought shape came from the default rather than
// a variable, and says nothing extra when a variable chose it.
func TestKeylessDefaultedNote(t *testing.T) {
	if got := keylessDefaultedNote(true); !strings.Contains(got, "no variable set it") {
		t.Errorf("a defaulted shape must be named as such, got %q", got)
	}
	if got := keylessDefaultedNote(false); got != "" {
		t.Errorf("a variable-chosen shape needs no note, got %q", got)
	}
}

// TestKeylessAppsRepoFor: one repo per cloud under a fixed name pattern, so parallel clouds never share
// (and so never reset each other's live manifests); the single prefix override moves all three.
func TestKeylessAppsRepoFor(t *testing.T) {
	t.Setenv(envKeylessAppsRepoPrefix, "")
	for _, p := range []string{"aws", "gcp", "azure"} {
		if got, want := keylessAppsRepoFor(p), keylessAppsRepoPrefixDefault+"-"+p; got != want {
			t.Errorf("keylessAppsRepoFor(%s) = %q, want %q", p, got, want)
		}
	}
	if keylessAppsRepoFor("aws") == keylessAppsRepoFor("gcp") {
		t.Fatal("two clouds must never share a keyless apps repo")
	}
	t.Setenv(envKeylessAppsRepoPrefix, "https://github.com/fork/my-keyless-apps/")
	if got := keylessAppsRepoFor("GCP"); got != "https://github.com/fork/my-keyless-apps-gcp" {
		t.Errorf("prefix override = %q", got)
	}
}

// TestKeylessAppsRepoSafeToReset: the reset force-pushes, so it must refuse the shared A0.6 repo by
// NAME and by CONFIGURATION, and refuse a repo whose name does not say it is keyless's, per cloud.
func TestKeylessAppsRepoSafeToReset(t *testing.T) {
	t.Setenv(envArgoAppsRepo, "")
	t.Setenv(envArgoAppsRepo+"_GCP", "")
	for _, tc := range []struct {
		url, provider string
		ok            bool
	}{
		{keylessAppsRepoPrefixDefault + "-aws", "aws", true},
		{keylessAppsRepoPrefixDefault + "-aws.git", "aws", true},
		{"https://github.com/alethialabs-io/alethia-e2e-apps", "aws", false},     // the A0.6 repo, by name
		{keylessAppsRepoPrefixDefault + "-gcp", "aws", false},                    // another cloud's repo
		{"https://github.com/alethialabs-io/alethia-e2e-apps-aws", "aws", false}, // not keyless's
	} {
		if err := keylessAppsRepoSafeToReset(tc.url, tc.provider); (err == nil) != tc.ok {
			t.Errorf("keylessAppsRepoSafeToReset(%q, %s) = %v, want ok=%v", tc.url, tc.provider, err, tc.ok)
		}
	}
	// By configuration: even a keyless-looking name is refused if the run's A0.6 repo IS that repo.
	t.Setenv(envArgoAppsRepo+"_GCP", keylessAppsRepoPrefixDefault+"-gcp.git")
	if err := keylessAppsRepoSafeToReset(keylessAppsRepoPrefixDefault+"-gcp", "gcp"); err == nil {
		t.Fatal("a repo configured as the A0.6 apps repo must never be reset")
	}
}

// TestKeylessDecide_RefusesAnUnsafeAppsRepoPrefix: a prefix override that would point the reset at a
// non-keyless repo is refused at configuration time, before anything is cloned or pushed.
func TestKeylessDecide_RefusesAnUnsafeAppsRepoPrefix(t *testing.T) {
	env := fullyConfigured()
	env[envKeylessAppsRepoPrefix] = "https://github.com/alethialabs-io/alethia-e2e-apps"
	keylessTestEnv(t, env)
	if _, _, err := keylessDBFromEnv("aws").decide(); err == nil || !strings.Contains(err.Error(), "refusing to reset") {
		t.Fatalf("an unsafe prefix must be refused before spend, got %v", err)
	}
}

// TestApplyToSnapshot_TakesTheAppsDestination: the keyless layer owns the apps-destination slot when it
// rides — replacing an A0.6 repo written before it, keeping every other `repositories` key.
func TestApplyToSnapshot_TakesTheAppsDestination(t *testing.T) {
	keylessTestEnv(t, fullyConfigured())
	c := keylessDBFromEnv("azure")
	snap := map[string]any{"repositories": map[string]any{"apps_destination_repo": "https://github.com/acme/apps", "other": "kept"}}
	if err := c.applyToSnapshot(snap); err != nil {
		t.Fatal(err)
	}
	repos := snap["repositories"].(map[string]any)
	if repos["apps_destination_repo"] != c.appsRepo || repos["other"] != "kept" {
		t.Fatalf("repositories = %v, want apps_destination_repo=%s and other kept", repos, c.appsRepo)
	}
	fresh := map[string]any{}
	if err := c.applyToSnapshot(fresh); err != nil {
		t.Fatal(err)
	}
	if fresh["repositories"].(map[string]any)["apps_destination_repo"] != c.appsRepo {
		t.Fatal("with no A0.6 layer the keyless layer must still wire its apps repo")
	}
}

// TestKeylessAppsRepoReset_AgainstALocalRemote drives the real reset against a file:// remote named
// like the real one: a repo seeded the way the shared A0.6 repo is (a root ConfigMap, the state that
// broke gcp and azure) ends README-only on its DEFAULT branch — which is deliberately not `main` here,
// so a reset that assumed the branch name would leave the YAML the product then sees — and the fresh
// clone passes the product's own bring-your-own predicate.
func TestKeylessAppsRepoReset_AgainstALocalRemote(t *testing.T) {
	t.Setenv(envArgoAppsRepo, "")
	t.Setenv(envArgoAppsRepo+"_AWS", "")
	base := t.TempDir()
	remoteDir := filepath.Join(base, "alethia-e2e-keyless-apps-aws.git")
	trunk := plumbing.NewBranchReferenceName("trunk")
	if _, err := gogit.PlainInitWithOptions(remoteDir, &gogit.PlainInitOptions{Bare: true, InitOptions: gogit.InitOptions{DefaultBranch: trunk}}); err != nil {
		t.Fatal(err)
	}
	remoteURL := "file://" + remoteDir

	// Seed it with a root manifest, as the A0.6 repo is.
	seed := t.TempDir()
	r, err := gogit.PlainInitWithOptions(seed, &gogit.PlainInitOptions{InitOptions: gogit.InitOptions{DefaultBranch: trunk}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seed, "configmap.yaml"), []byte("kind: ConfigMap\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	wt, _ := r.Worktree()
	if _, err := wt.Add("configmap.yaml"); err != nil {
		t.Fatal(err)
	}
	sig := &object.Signature{Name: "t", Email: "t@example.com", When: time.Now()}
	if _, err := wt.Commit("seed", &gogit.CommitOptions{Author: sig, Committer: sig}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.CreateRemote(&gogitconfig.RemoteConfig{Name: "origin", URLs: []string{remoteURL}}); err != nil {
		t.Fatal(err)
	}
	if err := r.Push(&gogit.PushOptions{RemoteName: "origin"}); err != nil {
		t.Fatal(err)
	}

	if err := keylessAppsRepoReset(t.Context(), remoteURL, "aws", "tok"); err != nil {
		t.Fatalf("reset: %v", err)
	}

	after := t.TempDir()
	if _, err := gogit.PlainClone(after, false, &gogit.CloneOptions{URL: remoteURL}); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(after)
	var names []string
	for _, e := range entries {
		if e.Name() != ".git" {
			names = append(names, e.Name())
		}
	}
	if len(names) != 1 || names[0] != "README.md" {
		t.Fatalf("after the reset the default branch holds %v, want only README.md", names)
	}
	if err := keylessAppsRepoRefusal(after, remoteURL); err != nil {
		t.Fatalf("a reset repo must pass the product's predicate: %v", err)
	}

	// And it never runs against a repo it must not touch — refused before any network call.
	if err := keylessAppsRepoReset(t.Context(), "file://"+filepath.Join(base, "alethia-e2e-apps.git"), "aws", "tok"); err == nil {
		t.Fatal("the reset must refuse a non-keyless repo")
	}
}

// TestKeylessDebugContainerNameCannotCollideWithTheService pins the 2026-11-20 instrument failure:
// the probe's ephemeral container was named "keyless-probe", the service's own container name, and
// the API server rejected the duplicate. Every step's name must differ from the default service
// name and from each other.
func TestKeylessDebugContainerNameCannotCollideWithTheService(t *testing.T) {
	seen := map[string]bool{}
	// Two execs with the same step — the first query and the post-dwell query — must still differ.
	for i, tag := range []string{"probe", "dwell", "probe"} {
		name := keylessDebugContainerName(tag, int64(i+1))
		if name == "keyless-probe" || strings.HasPrefix(name, "keyless-") {
			t.Fatalf("debug container %q can collide with the product's own container names", name)
		}
		if len(name) > 63 {
			t.Fatalf("debug container %q exceeds the 63-character name limit", name)
		}
		if seen[name] {
			t.Fatalf("debug container %q repeats; a pod's ephemeral containers must be distinct", name)
		}
		seen[name] = true
	}
}

// TestKeylessClientErrorIsAFailureNotAValue pins the 2026-11-22 instrument fault: kubectl debug exits
// 0 when the client inside failed, so the refusal was compared as if it were the canary.
func TestKeylessClientErrorIsAFailureNotAValue(t *testing.T) {
	failures := []string{
		`psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  alethia db-authproxy could not authenticate upstream`,
		"ERROR:  permission denied for table alethia_e2e_keyless_canary",
		"ERROR 1045 (28000): alethia db-authproxy could not authenticate upstream",
	}
	for _, out := range failures {
		if _, failed := keylessClientError("NOTICE:  x\n" + out + "\n"); !failed {
			t.Errorf("not recognised as a client failure: %q", out)
		}
	}
	for _, out := range []string{"CREATE TABLE\nINSERT 0 1\n0123456789abcdef0123456789abcdef\n", "Query OK\nabc\n"} {
		if line, failed := keylessClientError(out); failed {
			t.Errorf("a normal result read as a failure (%q): %q", line, out)
		}
	}
}

// TestDeployedDBName: the probe connects to the database the environment CREATED, read from the
// deploy's outputs under the per-cloud key manifests uses for the bootstrap Job. Run 47325543554
// authenticated keylessly against Azure and was refused `database "keylessdb" does not exist`,
// because the Azure template names its database <project>_<environment>, not the binding's name.
func TestDeployedDBName(t *testing.T) {
	meta := []byte(`{"outputs":{"azure_db_name":"alethia_nl_47325543554_1","rds_database_name":"keylessdb","cloud_sql_database":"gdb"}}`)
	cases := []struct {
		name, provider string
		meta           []byte
		want           string
	}{
		{"azure reads azure_db_name", "azure", meta, "alethia_nl_47325543554_1"},
		{"aws reads rds_database_name", "aws", meta, "keylessdb"},
		{"gcp reads cloud_sql_database", "gcp", meta, "gdb"},
		{"a raw tofu-output entry is unwrapped", "azure", []byte(`{"outputs":{"azure_db_name":{"value":"x_y"}}}`), "x_y"},
		{"absent output falls back to empty", "azure", []byte(`{"outputs":{}}`), ""},
		{"no outputs object", "azure", []byte(`{"cluster_name":"c"}`), ""},
		{"not JSON", "azure", []byte(`nope`), ""},
		{"empty metadata", "azure", nil, ""},
		{"a cloud with no database output", "hetzner", meta, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := deployedDBName(tc.provider, tc.meta); got != tc.want {
				t.Fatalf("deployedDBName(%q) = %q, want %q", tc.provider, got, tc.want)
			}
		})
	}
}

// TestKeylessConnectName: the client opens the deployed database when one is known, and the
// binding's target name only when it is not. The decision lookup keeps the target name (dbName).
func TestKeylessConnectName(t *testing.T) {
	if got := keylessConnectDB("keylessdb", "alethia_prod"); got != "alethia_prod" {
		t.Fatalf("keylessConnectDB with a deployed name = %q, want alethia_prod", got)
	}
	if got := keylessConnectDB("keylessdb", ""); got != "keylessdb" {
		t.Fatalf("keylessConnectDB without a deployed name = %q, want keylessdb", got)
	}
}
