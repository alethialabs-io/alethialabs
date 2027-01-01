// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// goldenBindings is the golden app's binding shape (test/e2e/fixtures/golden-app): web reads
// DATABASE_URL, REDIS_URL and a bucket.
func goldenBindings() []types.ServiceBinding {
	return []types.ServiceBinding{
		{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}, Inject: []types.ServiceBindingInjection{
			{Env: "DATABASE_URL", From: types.ServiceBindingFacetConnectionString},
			{Env: "PGHOST", From: types.ServiceBindingFacetEndpoint},
			{Env: "PGPORT", From: types.ServiceBindingFacetPort},
			{Env: "PGDATABASE", From: types.ServiceBindingFacetDatabase},
			{Env: "PGUSER", From: types.ServiceBindingFacetUsername},
			{Env: "PGPASSWORD", From: types.ServiceBindingFacetPassword},
		}},
		{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}, Inject: []types.ServiceBindingInjection{
			{Env: "REDIS_URL", From: types.ServiceBindingFacetConnectionString},
		}},
	}
}

// fullOutputs are the outputs each beta cloud's template emits for one database and one cache.
var fullOutputs = map[string]map[string]string{
	"aws": {
		"rds_cluster_endpoint":               "orders.cluster-abc.eu-west-1.rds.amazonaws.com",
		"rds_database_name":                  "app",
		"rds_master_credentials_secret_name": "rds!cluster-abc",
		"redis_primary_endpoint_address":     "master.cache.abc.euw1.cache.amazonaws.com",
		"redis_credentials_secret_name":      "redis-euw1-dev-shop",
	},
	"azure": {
		"azure_db_fqdn":                       "shop-dev.postgres.database.azure.com",
		"azure_db_name":                       "app",
		"azure_db_credentials_secret_name":    "binding-database-credentials",
		"azure_cache_hostname":                "shop-dev.swedencentral.redis.azure.net",
		"azure_cache_port":                    "10000",
		"azure_cache_credentials_secret_name": "binding-cache-credentials",
	},
	"gcp": {
		"cloud_sql_ip":                 "10.20.0.3",
		"cloud_sql_database":           "app",
		"cloud_sql_credentials_secret": "shop-dev-db-credentials",
		"memorystore_host":             "10.20.0.4",
		"memorystore_port":             "6379",
	},
}

// secretRefsOf returns "secret/key" for every secretKeyRef a resolution renders.
func secretRefsOf(r bindingResolution) []string {
	var out []string
	for _, s := range r.secretEnv {
		out = append(out, s.SecretName+"/"+s.SecretKey)
	}
	return out
}

// TestBindings_NoSecretReferenceWithoutItsExternalSecret is the D5 guard: on every cloud, with and
// without the credential outputs, every secretKeyRef the renderer emits names a key the ExternalSecret
// renderer writes for the same binding, from the same inputs the provisioner passes it.
func TestBindings_NoSecretReferenceWithoutItsExternalSecret(t *testing.T) {
	for _, provider := range []string{"aws", "azure", "gcp", "hetzner", "alibaba", ""} {
		for _, withOutputs := range []bool{true, false} {
			outputs := map[string]string{}
			if withOutputs {
				outputs = fullOutputs[provider]
			}
			opts := Options{Provider: provider, Outputs: outputs}
			r := resolveBindings("web", opts, goldenBindings())
			written := map[string]bool{}
			for _, b := range goldenBindings() {
				y, _, err := RenderExternalSecret(ExternalSecretParams{
					ServiceName:        "web",
					Target:             b.Target,
					Provider:           provider,
					RemoteKey:          outputs[CredentialSecretOutputKey(provider, string(b.Target.Kind))],
					Facets:             CredentialFacetNames(b),
					ConnectionTemplate: ConnectionStringTemplate(provider, b.Target, outputs, nil),
				})
				if err != nil {
					t.Fatal(err)
				}
				for _, f := range CredentialFacetNames(b) {
					if renderedKey(y, f) {
						written[BindingSecretName("web", b.Target)+"/"+f] = true
					}
				}
			}
			for _, ref := range secretRefsOf(r) {
				if !written[ref] {
					t.Errorf("%s (outputs=%v): the workload references %s but no ExternalSecret writes it", provider, withOutputs, ref)
				}
			}
		}
	}
}

// renderedKey reports whether an ExternalSecret YAML writes Secret key `facet`: in the template when
// it has one, else as a data secretKey.
func renderedKey(y, facet string) bool {
	if y == "" {
		return false
	}
	if strings.Contains(y, "    template:\n") {
		return strings.Contains(y, "\n        "+facet+": ")
	}
	return strings.Contains(y, "- secretKey: "+facet+"\n")
}

// TestBindings_GoldenAppResolvesOnAWSAndAzure: with the outputs the templates emit, the golden app's
// Postgres and Redis bindings resolve to every env it reads on AWS and Azure, credentials by
// reference only.
func TestBindings_GoldenAppResolvesOnAWSAndAzure(t *testing.T) {
	for _, provider := range []string{"aws", "azure"} {
		r := resolveBindings("web", Options{Provider: provider, Outputs: fullOutputs[provider]}, goldenBindings())
		if len(r.unresolved) != 0 {
			t.Fatalf("%s: unresolved %v", provider, r.unresolved)
		}
		want := map[string]bool{"web-database-postgres/connection_string": true, "web-database-postgres/username": true, "web-database-postgres/password": true, "web-cache-redis/connection_string": true}
		for _, ref := range secretRefsOf(r) {
			delete(want, ref)
		}
		if len(want) != 0 {
			t.Errorf("%s: missing secret references %v", provider, want)
		}
		plain := map[string]string{}
		for _, e := range r.env {
			plain[e.Name] = e.Value
		}
		if plain["PGDATABASE"] != "app" || plain["PGHOST"] == "" || plain["PGPORT"] != "5432" {
			t.Errorf("%s: plain env %v", provider, plain)
		}
	}
}

// TestBindings_CachePortPerCloud: Azure Managed Redis listens on 10000 (TLS only), not 6379.
func TestBindings_CachePortPerCloud(t *testing.T) {
	port := []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}, Inject: []types.ServiceBindingInjection{{Env: "REDIS_PORT", From: types.ServiceBindingFacetPort}}}}
	for provider, want := range map[string]string{"aws": "6379", "azure": "10000", "gcp": "6379"} {
		r := resolveBindings("web", Options{Provider: provider}, port)
		if len(r.env) != 1 || r.env[0].Value != want {
			t.Errorf("%s cache port = %v, want %s", provider, r.env, want)
		}
	}
}

// TestConnectionStringTemplate pins each cloud's connection string: TLS for both clouds' Redis,
// sslmode=require for Postgres, credentials only as template references, and nothing composed from
// a malformed output.
func TestConnectionStringTemplate(t *testing.T) {
	db := types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}
	cache := types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}
	cases := []struct {
		provider string
		target   types.ServiceBindingTarget
		want     string
	}{
		{"aws", db, "postgresql://{{ .username | urlquery }}:{{ .password | urlquery }}@orders.cluster-abc.eu-west-1.rds.amazonaws.com:5432/app?sslmode=require"},
		{"aws", cache, "rediss://{{ .username | urlquery }}:{{ .password | urlquery }}@master.cache.abc.euw1.cache.amazonaws.com:6379"},
		{"azure", db, "postgresql://{{ .username | urlquery }}:{{ .password | urlquery }}@shop-dev.postgres.database.azure.com:5432/app?sslmode=require"},
		{"azure", cache, "rediss://{{ .username | urlquery }}:{{ .password | urlquery }}@shop-dev.swedencentral.redis.azure.net:10000"},
		{"gcp", db, "postgresql://{{ .username | urlquery }}:{{ .password | urlquery }}@10.20.0.3:5432/app?sslmode=require"},
		{"gcp", cache, ""},
		{"hetzner", db, ""},
	}
	for _, c := range cases {
		if got := ConnectionStringTemplate(c.provider, c.target, fullOutputs[c.provider], nil); got != c.want {
			t.Errorf("%s %s:\n got %q\nwant %q", c.provider, c.target.Kind, got, c.want)
		}
	}
	mysql := []types.ProjectDatabaseConfig{{Name: "postgres", EngineFamily: engineMySQL}}
	if got := ConnectionStringTemplate("aws", db, fullOutputs["aws"], mysql); !strings.HasPrefix(got, "mysql://") || !strings.Contains(got, ":3306/app") || strings.Contains(got, "sslmode") {
		t.Errorf("mysql template = %q", got)
	}
	bad := map[string]string{"rds_cluster_endpoint": "x{{ .password }}", "rds_database_name": "app", "rds_master_credentials_secret_name": "s"}
	if got := ConnectionStringTemplate("aws", db, bad, nil); got != "" {
		t.Errorf("a host carrying template syntax must not be composed, got %q", got)
	}
}

// TestBindings_KeylessConnectionStringIsPlainAndPasswordless: a keyless database's DATABASE_URL points
// at the local auth proxy, names the identity and holds no password — it used to be dropped silently.
func TestBindings_KeylessConnectionStringIsPlainAndPasswordless(t *testing.T) {
	iam := true
	opts := Options{Provider: "aws", Databases: []types.ProjectDatabaseConfig{{Name: "postgres", IamAuth: &iam}}, RunnerImage: "ghcr.io/alethialabs-io/runner@sha256:abc",
		Outputs: map[string]string{"rds_cluster_endpoint": "orders.cluster-abc.eu-west-1.rds.amazonaws.com", "rds_database_name": "app", "rds_iam_auth_irsa_arn": "arn:aws:iam::111122223333:role/app", "aws_region": "eu-west-1"}}
	b := []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}, Inject: []types.ServiceBindingInjection{{Env: "DATABASE_URL", From: types.ServiceBindingFacetConnectionString}}}}
	r := resolveBindings("web", opts, b)
	if len(r.secretEnv) != 0 {
		t.Fatalf("keyless must reference no Secret, got %v", r.secretEnv)
	}
	if len(r.unresolved) != 0 {
		t.Fatalf("unresolved %v", r.unresolved)
	}
	if len(r.env) != 1 || !strings.HasPrefix(r.env[0].Value, "postgresql://alethia_app@127.0.0.1:5432/app") || strings.Contains(r.env[0].Value, ":@") {
		t.Errorf("keyless DATABASE_URL = %v", r.env)
	}
}

// TestBindings_UnbindableKindsFailClosedWithTheirSentence: a Hetzner database or cache, and a bucket on
// every cloud, are omitted whole with the sentence the plan-time gate refuses with.
func TestBindings_UnbindableKindsFailClosedWithTheirSentence(t *testing.T) {
	bucket := types.ServiceBinding{Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "uploads"}, Inject: []types.ServiceBindingInjection{{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint}}}
	for _, provider := range []string{"hetzner", "gcp"} {
		r := resolveBindings("web", Options{Provider: provider, Outputs: fullOutputs[provider]}, []types.ServiceBinding{bucket})
		if len(r.env)+len(r.secretEnv) != 0 || len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], bucketUnavailableReason(provider)) {
			t.Errorf("%s bucket: env=%v secret=%v unresolved=%v", provider, r.env, r.secretEnv, r.unresolved)
		}
	}
	// AWS and Azure build the identity (#10824); without its output the binding still fails closed,
	// whole, and says why — never a bucket name with no identity behind it.
	for _, provider := range []string{"aws", "azure"} {
		r := resolveBindings("web", Options{Provider: provider, Outputs: fullOutputs[provider]}, []types.ServiceBinding{bucket})
		if len(r.env)+len(r.secretEnv)+len(r.conventionalEnv) != 0 || r.saName != "" || len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], BucketIdentityOutput) {
			t.Errorf("%s bucket without its identity output: env=%v secret=%v sa=%q unresolved=%v", provider, r.env, r.secretEnv, r.saName, r.unresolved)
		}
	}
}

// TestBindings_HetznerKeepsThePortAndDropsOnlyWhatCannotResolve: a Hetzner database or cache binding
// behaves as it did before #10683 — the conventional port is set — except that the credential
// references to a Secret nobody writes are gone (the pod used to sit in CreateContainerConfigError),
// and every omitted facet names the reason.
func TestBindings_HetznerKeepsThePortAndDropsOnlyWhatCannotResolve(t *testing.T) {
	r := resolveBindings("web", Options{Provider: "hetzner"}, goldenBindings())
	if len(r.secretEnv) != 0 {
		t.Errorf("hetzner must reference no Secret, got %v", r.secretEnv)
	}
	if len(r.env) != 1 || r.env[0].Name != "PGPORT" || r.env[0].Value != "5432" {
		t.Errorf("hetzner plain env = %v, want only PGPORT=5432", r.env)
	}
	// DATABASE_URL, PGHOST, PGDATABASE, PGUSER, PGPASSWORD and REDIS_URL: six facets, each named.
	if len(r.unresolved) != 6 {
		t.Fatalf("unresolved = %v", r.unresolved)
	}
	for _, u := range r.unresolved {
		if !strings.Contains(u, hetznerDataBindingUnbuilt) {
			t.Errorf("reason missing the Hetzner sentence: %s", u)
		}
	}
}

// TestBindingProblems_OnlyABucketRefuses: every problem but a bucket binding is a plan warning, so a
// design that deployed before #10683 still plans; its warning says what the service will not receive.
func TestBindingProblems_OnlyABucketRefuses(t *testing.T) {
	svc := []types.ProjectServiceConfig{{Name: "web", Bindings: append(goldenBindings(),
		types.ServiceBinding{Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "uploads"}, Inject: []types.ServiceBindingInjection{{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint}}})}}
	got := BindingProblems("hetzner", svc, nil, nil)
	refused := 0
	for _, p := range got {
		if p.Refuse {
			refused++
			if p.Target.Kind != bindingKindBucket {
				t.Errorf("a non-bucket problem refuses: %+v", p)
			}
			continue
		}
		if !strings.HasPrefix(p.Warning(), `service "web" will not receive `+p.Env+" (binding to ") {
			t.Errorf("warning = %q", p.Warning())
		}
	}
	if refused != 1 || len(got) != 7 {
		t.Errorf("refused=%d problems=%d: %+v", refused, len(got), got)
	}
}

// TestBindingFacetProblem pins the plan-time table against what the render resolves.
func TestBindingFacetProblem(t *testing.T) {
	db := types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}
	cache := types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}
	bucket := types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "uploads"}
	cases := []struct {
		name     string
		provider string
		target   types.ServiceBindingTarget
		facet    types.ServiceBindingFacet
		engine   string
		keyless  bool
		want     string // "" = allowed; otherwise a substring of the refusal
	}{
		{"aws db url", "aws", db, types.ServiceBindingFacetConnectionString, "", false, ""},
		{"aws redis url", "aws", cache, types.ServiceBindingFacetConnectionString, "redis", false, ""},
		{"aws valkey password", "aws", cache, types.ServiceBindingFacetPassword, "valkey", false, "Valkey"},
		{"aws valkey endpoint", "aws", cache, types.ServiceBindingFacetEndpoint, "valkey", false, ""},
		{"azure redis url", "azure", cache, types.ServiceBindingFacetConnectionString, "", false, ""},
		{"gcp cache password", "gcp", cache, types.ServiceBindingFacetPassword, "", false, "Memorystore"},
		{"gcp db password", "gcp", db, types.ServiceBindingFacetPassword, "", false, ""},
		{"cache database", "aws", cache, types.ServiceBindingFacetDatabase, "", false, "no database name"},
		{"value facet", "aws", db, types.ServiceBindingFacetValue, "", false, "secret binding"},
		{"keyless url", "aws", db, types.ServiceBindingFacetConnectionString, "postgres", true, ""},
		{"hetzner db", "hetzner", db, types.ServiceBindingFacetEndpoint, "", false, "On Hetzner"},
		{"aws bucket", "aws", bucket, types.ServiceBindingFacetEndpoint, "", false, ""},
		{"azure bucket", "azure", bucket, types.ServiceBindingFacetEndpoint, "", false, ""},
		{"aws bucket password", "aws", bucket, types.ServiceBindingFacetPassword, "", false, "the service's own identity is its credential"},
		{"azure bucket port", "azure", bucket, types.ServiceBindingFacetPort, "", false, "the service's own identity is its credential"},
		{"hetzner bucket", "hetzner", bucket, types.ServiceBindingFacetEndpoint, "", false, "created by hand in the Hetzner Console"},
		{"gcp bucket", "gcp", bucket, types.ServiceBindingFacetEndpoint, "", false, "not for GCP yet"},
		{"alibaba db is the render's call", "alibaba", db, types.ServiceBindingFacetPassword, "", false, ""},
		{"byo target is the render's call", "hetzner", types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "x", Address: "module.db.x"}, types.ServiceBindingFacetPassword, "", false, ""},
		{"queue is its lane's call", "aws", types.ServiceBindingTarget{Kind: types.ServiceBindingKindQueue, Name: "q"}, types.ServiceBindingFacetEndpoint, "", false, ""},
	}
	for _, c := range cases {
		got := BindingFacetProblem(c.provider, c.target, c.facet, c.engine, c.keyless)
		if (c.want == "") != (got == "") || (c.want != "" && !strings.Contains(got, c.want)) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

// TestBindingProblems_NoBindingsNoProblems: a design with no bindings is untouched by the gate.
func TestBindingProblems_NoBindingsNoProblems(t *testing.T) {
	if got := BindingProblems("aws", []types.ProjectServiceConfig{{Name: "web"}}, nil, nil); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
	svc := []types.ProjectServiceConfig{{Name: "web", Bindings: []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "uploads"}}}}}
	if got := BindingProblems("hetzner", svc, nil, nil); len(got) != 1 || got[0].Env != "" || !got[0].Refuse {
		t.Fatalf("a bucket binding with no injection is still refused where no identity is built, got %v", got)
	}
	// Where the identity is built, a binding with no injection still gets the identity and the
	// conventional env, so it reaches the bucket and is not a problem.
	if got := BindingProblems("aws", svc, nil, nil); len(got) != 0 {
		t.Fatalf("aws builds the identity, got %v", got)
	}
}

// TestRenderExternalSecret_ConnectionTemplate: the connection string is composed by an ESO template;
// username and password are fetched for it even when not injected, and only requested keys are written.
func TestRenderExternalSecret_ConnectionTemplate(t *testing.T) {
	target := types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}
	y, skipped, err := RenderExternalSecret(ExternalSecretParams{ServiceName: "web", Namespace: "default", Target: target, Provider: "azure", RemoteKey: "binding-cache-credentials",
		Facets: []string{"connection_string"}, ConnectionTemplate: ConnectionStringTemplate("azure", target, fullOutputs["azure"], nil)})
	if err != nil || len(skipped) != 0 {
		t.Fatalf("err=%v skipped=%v", err, skipped)
	}
	for _, want := range []string{
		"    template:\n      engineVersion: v2\n      data:\n        connection_string: \"rediss://{{ .username | urlquery }}:{{ .password | urlquery }}@shop-dev.swedencentral.redis.azure.net:10000\"\n",
		"- secretKey: password\n      remoteRef:\n        key: binding-cache-credentials\n        property: password\n",
		"- secretKey: username\n",
	} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %q in\n%s", want, y)
		}
	}
	if strings.Contains(y, "\n        username: ") || strings.Contains(y, "\n        password: ") {
		t.Errorf("only the requested facet is written to the Secret:\n%s", y)
	}
	// Without a template the facet is reported, never written empty.
	y, skipped, _ = RenderExternalSecret(ExternalSecretParams{ServiceName: "web", Target: target, Provider: "azure", RemoteKey: "k", Facets: []string{"connection_string"}})
	if y != "" || len(skipped) != 1 {
		t.Errorf("no template: yaml=%q skipped=%v", y, skipped)
	}
}

// TestBindings_CredentialCloudsHaveAStore: every cloud whose table names a credential output has an
// ESO ClusterSecretStore, which is why firstClassCredentialGap need not check for one.
func TestBindings_CredentialCloudsHaveAStore(t *testing.T) {
	for _, provider := range []string{"aws", "azure", "gcp", "hetzner", "alibaba", "civo", ""} {
		for _, kind := range []string{"database", "cache"} {
			if CredentialSecretOutputKey(provider, kind) != "" && StoreNameFor(provider) == "" {
				t.Errorf("%s %s has a credential output but no secret store", provider, kind)
			}
		}
	}
}

// TestBindings_RenderTimeGaps covers the render-time reasons a credential or plain facet is left out.
func TestBindings_RenderTimeGaps(t *testing.T) {
	db := types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}
	bind := func(f types.ServiceBindingFacet) []types.ServiceBinding {
		return []types.ServiceBinding{{Target: db, Inject: []types.ServiceBindingInjection{{Env: "X", From: f}}}}
	}
	// A database name that is not a plain identifier composes no connection string.
	out := map[string]string{}
	for k, v := range fullOutputs["aws"] {
		out[k] = v
	}
	out["rds_database_name"] = "app name"
	r := resolveBindings("web", Options{Provider: "aws", Outputs: out}, bind(types.ServiceBindingFacetConnectionString))
	if len(r.secretEnv) != 0 || len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], "compose the connection string") {
		t.Errorf("malformed db name: secret=%v unresolved=%v", r.secretEnv, r.unresolved)
	}
	// `value` on a database is not in its credential secret.
	r = resolveBindings("web", Options{Provider: "aws", Outputs: fullOutputs["aws"]}, bind(types.ServiceBindingFacetValue))
	if len(r.secretEnv) != 0 || len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], `has no "value"`) {
		t.Errorf("value facet: secret=%v unresolved=%v", r.secretEnv, r.unresolved)
	}
	// A cloud with no credential output for the kind names itself.
	r = resolveBindings("web", Options{Provider: "gcp", Outputs: fullOutputs["gcp"]}, []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}, Inject: []types.ServiceBindingInjection{{Env: "P", From: types.ServiceBindingFacetPassword}}}})
	if len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], "Google Cloud provisions no credential secret") {
		t.Errorf("gcp cache password: %v", r.unresolved)
	}
	// A keyless database whose name output is missing gets no DATABASE_URL, and says so.
	iam := true
	opts := Options{Provider: "aws", Databases: []types.ProjectDatabaseConfig{{Name: "postgres", IamAuth: &iam}}, RunnerImage: "ghcr.io/alethialabs-io/runner@sha256:abc",
		Outputs: map[string]string{"rds_cluster_endpoint": "orders.cluster-abc.eu-west-1.rds.amazonaws.com", "rds_iam_auth_irsa_arn": "arn:aws:iam::111122223333:role/app", "aws_region": "eu-west-1"}}
	r = resolveBindings("web", opts, bind(types.ServiceBindingFacetConnectionString))
	if len(r.env) != 0 || len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], "database name is not in the outputs") {
		t.Errorf("keyless without db name: env=%v unresolved=%v", r.env, r.unresolved)
	}
	// A BYO-IaC target never gets a composed connection string.
	if got := ConnectionStringTemplate("aws", types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "x", Address: "module.db.x"}, fullOutputs["aws"], nil); got != "" {
		t.Errorf("BYO template = %q", got)
	}
}

// TestProviderLabel pins how reasons name a cloud.
func TestProviderLabel(t *testing.T) {
	for in, want := range map[string]string{"aws": "AWS", "azure": "Azure", "gcp": "Google Cloud", "hetzner": "Hetzner", "alibaba": "Alibaba Cloud", "": "an unknown cloud", "civo": "civo"} {
		if got := providerLabel(in); got != want {
			t.Errorf("providerLabel(%q) = %q, want %q", in, got, want)
		}
	}
}

// TestBindingFacetProblem_Edges covers the table's remaining answers.
func TestBindingFacetProblem_Edges(t *testing.T) {
	db := types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}
	if got := BindingFacetProblem("aws", db, types.ServiceBindingFacetDatabase, "", false); got != "" {
		t.Errorf("database facet on a database = %q", got)
	}
	if got := BindingFacetProblem("aws", db, types.ServiceBindingFacet("shoe_size"), "", false); !strings.Contains(got, "not one a binding can inject") {
		t.Errorf("unknown facet = %q", got)
	}
	if got := BindingFacetProblem("aws", types.ServiceBindingTarget{Kind: "widget", Name: "w"}, types.ServiceBindingFacetEndpoint, "", false); got != "" {
		t.Errorf("unknown kind = %q", got)
	}
	if got := BindingFacetProblem("aws", types.ServiceBindingTarget{Kind: types.ServiceBindingKindSecret, Name: "s"}, types.ServiceBindingFacetValue, "", false); got != "" {
		t.Errorf("secret kind = %q", got)
	}
	hzCache := types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}
	if got := BindingFacetProblem("hetzner", hzCache, types.ServiceBindingFacetPort, "", false); got != "" {
		t.Errorf("hetzner port = %q, want it to resolve", got)
	}
	if got := BindingFacetProblem("hetzner", hzCache, types.ServiceBindingFacetValue, "", false); got != valueFacetIsSecretOnly {
		t.Errorf("hetzner value = %q", got)
	}
	if got := BindingFacetProblem("hetzner", hzCache, types.ServiceBindingFacetDatabase, "", false); got != cacheHasNoDatabaseName {
		t.Errorf("hetzner cache database = %q", got)
	}
	if got := bucketUnavailableReason("civo"); !strings.Contains(got, "not built for this cloud") {
		t.Errorf("default bucket reason = %q", got)
	}
}

// TestBindingProblems_ReadsEnginesFromTheDesign: the gate takes a cache's engine and a database's
// keyless mark from the design, so a Valkey cache's password is refused on AWS and a keyless
// database's connection string is not.
func TestBindingProblems_ReadsEnginesFromTheDesign(t *testing.T) {
	iam := true
	svc := []types.ProjectServiceConfig{{Name: "web", Bindings: []types.ServiceBinding{
		{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}, Inject: []types.ServiceBindingInjection{{Env: "DATABASE_URL", From: types.ServiceBindingFacetConnectionString}}},
		{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindCache, Name: "redis"}, Inject: []types.ServiceBindingInjection{{Env: "REDIS_PASSWORD", From: types.ServiceBindingFacetPassword}}},
		{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindSecret, Name: "s"}, Inject: []types.ServiceBindingInjection{{Env: "S", From: types.ServiceBindingFacetValue}}},
	}}}
	got := BindingProblems("aws", svc, []types.ProjectDatabaseConfig{{Name: "postgres", IamAuth: &iam}}, []types.ProjectCacheConfig{{Name: "redis", Engine: types.CacheEngineValkey}})
	if len(got) != 1 || got[0].Env != "REDIS_PASSWORD" || got[0].Reason != awsValkeyCredentialUnbuilt {
		t.Fatalf("got %+v", got)
	}
}

// TestRenderExternalSecret_FacetNotInSecret: a facet the cloud secret lacks is reported, never written.
func TestRenderExternalSecret_FacetNotInSecret(t *testing.T) {
	y, skipped, err := RenderExternalSecret(ExternalSecretParams{ServiceName: "web", Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"}, Provider: "aws", RemoteKey: "k", Facets: []string{"value"}})
	if err != nil || y != "" || len(skipped) != 1 || !strings.Contains(skipped[0], `facet "value" is not in the aws master secret`) {
		t.Errorf("yaml=%q skipped=%v err=%v", y, skipped, err)
	}
}
