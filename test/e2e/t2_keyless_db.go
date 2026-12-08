// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Keyless database auth against a REAL cloud database (#1511) — the PURE half.
//
// This is the first e2e for keyless (#722) on any engine or cloud. Until it runs, keyless is proven
// only by golden unit tests: renderers that emit the right YAML. That gap is not theoretical — the
// original AWS/Azure wiring (a `db-token` file refresher in front of stock `bitnami/pgbouncer`,
// configured through PGB_* variables that image has never read) rendered perfectly and could not
// possibly have authenticated. It shipped, and nothing caught it, because no test ever opened a
// connection (#1500).
//
// So the claim this scenario makes is narrow and physical: a workload the PRODUCT rendered, holding
// no password anywhere in its pod spec, runs a query against a managed cloud database, and keeps
// working after the credential it never had would have expired.
//
// Everything here is deterministic and unit-tested without a cloud (t2_keyless_db_pure_test.go); the
// *_run_test.go sibling drives it against a real cluster under the e2e_t2 build tag.
package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	gogit "github.com/go-git/go-git/v5"
	gogitconfig "github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"
)

// Scenario env. Every per-cloud value also honours the "<base>_<PROVIDER>" override idiom
// (t2ArgoEnvForProvider), because the engine version and instance class that are valid on RDS are
// rejected by Cloud SQL and by Flexible Server — the same divergence maxconfig.go already carries.
const (
	envKeylessDB          = "ALETHIA_E2E_KEYLESS_DB"                // truthy ⇒ enable
	envKeylessDBEngine    = "ALETHIA_E2E_KEYLESS_DB_ENGINE"         // postgres | mysql
	envKeylessDBVersion   = "ALETHIA_E2E_KEYLESS_DB_ENGINE_VERSION" // per cloud × engine
	envKeylessDBClass     = "ALETHIA_E2E_KEYLESS_DB_INSTANCE_CLASS" // per cloud × engine
	envKeylessDBName      = "ALETHIA_E2E_KEYLESS_DB_NAME"           // the project database's name
	envKeylessDBService   = "ALETHIA_E2E_KEYLESS_DB_SERVICE"        // the service that binds it
	envKeylessDBImage     = "ALETHIA_E2E_KEYLESS_DB_IMAGE"          // the probe workload's image
	envKeylessDBClient    = "ALETHIA_E2E_KEYLESS_DB_CLIENT_IMAGE"   // the ephemeral SQL client image
	envKeylessDBNamespace = "ALETHIA_E2E_KEYLESS_DB_NAMESPACE"      // where the workload lands
	envKeylessDBDwell     = "ALETHIA_E2E_KEYLESS_DB_DWELL"          // token-rotation dwell
	envKeylessDBSummary   = "ALETHIA_E2E_KEYLESS_DB_SUMMARY"        // where to write the proof summary
)

// envKeylessDBGCPAppSA names the STANDING Google service account the GCP cell's app impersonates to log
// in to Cloud SQL. The gcp project template does not create one — roles/cloudsql.client and
// roles/cloudsql.instanceUser are project-scoped only, and the provisioner deliberately holds no
// projects.setIamPolicy — so it ADOPTS one through keylessGCPAppSAKey (infra/templates/project/gcp/
// app-db-identity.tf). The customer's comes from the connector bootstrap (`alethia-appdb`); the e2e's
// from infra/gcp-e2e (output `e2e_gcp_keyless_app_db_sa_email`).
//
// Without it the template wires nothing, emits no cloud_sql_app_gsa_email, and the product fails the
// binding closed after the cluster is bought — which is exactly what run 36711784359 did. So a gcp
// keyless run with it unset is refused in decide(), before any spend.
//
// GCP-only by construction, so it is written flat rather than through the <BASE>_<PROVIDER>
// convention — the same choice envGCPExternalDNSServiceAccount makes, for the same reason.
const envKeylessDBGCPAppSA = "ALETHIA_E2E_KEYLESS_DB_GCP_APP_SA"

// envKeylessDBAzureMySQLServerIdentity names the STANDING user-assigned identity the azure·mysql cell
// attaches to its MySQL server (#8799). MySQL resolves an Entra principal for `CREATE AADUSER` through
// the identity on the SERVER, and that identity must hold the Entra Directory Readers role — a
// tenant-wide grant neither the template nor the runner can make. Without it the bootstrap Job fails
// with ERROR 9127 after the server is bought (run 47393296608). So a tenant admin grants it once to
// infra/azure-e2e's `mysql_server_identity_id`, and every run adopts that identity through
// keylessAzureMySQLServerIdentityKey. Unset on azure·mysql is refused in decide(), before any spend.
//
// Azure × MySQL only by construction, so it is written flat, like envKeylessDBGCPAppSA.
const envKeylessDBAzureMySQLServerIdentity = "ALETHIA_E2E_KEYLESS_DB_AZURE_MYSQL_SERVER_IDENTITY"

// The keyless scenario's OWN apps-destination repo, one per cloud: "<prefix>-<provider>".
//
// It cannot share the A0.6 apps repo. The product renders the keyless workload, its proxy sidecar,
// its bootstrap Job and the decision record only into a repo whose ROOT holds no YAML — anything else
// is bring-your-own and gets nothing — while A0.6 NEEDS a root manifest so its `apps` Application is
// not vacuously Healthy. Runs 36711784359 (gcp) and 36711798677 (azure) died on exactly that. And once
// the product has pushed into a repo it is no longer empty, so the repo is RESET before every run
// (keylessAppsRepoReset). One repo per cloud so the three clouds can run in parallel without one leg's
// reset erasing another's live manifests.
//
// The prefix is a single optional override, not a per-cloud variable: the name pattern is the contract.
const (
	envKeylessAppsRepoPrefix     = "ALETHIA_E2E_KEYLESS_APPS_REPO_PREFIX"
	keylessAppsRepoPrefixDefault = "https://github.com/alethialabs-io/alethia-e2e-keyless-apps"
)

// keylessAppsRepoFor is the dedicated keyless apps repo for one cloud.
func keylessAppsRepoFor(provider string) string {
	prefix := strings.TrimSuffix(t2Env(envKeylessAppsRepoPrefix, keylessAppsRepoPrefixDefault), "/")
	return prefix + "-" + strings.ToLower(strings.TrimSpace(provider))
}

// keylessGCPAppSAKey is the gcp project template variable the adopted account reaches tofu through.
// It travels the DATABASE's provider_config passthrough (mergeProviderConfig in
// packages/core/cloud/gcp_provider.go), which is where the account belongs: it is the database's app
// login. TestKeylessGCPAppSAKeyIsATemplateVariable pins that the template declares it and validates it
// with the same pattern gcpSAEmail checks here.
const keylessGCPAppSAKey = "cloud_sql_app_service_account_email"

// keylessAzureMySQLServerIdentityKey is the azure project template variable the standing MySQL server
// identity reaches tofu through — the database's provider_config passthrough (mergeProviderConfig in
// packages/core/cloud/azure_provider.go), like keylessGCPAppSAKey.
// TestKeylessAzureMySQLServerIdentityKeyIsATemplateVariable pins that the template declares it.
const keylessAzureMySQLServerIdentityKey = "mysql_server_identity_id"

// azureUserAssignedIdentityID is the shape of a user-assigned identity resource id. The template
// validates the same shape at plan; this catches a bare name before spend.
var azureUserAssignedIdentityID = regexp.MustCompile(`^/subscriptions/[0-9a-fA-F-]{36}/resource[gG]roups/[^/]+/providers/Microsoft\.ManagedIdentity/userAssignedIdentities/[^/]+$`)

// Engine families, matching types.ProjectDatabaseConfig.EngineFamily. Literals rather than an import:
// manifests keeps its own copies unexported. They are not free-floating — every one is fed to
// manifests.KeylessCell, which fails closed on an engine it does not know, so a typo here surfaces as
// a refusal rather than a silently mis-shaped database.
const (
	keylessEnginePostgres = "postgres"
	keylessEngineMySQL    = "mysql"
)

// Wire ports per engine. These mirror manifests' postgresPort/mysqlPort — a protocol constant, not
// per-cloud configuration — and exist here because the scenario writes the database's `port` into the
// snapshot. TestKeylessPortMatchesEngine pins them.
const (
	keylessPortPostgres = 5432
	keylessPortMySQL    = 3306
)

// keylessDefaultProbeImage is the app container of the probe workload. It does nothing on purpose:
// the query is run by an EPHEMERAL container injected into this pod, which shares its network
// namespace and therefore reaches the product's own proxy on 127.0.0.1. A workload that queried the
// database itself would need a client baked in, and then the test would be proving that image's
// behaviour rather than the platform's wiring.
const keylessDefaultProbeImage = "registry.k8s.io/pause:3.9"

// The default SQL clients for the ephemeral probe container, per engine.
const (
	keylessDefaultClientPostgres = "postgres:16-alpine"
	keylessDefaultClientMySQL    = "mysql:8.4"
)

// keylessDefaultDwell is how long a session is held open before it is queried again. It exceeds the
// 15-minute RDS-IAM token lifetime deliberately: the whole design claim of `db-authproxy` is that it
// mints per connection and holds nothing at rest, and a dwell shorter than the TTL would pass just as
// happily against a proxy that cached one token forever.
const keylessDefaultDwell = 16 * time.Minute

// keylessSidecarName is the container the product co-schedules for the in-process proxy clouds. The
// GCP cell uses the native Cloud SQL Auth Proxy instead, under its own name.
const (
	keylessSidecarName  = "db-authproxy"
	gcpProxySidecarName = "cloudsql-proxy"
)

// keylessDBConfig is the resolved scenario input.
type keylessDBConfig struct {
	provider      string
	engine        string
	engineVersion string
	instanceClass string
	dbName        string
	serviceName   string
	probeImage    string
	clientImage   string
	namespace     string
	summaryPath   string
	// gcpAppSA is the standing app→Cloud SQL account the gcp cell adopts (envKeylessDBGCPAppSA).
	gcpAppSA string
	// azureMySQLServerIdentity is the standing MySQL server identity the azure·mysql cell attaches
	// (envKeylessDBAzureMySQLServerIdentity).
	azureMySQLServerIdentity string
	// appsRepo is this cloud's dedicated, harness-reset apps-destination repo (keylessAppsRepoFor).
	appsRepo string
	dwell    time.Duration
	enabled  bool
	// defaulted reports that the version or class came from keylessPostgresDefaults rather than a
	// variable, so the run log says which shape was bought and why.
	defaulted bool
}

// keylessDBEnabled reports whether the opt-in scenario was requested. Off by default: the base T2
// proof is unchanged unless a maintainer opts in.
func keylessDBEnabled() bool { return t2Truthy(os.Getenv(envKeylessDB)) }

// keylessLane reports whether this cloud × engine cell can be proven, and why not when it cannot.
//
// It DELEGATES to the product's own cell table rather than keeping a list. A mirrored table would be
// a second literal describing which clouds honour keyless, and the entire lesson of that table is
// what a second literal costs: alibaba and hetzner were "excluded" for months purely by being absent
// from it, and the canvas went on offering the toggle for them (#1510). Here, an excluded cell's
// blocked-reason IS the sentence the canvas shows.
func keylessLane(provider, engine string) (ok bool, blocked string) {
	state, reason, err := manifests.KeylessCell(provider, engine)
	if err != nil {
		return false, err.Error()
	}
	switch state {
	case manifests.KeylessCellLive:
		return true, ""
	case manifests.KeylessCellPending:
		return false, fmt.Sprintf("%s × %s is not implemented yet: %s", provider, engine, reason)
	default:
		return false, reason
	}
}

// keylessDBFromEnv resolves the scenario config for a provider.
func keylessDBFromEnv(provider string) keylessDBConfig {
	engine := strings.ToLower(t2ArgoEnvForProvider(envKeylessDBEngine, provider, keylessEnginePostgres))
	c := keylessDBConfig{
		provider:                 provider,
		engine:                   engine,
		enabled:                  keylessDBEnabled(),
		engineVersion:            t2ArgoEnvForProvider(envKeylessDBVersion, provider, ""),
		instanceClass:            t2ArgoEnvForProvider(envKeylessDBClass, provider, ""),
		dbName:                   t2Env(envKeylessDBName, "keylessdb"),
		serviceName:              t2Env(envKeylessDBService, "keyless-probe"),
		probeImage:               t2ArgoEnvForProvider(envKeylessDBImage, provider, keylessDefaultProbeImage),
		clientImage:              t2ArgoEnvForProvider(envKeylessDBClient, provider, defaultClientImage(engine)),
		namespace:                t2Env(envKeylessDBNamespace, keylessWorkloadNamespace),
		summaryPath:              t2Env(envKeylessDBSummary, ""),
		gcpAppSA:                 t2Env(envKeylessDBGCPAppSA, ""),
		azureMySQLServerIdentity: t2Env(envKeylessDBAzureMySQLServerIdentity, ""),
		appsRepo:                 keylessAppsRepoFor(provider),
		dwell:                    keylessDefaultDwell,
	}
	// POSTGRES ONLY: an unset version or class takes the per-cloud default rather than refusing. This
	// is what lets a dispatch (`keyless_db: postgres`) run with no variable wired at all — the rider
	// exists so the proof can ride a floor night, and a rider that also needs two per-cloud vars
	// set first is a variable by another name. MySQL keeps the refusal: nothing in this package has
	// run a MySQL database on any cloud, so there is no proven shape to default to.
	if engine == keylessEnginePostgres {
		if v, cls, ok := keylessPostgresDefaults(provider); ok {
			if c.engineVersion == "" {
				c.engineVersion, c.defaulted = v, true
			}
			if c.instanceClass == "" {
				c.instanceClass, c.defaulted = cls, true
			}
		}
	}
	if d := t2Env(envKeylessDBDwell, ""); d != "" {
		if parsed, err := time.ParseDuration(d); err == nil {
			c.dwell = parsed
		}
	}
	return c
}

// keylessPostgresDefaults is the Postgres version and instance class a keyless run takes on a live
// managed cloud when no variable names one. It is NOT a second per-cloud table:
//   - gcp and azure reuse maxConfigPostgresShape, the shape the max-config `database` kind
//     provisions on those clouds (db-f1-micro / B_Standard_B1ms);
//   - aws deliberately does NOT reuse max-config's db.r6g.large. That is a provisioned instance billed
//     around the clock, and on a floor night the pre-apply cost ceiling (vars.E2E_AWS_COST_CEILING_USD,
//     default $300/month) prices it on top of the cluster it rides. `db.serverless` is the aws
//     template's OWN default for rds_instance_type (infra/templates/project/aws/variables.tf), scaled
//     by the provisioner's default 0.5–4 ACU, and the version is the provisioner's own
//     DefaultAuroraPostgresVersion — so an aws keyless run buys what an unconfigured project buys.
//
// alibaba and hetzner return !ok: their keyless cells are excluded by the product table, so decide()
// never reaches a version check there.
func keylessPostgresDefaults(provider string) (version, class string, ok bool) {
	switch provider {
	case "aws":
		return cloud.DefaultAuroraPostgresVersion, "db.serverless", true
	case "gcp", "azure":
		v, cls := maxConfigPostgresShape(provider)
		return v, cls, true
	}
	return "", "", false
}

// keylessDefaultedNote is the log suffix naming where a defaulted version/class came from.
func keylessDefaultedNote(defaulted bool) string {
	if defaulted {
		return ", per-cloud postgres default — no variable set it"
	}
	return ""
}

// keylessWorkloadNamespace is the namespace the keyless workload MUST land in. It is a constant
// mirror of manifests' keylessKSANamespace (unexported there): the per-cloud templates pin their
// WIF/federated-identity subject to that namespace, so a pod anywhere else cannot federate an
// identity at all. The env override exists for a future placement model, not as a knob.
const keylessWorkloadNamespace = "default"

// defaultClientImage picks the SQL client the ephemeral probe container runs.
func defaultClientImage(engine string) string {
	if engine == keylessEngineMySQL {
		return keylessDefaultClientMySQL
	}
	return keylessDefaultClientPostgres
}

// keylessEnginePort is the wire port for an engine family — written into the database's snapshot
// entry, so a MySQL cell does not inherit Postgres's 5432 and then fail to connect with an error
// pointing nowhere near the cause.
func keylessEnginePort(engine string) int {
	if engine == keylessEngineMySQL {
		return keylessPortMySQL
	}
	return keylessPortPostgres
}

// azureMySQL reports whether this is the azure × mysql cell, the one that needs a standing server
// identity (envKeylessDBAzureMySQLServerIdentity).
func (c keylessDBConfig) azureMySQL() bool {
	return c.provider == "azure" && c.engine == keylessEngineMySQL
}

// keylessProxyContainer names the proxy container the product co-schedules on this cloud. The
// assertion needs the name, and the two mechanisms use different ones.
func (c keylessDBConfig) keylessProxyContainer() string {
	if c.provider == "gcp" {
		return gcpProxySidecarName
	}
	return keylessSidecarName
}

// decide resolves whether the scenario runs. Mirrors secretsXacctConfig.decide:
//   - not requested                    → (false, nil), silent
//   - requested on a BLOCKED cell      → (false, nil) + the cell's own reason (the run half logs it)
//   - requested but partly configured  → ERROR naming every missing key, BEFORE any cloud spend
//
// The git token is the non-obvious requirement, and it is a HARD error rather than a skip. Both the
// workload and its bootstrap Job reach the cluster only through the GitOps apps repo, which this
// scenario brings itself (keylessAppsRepoFor) — but the product clones and pushes it with the
// control plane's git token, and the harness resets it with the same one. Without it this scenario
// would poll for a Deployment and a Job that nobody ever pushed, and time out looking exactly like a
// keyless failure.
func (c keylessDBConfig) decide() (bool, string, error) {
	if !c.enabled {
		return false, "", nil
	}
	if c.engine != keylessEnginePostgres && c.engine != keylessEngineMySQL {
		return false, "", fmt.Errorf("%s must be %q or %q, got %q", envKeylessDBEngine, keylessEnginePostgres, keylessEngineMySQL, c.engine)
	}
	if ok, blocked := keylessLane(c.provider, c.engine); !ok {
		return false, blocked, nil
	}
	var missing []string
	need := func(key, v string) {
		if strings.TrimSpace(v) == "" {
			missing = append(missing, key)
		}
	}
	// Required, and for MySQL there is no default: a MySQL default would have to be a per-cloud table
	// living here with nothing that has ever applied it, and a wrong one fails at `tofu apply`
	// (minutes and money in) rather than at configuration time. Postgres reaches this check already
	// filled by keylessPostgresDefaults, which reuses shapes the templates already provision.
	need(envKeylessDBVersion, c.engineVersion)
	need(envKeylessDBClass, c.instanceClass)
	// The token the product pushes the dedicated apps repo with (and the harness resets it with).
	need(envArgoGitToken, os.Getenv(envArgoGitToken))
	// GCP only: the adopted app identity. See envKeylessDBGCPAppSA.
	if c.provider == "gcp" {
		need(envKeylessDBGCPAppSA, c.gcpAppSA)
	}
	// Azure × MySQL only: the standing server identity. See envKeylessDBAzureMySQLServerIdentity.
	if c.azureMySQL() {
		need(envKeylessDBAzureMySQLServerIdentity, c.azureMySQLServerIdentity)
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return false, "", fmt.Errorf("%s is enabled for %s × %s but these are unset: %s",
			envKeylessDB, c.provider, c.engine, strings.Join(missing, ", "))
	}
	// The template validates the same pattern (TestKeylessGCPAppSAKeyIsATemplateVariable), but only at
	// PLAN — minutes and a VPC in. A bare account id is the mistake worth catching here.
	if err := keylessAppsRepoSafeToReset(c.appsRepo, c.provider); err != nil {
		return false, "", err
	}
	if c.provider == "gcp" && !gcpSAEmail.MatchString(c.gcpAppSA) {
		return false, "", fmt.Errorf("%s must be a full service-account email (name@project.iam.gserviceaccount.com), got %q",
			envKeylessDBGCPAppSA, c.gcpAppSA)
	}
	if c.azureMySQL() && !azureUserAssignedIdentityID.MatchString(c.azureMySQLServerIdentity) {
		return false, "", fmt.Errorf("%s must be a user-assigned identity resource id (/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<name>), got %q",
			envKeylessDBAzureMySQLServerIdentity, c.azureMySQLServerIdentity)
	}
	if c.namespace != keylessWorkloadNamespace {
		return false, "", fmt.Errorf("%s must be %q — the per-cloud templates pin the workload-identity subject to that namespace, so a pod elsewhere cannot federate an identity (got %q)",
			envKeylessDBNamespace, keylessWorkloadNamespace, c.namespace)
	}
	if c.dwell <= 0 {
		return false, "", fmt.Errorf("%s must be a positive duration, got %q", envKeylessDBDwell, c.dwell)
	}
	return true, "", nil
}

// applyToSnapshot layers the scenario onto a DEPLOY config_snapshot: a keyless-marked database, plus
// the service whose binding makes the product render the proxy sidecar and the bootstrap Job.
//
// The database OVERLAYS databases[0] rather than appending. Appending would be wrong in a way that
// still looks green: the AWS template reads only databases[0], so a second entry provisions nothing,
// while the binding's endpoint facet resolves from the single per-cloud database output — pointing
// the proxy at the FIRST database and proving nothing about the one the scenario marked. Overlaying
// also preserves every other knob a max-config run set (capacity, backup retention), so the two
// dimensions compose instead of clobbering each other.
//
// The service APPENDS, for the reason #1268 documents: MaxConfigSnapshot assigns whole snapshot keys,
// so anything that assigns `services` after it would silently drop a full-bar run's own surface.
func (c keylessDBConfig) applyToSnapshot(snap map[string]any) error {
	dbs, err := snapshotList(snap, "databases")
	if err != nil {
		return err
	}
	db := map[string]any{}
	if len(dbs) > 0 {
		if first, ok := dbs[0].(map[string]any); ok {
			db = first
		}
	}
	if _, ok := db["name"]; !ok {
		db["name"] = c.dbName
	}
	// The fields the scenario OWNS. iam_auth is the whole point; the engine trio must move together,
	// because a version and class valid for Postgres are rejected outright by the same cloud's MySQL.
	db["engine_family"] = c.engine
	db["engine_version"] = c.engineVersion
	db["instance_class"] = c.instanceClass
	db["port"] = keylessEnginePort(c.engine)
	db["iam_auth"] = true
	// GCP: adopt the standing app identity through the database's provider_config. A max-config run's
	// overlaid entry may already carry a provider_config, so this MERGES — and refuses a different
	// account already there rather than silently replacing the one another layer chose.
	if c.provider == "gcp" && c.gcpAppSA != "" {
		pc, _ := db["provider_config"].(map[string]any)
		if pc == nil {
			pc = map[string]any{}
		}
		if prev, ok := pc[keylessGCPAppSAKey].(string); ok && prev != "" && prev != c.gcpAppSA {
			return fmt.Errorf("databases[0].provider_config.%s is already %q; the keyless layer would set %q", keylessGCPAppSAKey, prev, c.gcpAppSA)
		}
		pc[keylessGCPAppSAKey] = c.gcpAppSA
		db["provider_config"] = pc
	}
	// Azure × MySQL: attach the standing server identity the same way, with the same merge-and-refuse.
	if c.azureMySQL() && c.azureMySQLServerIdentity != "" {
		pc, _ := db["provider_config"].(map[string]any)
		if pc == nil {
			pc = map[string]any{}
		}
		if prev, ok := pc[keylessAzureMySQLServerIdentityKey].(string); ok && prev != "" && prev != c.azureMySQLServerIdentity {
			return fmt.Errorf("databases[0].provider_config.%s is already %q; the keyless layer would set %q", keylessAzureMySQLServerIdentityKey, prev, c.azureMySQLServerIdentity)
		}
		pc[keylessAzureMySQLServerIdentityKey] = c.azureMySQLServerIdentity
		db["provider_config"] = pc
	}
	if len(dbs) == 0 {
		dbs = []any{db}
	} else {
		dbs[0] = db
	}
	snap["databases"] = dbs
	// The scenario reads the database's name back off the snapshot: on a max-config run the entry it
	// overlaid already had one, and the binding must target THAT name or resolve nothing.
	name, _ := db["name"].(string)

	svc := map[string]any{
		"name":   c.serviceName,
		"type":   "deployment",
		"source": map[string]any{"kind": "image", "image": c.probeImage},
		"bindings": []any{map[string]any{
			"target": map[string]any{"kind": "database", "name": name},
			"inject": []any{
				map[string]any{"env": "DATABASE_HOST", "from": "endpoint"},
				map[string]any{"env": "DATABASE_PORT", "from": "port"},
				map[string]any{"env": "DATABASE_USER", "from": "username"},
				// `password` is injected DELIBERATELY. On the keyless path the renderer drops it —
				// there is no secret to reference — so asking for it and then asserting the pod has no
				// password env is what makes the assertion meaningful. Omitting it would let a pod
				// with a password env pass simply because nothing requested one.
				map[string]any{"env": "DATABASE_PASSWORD", "from": "password"},
			},
		}},
	}
	services, err := snapshotList(snap, "services")
	if err != nil {
		return err
	}
	snap["services"] = append(services, svc)

	// The apps-destination slot is the keyless scenario's when it rides: the product renders keyless
	// only into a repo it considers its own (see keylessAppsRepoFor). It REPLACES an A0.6 repo the
	// layer above may have written — A0.6's own assertions (the `apps` Application exists, is
	// credentialed, and manages ≥1 resource) still hold against this repo, because the product fills
	// it with the probe workload — and keeps any other key of `repositories`.
	repos, _ := snap["repositories"].(map[string]any)
	if repos == nil {
		repos = map[string]any{}
	}
	repos["apps_destination_repo"] = c.appsRepo
	snap["repositories"] = repos
	return nil
}

// ── the dedicated apps repo: reset before spend, then proven writable-into ───────────────────────

// keylessAppsRepoRefusal reports why a checked-out apps repo at dir cannot carry this scenario, or nil.
//
// The product renders the keyless workload, its proxy sidecar, its bootstrap Job AND the decision
// record only into an apps repo it considers its own. A repo whose ROOT already holds YAML is treated
// as bring-your-own (provisioner.AppsRepoHasManifests — asked, not copied): generation leaves it
// untouched and drops every keyless decision, so the deploy SUCCEEDS with nothing rendered and the
// scenario later fails "no keyless decision … the render never CONSIDERED the binding" — on a bought
// cluster. That is what happened on gcp (36711784359) and azure (36711798677) against the shared A0.6
// repo. It is asked again AFTER the reset, so a reset that silently did not land is caught here.
func keylessAppsRepoRefusal(dir, repoURL string) error {
	if !provisioner.AppsRepoHasManifests(dir) {
		return nil
	}
	return fmt.Errorf("the apps repo %s still holds YAML at its root after the reset, so the product would "+
		"treat it as bring-your-own and render NOTHING into it — no keyless workload, sidecar, bootstrap "+
		"Job or decision record. Check that the reset pushed to the repo's DEFAULT branch", repoURL)
}

// keylessAppsRepoSafeToReset refuses a repo URL the reset must never touch. The reset FORCE-PUSHES an
// orphan commit over the default branch, so it is destructive by design, and the one thing it must
// never be pointed at is a repo that carries anything else — above all the shared A0.6 apps repo
// (alethia-e2e-apps), whose root ConfigMap is what makes that proof non-vacuous.
//
// Two structural requirements rather than a list of forbidden names: the repo name must say
// `keyless` and end in `-<provider>`, and it must differ from every A0.6 apps repo this run is
// configured with (base or per-cloud). An overridden prefix that forgets either is refused.
func keylessAppsRepoSafeToReset(repoURL, provider string) error {
	name := path.Base(strings.TrimSuffix(strings.TrimSuffix(strings.TrimSpace(repoURL), "/"), ".git"))
	if !strings.Contains(name, "keyless") || !strings.HasSuffix(name, "-"+strings.ToLower(provider)) {
		return fmt.Errorf("refusing to reset %q as the keyless apps repo: its name must contain \"keyless\" and end in \"-%s\" (%s sets the prefix) — the reset force-pushes over the default branch",
			repoURL, strings.ToLower(provider), envKeylessAppsRepoPrefix)
	}
	norm := func(u string) string {
		return strings.ToLower(strings.TrimSuffix(strings.TrimSuffix(strings.TrimSpace(u), "/"), ".git"))
	}
	for _, a06 := range []string{t2Env(envArgoAppsRepo, ""), t2ArgoEnvForProvider(envArgoAppsRepo, provider, "")} {
		if a06 != "" && norm(a06) == norm(repoURL) {
			return fmt.Errorf("refusing to reset %q: it is the A0.6 apps repo (%s), which the keyless reset must never touch", repoURL, envArgoAppsRepo)
		}
	}
	return nil
}

// keylessAppsRepoREADME is the only file the reset leaves. Names the repo's purpose so nobody commits
// to it by hand expecting the content to survive.
const keylessAppsRepoREADME = `# keyless-DB e2e apps repo (harness-owned)

This repository is the apps-destination repo for the keyless-DB e2e scenario on ONE cloud
(test/e2e/t2_keyless_db.go in alethialabs-io/alethialabs). The harness FORCE-PUSHES an orphan commit
holding only this file over the default branch before every run, and the product then pushes the
rendered manifests. Anything committed here by hand is erased on the next run.
`

// keylessAppsRepoReset empties the dedicated apps repo before spend: it force-pushes an orphan commit
// holding only a README over the repo's DEFAULT branch (read from the remote's HEAD; `main` for a repo
// with no commits yet), authenticating exactly as the product's own git client does (BasicAuth
// x-access-token + the job's git token). Then it clones the default branch fresh and asks the
// product's bring-your-own predicate, so a reset that did not land fails HERE, in seconds.
//
// A token that can read but not push fails here too — which is the point of doing it before spend:
// the product would otherwise discover it at its own push, after the cluster is bought. The token is
// never logged; errors carry the URL only.
func keylessAppsRepoReset(ctx context.Context, repoURL, provider, token string) error {
	if err := keylessAppsRepoSafeToReset(repoURL, provider); err != nil {
		return err
	}
	auth := &githttp.BasicAuth{Username: "x-access-token", Password: token}

	branch := plumbing.NewBranchReferenceName("main")
	remote := gogit.NewRemote(nil, &gogitconfig.RemoteConfig{Name: "origin", URLs: []string{repoURL}})
	refs, err := remote.ListContext(ctx, &gogit.ListOptions{Auth: auth})
	switch {
	case errors.Is(err, transport.ErrEmptyRemoteRepository):
		// A repo created with no commits: `main` becomes its default on first push.
	case err != nil:
		return fmt.Errorf("keyless apps-repo reset: list %s (does the repo exist, and can the git token read it?): %w", repoURL, err)
	default:
		for _, r := range refs {
			if r.Name() == plumbing.HEAD && r.Type() == plumbing.SymbolicReference {
				branch = r.Target()
			}
		}
	}

	dir, err := os.MkdirTemp("", "keyless-apps-reset-*")
	if err != nil {
		return fmt.Errorf("keyless apps-repo reset: %w", err)
	}
	defer os.RemoveAll(dir)
	repo, err := gogit.PlainInitWithOptions(dir, &gogit.PlainInitOptions{InitOptions: gogit.InitOptions{DefaultBranch: branch}})
	if err != nil {
		return fmt.Errorf("keyless apps-repo reset: init: %w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte(keylessAppsRepoREADME), 0o600); err != nil {
		return fmt.Errorf("keyless apps-repo reset: %w", err)
	}
	wt, err := repo.Worktree()
	if err != nil {
		return fmt.Errorf("keyless apps-repo reset: %w", err)
	}
	if _, err := wt.Add("README.md"); err != nil {
		return fmt.Errorf("keyless apps-repo reset: %w", err)
	}
	sig := &object.Signature{Name: "alethia-e2e", Email: "e2e@alethialabs.io", When: time.Now()}
	if _, err := wt.Commit("reset: empty keyless apps repo before a keyless-db e2e run", &gogit.CommitOptions{Author: sig, Committer: sig}); err != nil {
		return fmt.Errorf("keyless apps-repo reset: commit: %w", err)
	}
	if _, err := repo.CreateRemote(&gogitconfig.RemoteConfig{Name: "origin", URLs: []string{repoURL}}); err != nil {
		return fmt.Errorf("keyless apps-repo reset: %w", err)
	}
	spec := gogitconfig.RefSpec(fmt.Sprintf("+%s:%s", branch, branch))
	if err := repo.PushContext(ctx, &gogit.PushOptions{RemoteName: "origin", Auth: auth, RefSpecs: []gogitconfig.RefSpec{spec}, Force: true}); err != nil && !errors.Is(err, gogit.NoErrAlreadyUpToDate) {
		return fmt.Errorf("keyless apps-repo reset: force-push %s to %s (the git token needs Contents: write on this repo, and no rule may block a force-push to its default branch): %w", branch.Short(), repoURL, err)
	}

	// Re-ask from a FRESH clone of the default branch — the same clone the product will make.
	check, err := os.MkdirTemp("", "keyless-apps-check-*")
	if err != nil {
		return fmt.Errorf("keyless apps-repo preflight: %w", err)
	}
	defer os.RemoveAll(check)
	if err := git.NewGITWithToken(repoURL, check, false, token, git.ProviderGitHub).Clone(ctx, "", false); err != nil {
		return fmt.Errorf("keyless apps-repo preflight: clone %s: %w", repoURL, err)
	}
	return keylessAppsRepoRefusal(check, repoURL)
}

// deployedDBName is the database the environment actually created, read from the deploy's own
// execution_metadata (`outputs.<key>`, the key manifests.DatabaseNameOutputKey names per cloud). It is
// what the bootstrap Job grants on and what the binding's app connects to. It is NOT always the name
// the canvas asked for: the Azure template names its database <project>_<environment> whatever the
// binding says, so a client pointed at the binding's name reached the right server, authenticated
// keylessly, and was refused with `database "keylessdb" does not exist` (run 47325543554). "" when
// the cloud has no such output or the metadata does not carry it; the caller then falls back.
func deployedDBName(provider string, metaRaw []byte) string {
	key := manifests.DatabaseNameOutputKey(provider)
	if key == "" || len(metaRaw) == 0 {
		return ""
	}
	var meta map[string]any
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		return ""
	}
	outputs, _ := meta["outputs"].(map[string]any)
	switch v := outputs[key].(type) {
	case string:
		return v
	case map[string]any: // a raw `tofu output -json` entry, should the runner ever stop flattening
		if s, ok := v["value"].(string); ok {
			return s
		}
	}
	return ""
}

// keylessConnectDB picks the database the probe client opens: the deployed one (deployedDBName) when
// known, else the binding's target name. The decision-record lookup keeps the target name.
func keylessConnectDB(target, deployed string) string {
	if deployed != "" {
		return deployed
	}
	return target
}

// snapshotDBName reports the database name the binding targets after applyToSnapshot — the overlaid
// entry's own name, which on a max-config run is maxconfig's, not this scenario's default.
func (c keylessDBConfig) snapshotDBName(snap map[string]any) string {
	dbs, _ := snapshotList(snap, "databases") // read-only probe: an unreadable shape yields no name
	if len(dbs) > 0 {
		if first, ok := dbs[0].(map[string]any); ok {
			if n, ok := first["name"].(string); ok && n != "" {
				return n
			}
		}
	}
	return c.dbName
}

// ── the decision record (#1511 assertion (a)) ─────────────────────────────────────────────────

// keylessDecisionRecord mirrors manifests.KeylessBindingDecision as the runner persists it. Decoded
// structurally rather than imported so a shape change on either side surfaces here as an empty
// decision — which this scenario treats as a hard failure, not a pass.
type keylessDecisionRecord struct {
	Service    string `json:"service"`
	TargetKind string `json:"target_kind"`
	TargetName string `json:"target_name"`
	Engine     string `json:"engine"`
	Status     string `json:"status"`
	Reason     string `json:"reason"`
}

// keylessDecisionFor pulls this scenario's binding decision out of execution_metadata.
//
// A MISSING decision is its own distinct outcome, and the caller must not conflate it with a
// fail-closed one: it means the render never considered the binding at all (the database not marked
// iam_auth, the service skipped as unbuilt, the apps repo not wired), whereas fail_closed means it considered it
// and refused. Those two send an operator to completely different places.
func keylessDecisionFor(metaRaw []byte, service, dbName string) (rec keylessDecisionRecord, found bool, err error) {
	var meta struct {
		KeylessBindings []keylessDecisionRecord `json:"keyless_bindings"`
	}
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		return keylessDecisionRecord{}, false, fmt.Errorf("decode execution_metadata: %w", err)
	}
	for _, d := range meta.KeylessBindings {
		if d.TargetName == dbName && (service == "" || d.Service == service) {
			return d, true, nil
		}
	}
	return keylessDecisionRecord{}, false, nil
}

// ── in-cluster observation (pure parsers over kubectl -o json output) ──────────────────────────

// kubeCondition is one status condition, in the shape Deployments and Jobs share.
type kubeCondition struct {
	Type    string `json:"type"`
	Status  string `json:"status"`
	Reason  string `json:"reason"`
	Message string `json:"message"`
}

// jobOutcome is a bootstrap Job's terminal state.
type jobOutcome struct {
	Succeeded bool
	Failed    bool
	Detail    string
}

// parseJobOutcome reads a batch/v1 Job's status. Neither succeeded nor failed means "still running" —
// the caller keeps polling. A Failed condition is reported with its message: the bootstrap Job is
// where a real cloud trust misconfiguration finally speaks (an IAM policy that does not cover the
// login, an Entra admin that was never set), and that message is the whole diagnosis.
func parseJobOutcome(objJSON []byte) (jobOutcome, error) {
	var obj struct {
		Status struct {
			Succeeded  int             `json:"succeeded"`
			Failed     int             `json:"failed"`
			Conditions []kubeCondition `json:"conditions"`
		} `json:"status"`
	}
	if err := json.Unmarshal(objJSON, &obj); err != nil {
		return jobOutcome{}, fmt.Errorf("decode Job: %w", err)
	}
	out := jobOutcome{}
	for _, c := range obj.Status.Conditions {
		if c.Status != "True" {
			continue
		}
		switch c.Type {
		case "Complete":
			out.Succeeded = true
			out.Detail = c.Reason
		case "Failed":
			out.Failed = true
			out.Detail = c.Reason + ": " + c.Message
		}
	}
	// The counters are the fallback for a Job whose conditions have not been written yet.
	if !out.Succeeded && obj.Status.Succeeded > 0 {
		out.Succeeded = true
	}
	if !out.Failed && obj.Status.Failed > 0 {
		out.Failed = true
		if out.Detail == "" {
			out.Detail = fmt.Sprintf("%d failed pod(s)", obj.Status.Failed)
		}
	}
	return out, nil
}

// deploymentAvailable reports whether a Deployment's Available condition is True.
func deploymentAvailable(objJSON []byte) (cond kubeCondition, ok bool, err error) {
	var obj struct {
		Status struct {
			Conditions []kubeCondition `json:"conditions"`
		} `json:"status"`
	}
	if err := json.Unmarshal(objJSON, &obj); err != nil {
		return kubeCondition{}, false, fmt.Errorf("decode Deployment: %w", err)
	}
	for _, c := range obj.Status.Conditions {
		if c.Type == "Available" {
			return c, c.Status == "True", nil
		}
	}
	return kubeCondition{}, false, nil
}

// podTemplate is the slice of a Deployment this scenario asserts against.
type podTemplate struct {
	Containers     []podContainer
	ServiceAccount string
}

// podContainer is one container of the rendered pod. Image and Args are carried because the negative
// control re-runs the PRODUCT's own proxy container verbatim under a different identity — see
// buildUnscopedProxyProbePod.
type podContainer struct {
	Name  string
	Image string
	Args  []string
	Env   []podEnv
}

// podEnv is one env var — a literal value, or a reference into a Secret.
type podEnv struct {
	Name          string
	Value         string
	FromSecret    string
	FromSecretKey string
}

// parsePodTemplate extracts the containers + service account from a Deployment.
func parsePodTemplate(objJSON []byte) (podTemplate, error) {
	var obj struct {
		Spec struct {
			Template struct {
				Spec struct {
					ServiceAccountName string `json:"serviceAccountName"`
					Containers         []struct {
						Name  string   `json:"name"`
						Image string   `json:"image"`
						Args  []string `json:"args"`
						Env   []struct {
							Name      string `json:"name"`
							Value     string `json:"value"`
							ValueFrom *struct {
								SecretKeyRef *struct {
									Name string `json:"name"`
									Key  string `json:"key"`
								} `json:"secretKeyRef"`
							} `json:"valueFrom"`
						} `json:"env"`
					} `json:"containers"`
				} `json:"spec"`
			} `json:"template"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(objJSON, &obj); err != nil {
		return podTemplate{}, fmt.Errorf("decode Deployment pod template: %w", err)
	}
	t := podTemplate{ServiceAccount: obj.Spec.Template.Spec.ServiceAccountName}
	for _, c := range obj.Spec.Template.Spec.Containers {
		pc := podContainer{Name: c.Name, Image: c.Image, Args: c.Args}
		for _, e := range c.Env {
			pe := podEnv{Name: e.Name, Value: e.Value}
			if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
				pe.FromSecret = e.ValueFrom.SecretKeyRef.Name
				pe.FromSecretKey = e.ValueFrom.SecretKeyRef.Key
			}
			pc.Env = append(pc.Env, pe)
		}
		t.Containers = append(t.Containers, pc)
	}
	return t, nil
}

// container returns the pod's container by name.
func (t podTemplate) container(name string) (podContainer, bool) {
	for _, c := range t.Containers {
		if c.Name == name {
			return c, true
		}
	}
	return podContainer{}, false
}

// hasContainer reports whether the pod carries a container by name.
func (t podTemplate) hasContainer(name string) bool {
	_, ok := t.container(name)
	return ok
}

// buildUnscopedProxyProbePod renders the NEGATIVE control: the product's OWN proxy container, copied
// verbatim — same image, same args, same address — beside a SQL client, in a pod running on the
// namespace's default ServiceAccount.
//
// Copying the container rather than dialing the database directly is what makes this control sharp
// and cloud-uniform. Only ONE variable changes: the identity. There is no annotation for GKE or EKS
// to federate, and no `azure.workload.identity/use` label for the Azure webhook to act on, so the
// proxy has nothing to mint a token from. A direct connection instead would have needed the database
// host, which means a second copy of the per-cloud endpoint output keys — and on GCP it is not even
// expressible, since the Cloud SQL proxy takes an instance connection name rather than an address.
//
// If this pod CAN read the canary, the database accepts a connection from any pod in the cluster and
// the positive proof above degenerates into "a database was reachable".
func buildUnscopedProxyProbePod(name, ns, clientImage string, proxy podContainer) string {
	var args strings.Builder
	for _, a := range proxy.Args {
		fmt.Fprintf(&args, "\n        - %q", a)
	}
	return fmt.Sprintf(`apiVersion: v1
kind: Pod
metadata:
  name: %s
  namespace: %s
spec:
  restartPolicy: Never
  serviceAccountName: default
  containers:
    - name: client
      image: %s
      command: ["sleep", "900"]
    - name: %s
      image: %s
      args:%s
`, name, ns, clientImage, proxy.Name, proxy.Image, args.String())
}

// assertNoPasswordMaterial is the POSITIVE shape of "keyless", checked on the object the cluster
// actually holds rather than inferred from the absence of an error.
//
// Two things must be true and they fail differently: no env may reference a Secret (a secretKeyRef is
// the password path, and its presence means the binding silently took it), and no env may carry a
// literal that looks like a credential. The endpoint check is included because a keyless workload's
// endpoint MUST be the loopback proxy — a pod pointed straight at the cloud database would be
// connecting with something, and whatever that is, it is not this design.
func (t podTemplate) assertNoPasswordMaterial() []string {
	var problems []string
	for _, c := range t.Containers {
		for _, e := range c.Env {
			if e.FromSecret != "" {
				problems = append(problems, fmt.Sprintf(
					"container %s env %s reads Secret %s/%s — a keyless workload must reference no Secret at all",
					c.Name, e.Name, e.FromSecret, e.FromSecretKey))
				continue
			}
			if strings.Contains(strings.ToUpper(e.Name), "PASSWORD") && e.Value != "" {
				problems = append(problems, fmt.Sprintf(
					"container %s has a non-empty %s literal — the renderer must DROP the password facet, not fill it",
					c.Name, e.Name))
			}
		}
	}
	return problems
}

// appEndpointEnv returns the DATABASE_HOST the app container was given.
func (t podTemplate) appEndpointEnv(appContainer string) (string, bool) {
	for _, c := range t.Containers {
		if c.Name != appContainer {
			continue
		}
		for _, e := range c.Env {
			if e.Name == "DATABASE_HOST" {
				return e.Value, true
			}
		}
	}
	return "", false
}

// ── the password-free query ───────────────────────────────────────────────────────────────────

// keylessProbeSQL renders the query the ephemeral client runs: create a table, write a canary, read
// it back. The value is compared as a sha256 by the CALLER, so a connection that succeeds but returns
// nothing cannot pass — "the query ran" and "the query returned our row" are different claims, and
// only the second one proves a working session.
//
// The canary is generated per run and never logged.
func keylessProbeSQL(engine, table, canary string) string {
	if engine == keylessEngineMySQL {
		return fmt.Sprintf(
			"CREATE TABLE IF NOT EXISTS %s (k VARCHAR(64) PRIMARY KEY, v VARCHAR(128)); "+
				"REPLACE INTO %s (k, v) VALUES ('canary', '%s'); "+
				"SELECT v FROM %s WHERE k = 'canary';",
			table, table, canary, table)
	}
	return fmt.Sprintf(
		"CREATE TABLE IF NOT EXISTS %s (k text PRIMARY KEY, v text); "+
			"INSERT INTO %s (k, v) VALUES ('canary', '%s') ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v; "+
			"SELECT v FROM %s WHERE k = 'canary';",
		table, table, canary, table)
}

// keylessDebugContainerPrefix names the ephemeral containers the probe injects. It must not be a
// prefix the PRODUCT renders: the 2026-11-20 aws keyless run (44749574208) named its debug
// container "keyless-probe", the same name as the service's own container, and the API server
// rejected it as a duplicate — the product was wired and working, the instrument failed.
const keylessDebugContainerPrefix = "alethia-e2e-debug-"

// keylessDebugContainerName is the ephemeral container name for one probe exec: the step (`tag`) and
// its sequence number. A pod's ephemeralContainers list is append-only, so every exec needs a name
// no earlier exec used — the 2026-11-22 aws run (45030099973) proved the session and the rotation,
// then failed the post-dwell query because it reused "alethia-e2e-debug-probe".
func keylessDebugContainerName(tag string, seq int64) string {
	return fmt.Sprintf("%s%s-%d", keylessDebugContainerPrefix, tag, seq)
}

// keylessClientArgv builds the client invocation for the ephemeral probe container. No password is
// passed and none is available: the proxy on 127.0.0.1 accepts the local connection and authenticates
// upstream itself, which is the property under test.
func keylessClientArgv(engine, user, dbName string, port int, sql string) []string {
	if engine == keylessEngineMySQL {
		return []string{
			"mysql", "--protocol=TCP", "--host=127.0.0.1", fmt.Sprintf("--port=%d", port),
			"--user=" + user, "--database=" + dbName, "--batch", "--skip-column-names", "--execute=" + sql,
		}
	}
	return []string{
		"psql", "--host=127.0.0.1", fmt.Sprintf("--port=%d", port),
		"--username=" + user, "--dbname=" + dbName,
		"--no-password", "--tuples-only", "--no-align", "--command=" + sql,
	}
}

// keylessClientError reports whether the client's output is a failure rather than a result, and
// returns the failing line. psql prints "psql: error: …" or "ERROR:  …"/"FATAL:  …"; the mysql client
// prints "ERROR 1045 (28000): …". A connection the proxy refused upstream looks exactly like this.
func keylessClientError(out string) (string, bool) {
	for _, raw := range strings.Split(out, "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "psql: error") || strings.HasPrefix(line, "ERROR:") ||
			strings.HasPrefix(line, "FATAL:") || strings.HasPrefix(line, "ERROR ") {
			return line, true
		}
	}
	return "", false
}

// parseProbeValue pulls the canary out of the client's stdout. Both clients print the selected value
// on its own line; everything else (NOTICE lines, CREATE TABLE acknowledgements) is discarded.
//
// The LAST non-empty line is the answer, and an empty result is an error rather than an empty string:
// comparing "" against a digest would be a comparison that can never fail informatively.
func parseProbeValue(stdout string) (string, error) {
	lines := strings.Split(strings.TrimSpace(stdout), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		v := strings.TrimSpace(lines[i])
		if v == "" {
			continue
		}
		// Client chatter, not a row.
		if strings.HasPrefix(v, "CREATE") || strings.HasPrefix(v, "INSERT") ||
			strings.HasPrefix(v, "NOTICE") || strings.HasPrefix(v, "Query OK") ||
			strings.HasPrefix(v, "REPLACE") || v == "v" {
			continue
		}
		return v, nil
	}
	return "", fmt.Errorf("the query returned no row — a connection that reads nothing proves nothing")
}

// ── proof summary ─────────────────────────────────────────────────────────────────────────────

// keylessSummary is the machine-readable record folded into the proof bundle. Names, verdicts and
// durations only — never the canary, never a token.
type keylessSummary struct {
	Feature  string `json:"feature"`
	Provider string `json:"provider"`
	Engine   string `json:"engine"`
	Database string `json:"database"`
	// ConnectedDB is the database the probe opened — the environment's database-name output, which
	// can differ from the binding's target name above (Azure: <project>_<environment>).
	ConnectedDB    string `json:"connected_database,omitempty"`
	Service        string `json:"service"`
	Mechanism      string `json:"mechanism,omitempty"`
	DecisionWired  bool   `json:"decision_wired"`
	BootstrapRan   bool   `json:"bootstrap_job_complete"`
	WorkloadReady  bool   `json:"workload_ready"`
	NoPasswordSeen bool   `json:"no_password_material"`
	QueryPassed    bool   `json:"password_free_query"`
	DwellSeconds   int    `json:"rotation_dwell_seconds"`
	SurvivedDwell  bool   `json:"session_survived_token_ttl"`
	FreshMintOK    bool   `json:"new_connection_after_dwell"`
	ScopeDenied    bool   `json:"unscoped_identity_denied"`
	Verdict        string `json:"verdict"`
	Detail         string `json:"detail,omitempty"`
}

// keylessSummaryJSON renders the summary for the proof bundle.
func keylessSummaryJSON(s keylessSummary) ([]byte, error) {
	s.Feature = "keyless-db-auth"
	return json.MarshalIndent(s, "", "  ")
}

// ── the Azure database server's network posture (#1450) ──────────────────────────────────────

// azureDBModulePath is the Azure database module, relative to the repository root. The keyless
// scenario's Azure cells provision through it, so its servers' privacy is part of what an azure
// keyless run claims.
const azureDBModulePath = "infra/templates/project/azure/modules/azure-db/main.tf"

// azureDBPrivacyAttr is one server resource's "this server has no public endpoint" attribute. The two
// engines spell it differently in azurerm 4.x — PostgreSQL takes a bool with an `_enabled` suffix,
// MySQL a string enum without one — which is exactly why each is pinned by its own literal rather
// than one shared name.
type azureDBPrivacyAttr struct {
	resourceType string
	attr         string
	want         string
}

// azureDBPrivacyAttrs lists every server resource the azure-db module declares and the literal that
// keeps it private. TestAzureDBPrivacyCoversEveryServer fails when the module gains a
// `*_flexible_server` resource this list does not name, so a third engine cannot arrive unpinned.
var azureDBPrivacyAttrs = []azureDBPrivacyAttr{
	{resourceType: "azurerm_postgresql_flexible_server", attr: "public_network_access_enabled", want: "false"},
	{resourceType: "azurerm_mysql_flexible_server", attr: "public_network_access", want: `"Disabled"`},
}

// maskHCL returns src with every comment and every string's CONTENTS (including interpolations
// inside it) replaced by spaces. Offsets and newlines are preserved, so a position found in the mask
// indexes the same byte in src. Braces and `=` signs that survive the mask are therefore structural,
// which is what lets the attribute reader below count block depth without an HCL parser (test/e2e's
// go.mod does not require one directly, and the tidy guard would reject adding it here).
//
// It REFUSES a heredoc rather than guessing at one: a heredoc body is free text, so any brace inside
// it would be miscounted, and a reader that miscounts reports a short block that looks clean.
func maskHCL(src string) (string, error) {
	out := []byte(src)
	blank := func(from, to int) {
		for k := from; k < to && k < len(out); k++ {
			if out[k] != '\n' {
				out[k] = ' '
			}
		}
	}
	// Each frame is a string (true) or an interpolation inside one (false); interpolation frames carry
	// their own brace depth so `${ { a = 1 } }` closes on the right brace.
	type frame struct {
		str   bool
		depth int
	}
	var stack []frame
	for i := 0; i < len(src); i++ {
		c := src[i]
		inString := len(stack) > 0 && stack[len(stack)-1].str
		if inString {
			switch {
			case c == '\\':
				blank(i, i+2)
				i++
			case c == '"':
				stack = stack[:len(stack)-1]
			case (c == '$' || c == '%') && i+1 < len(src) && src[i+1] == '{':
				blank(i, i+2)
				stack = append(stack, frame{})
				i++
			default:
				blank(i, i+1)
			}
			continue
		}
		inInterp := len(stack) > 0
		switch {
		case c == '#' || (c == '/' && i+1 < len(src) && src[i+1] == '/'):
			end := strings.IndexByte(src[i:], '\n')
			if end < 0 {
				end = len(src) - i
			}
			blank(i, i+end)
			i += end - 1
		case c == '/' && i+1 < len(src) && src[i+1] == '*':
			end := strings.Index(src[i+2:], "*/")
			if end < 0 {
				return "", fmt.Errorf("unterminated /* comment at byte %d", i)
			}
			blank(i, i+2+end+2)
			i += 2 + end + 1
		case c == '<' && i+1 < len(src) && src[i+1] == '<':
			return "", fmt.Errorf("heredoc at byte %d: this reader cannot count braces inside one, so it refuses rather than misreading the block", i)
		case c == '"':
			stack = append(stack, frame{str: true})
		case inInterp && c == '{':
			stack[len(stack)-1].depth++
			blank(i, i+1)
		case inInterp && c == '}':
			if stack[len(stack)-1].depth == 0 {
				stack = stack[:len(stack)-1]
			} else {
				stack[len(stack)-1].depth--
			}
			blank(i, i+1)
		case inInterp:
			blank(i, i+1)
		}
	}
	if len(stack) > 0 {
		return "", fmt.Errorf("unterminated string or interpolation at end of file")
	}
	return string(out), nil
}

// hclAttrLine matches an attribute assignment at the start of a masked line. `==` is excluded so a
// comparison inside a multi-line expression is not read as an assignment.
var hclAttrLine = regexp.MustCompile(`^[ \t]*([A-Za-z_][A-Za-z0-9_-]*)[ \t]*=([^=]|$)`)

// hclResourceTopLevelAttrs returns the attributes assigned DIRECTLY in the body of every
// `resource "<resourceType>" "<name>"` block in src, as name → raw value expressions (one per block
// that assigns it, so a duplicate block shows up as two values). Attributes inside nested blocks
// (`storage { … }`, a `dynamic` block's `content`) are not top-level and are not returned: an
// attribute that only exists under a `dynamic` block is conditional, and a posture that holds only
// sometimes is not the posture this reader is asked about.
//
// It also returns how many such blocks it found, because "found no block" must never read as "the
// block has no such attribute" — the caller refuses a count it did not expect.
func hclResourceTopLevelAttrs(src, resourceType string) (map[string][]string, int, error) {
	masked, err := maskHCL(src)
	if err != nil {
		return nil, 0, err
	}
	// The header is matched on the ORIGINAL text (the mask blanks the type label) and then confirmed
	// against the mask, so a header quoted inside a comment or a string is not counted.
	header := regexp.MustCompile(`(?m)^resource[ \t]+"` + regexp.QuoteMeta(resourceType) + `"[ \t]+"[^"\n]*"[ \t]*\{`)
	attrs := map[string][]string{}
	blocks := 0
	for _, loc := range header.FindAllStringIndex(src, -1) {
		if !strings.HasPrefix(masked[loc[0]:], "resource") {
			continue
		}
		blocks++
		open := loc[1] - 1
		depth := 0
		end := -1
		for k := open; k < len(masked); k++ {
			switch masked[k] {
			case '{':
				depth++
			case '}':
				depth--
			}
			if depth == 0 {
				end = k
				break
			}
		}
		if end < 0 {
			return nil, blocks, fmt.Errorf("resource %q at byte %d never closes", resourceType, loc[0])
		}
		// Walk the body line by line, tracking the depth at each line's start.
		depth = 1
		for pos := open + 1; pos < end; {
			nl := strings.IndexByte(masked[pos:end], '\n')
			lineEnd := end
			if nl >= 0 {
				lineEnd = pos + nl
			}
			line := masked[pos:lineEnd]
			if depth == 1 {
				if m := hclAttrLine.FindStringSubmatchIndex(line); m != nil {
					name := line[m[2]:m[3]]
					eq := strings.IndexByte(line[m[3]:], '=') + m[3]
					valEnd := len(strings.TrimRight(line, " \t\r"))
					attrs[name] = append(attrs[name], strings.TrimSpace(src[pos+eq+1:pos+valEnd]))
				}
			}
			depth += strings.Count(line, "{") - strings.Count(line, "}")
			pos = lineEnd + 1
		}
	}
	return attrs, blocks, nil
}

// azureDBPrivacyProblems reports every way the azure-db module's servers fail to STATE that they
// are private: a server block missing or duplicated, the privacy attribute absent, assigned twice,
// set to anything but its private literal, or present only inside a nested block. Each server must
// also be VNet-integrated (`delegated_subnet_id`), because a disabled public endpoint on a server
// with no private one is an unreachable database, not a private one.
//
// This checks what the module DECLARES. What Azure actually reports for a provisioned server is only
// observed by a real apply — the maintainer-run azure·mysql keyless scenario.
func azureDBPrivacyProblems(src string) []string {
	var problems []string
	for _, p := range azureDBPrivacyAttrs {
		attrs, blocks, err := hclResourceTopLevelAttrs(src, p.resourceType)
		if err != nil {
			problems = append(problems, fmt.Sprintf("%s: %v", p.resourceType, err))
			continue
		}
		if blocks != 1 {
			problems = append(problems, fmt.Sprintf("%s: found %d resource blocks, want exactly 1 — the reader vouches only for the one server it expects", p.resourceType, blocks))
			continue
		}
		switch got := attrs[p.attr]; {
		case len(got) == 0:
			problems = append(problems, fmt.Sprintf("%s does not set %s at the top level of its body — the server's privacy is whatever the service defaults it to", p.resourceType, p.attr))
		case len(got) > 1:
			problems = append(problems, fmt.Sprintf("%s sets %s %d times", p.resourceType, p.attr, len(got)))
		case got[0] != p.want:
			problems = append(problems, fmt.Sprintf("%s sets %s = %s, want %s", p.resourceType, p.attr, got[0], p.want))
		}
		if len(attrs["delegated_subnet_id"]) != 1 {
			problems = append(problems, fmt.Sprintf("%s is not VNet-integrated (no top-level delegated_subnet_id) — with its public endpoint disabled it would be unreachable", p.resourceType))
		}
	}
	return problems
}
