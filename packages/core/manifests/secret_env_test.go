// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

const secretEnvTestEnv = "11111111-2222-3333-4444-555555555555"

// iamOn is a keyless (IAM-auth) database flag.
var iamOn = true

// TestSecretEnvRefMatchesTheDatabase pins SecretEnvRef to the console's generated `ref` column. The
// expected strings were computed by Postgres from SECRET_ENV_REF_SQL
// (apps/console/lib/db/schema/service-secret-env.ts) for the raw service name "Web Api": if either side
// changes alone, a reference the console stores would no longer be the one the renderer accepts.
func TestSecretEnvRefMatchesTheDatabase(t *testing.T) {
	cases := map[string]string{
		SecretEnvStoreAzure: "alethia-11111111222233334444555555555555-84c1e3c15e5e46d77f064a6f56db79dc-981cedf17c882f80f481ebfb6f169036",
		SecretEnvStoreAWS:   "alethia/11111111-2222-3333-4444-555555555555/84c1e3c15e5e46d77f064a6f56db79dc/STRIPE_KEY",
		"vault":             "alethia/11111111-2222-3333-4444-555555555555/84c1e3c15e5e46d77f064a6f56db79dc/STRIPE_KEY",
	}
	for store, want := range cases {
		if got := SecretEnvRef(store, secretEnvTestEnv, "Web Api", "STRIPE_KEY"); got != want {
			t.Errorf("%s: got %q, want the database's %q", store, got, want)
		}
		if !secretEnvRefRe.MatchString(want) {
			t.Errorf("%s: the render's reference grammar refuses the database's own reference %q", store, want)
		}
	}
	if SecretEnvRef("gcp_secret_manager", secretEnvTestEnv, "web", "K") != "" {
		t.Error("an unknown store must yield no reference")
	}
}

// secretDesign is web with two secret variables (and a bucket binding when withBucket), plus worker
// with none.
func secretDesign(store string, withBucket bool) []types.ProjectServiceConfig {
	web := types.ProjectServiceConfig{
		Name: "web", Type: "deployment", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/web:1"},
		SecretEnv: []types.ServiceSecretEnvVar{
			{Name: "STRIPE_KEY", Ref: SecretEnvRef(store, secretEnvTestEnv, "web", "STRIPE_KEY")},
			{Name: "API_TOKEN", Ref: SecretEnvRef(store, secretEnvTestEnv, "web", "API_TOKEN")},
		},
	}
	if withBucket {
		web.Bindings = []types.ServiceBinding{{
			Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "assets"},
			Inject: []types.ServiceBindingInjection{{Env: "UPLOADS_BUCKET", From: types.ServiceBindingFacetEndpoint}},
		}}
	}
	return []types.ProjectServiceConfig{web, {Name: "worker", Type: "deployment", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/worker:1"}}}
}

// awsSecretOutputs is the identity output the AWS template writes for web with both secrets granted.
func awsSecretOutputs(withBucket bool) string {
	buckets := `{}`
	if withBucket {
		buckets = `{"assets":"demo-s3-ew1-production-assets"}`
	}
	return `{"web":{"role_arn":"arn:aws:iam::111122223333:role/aks-bkt-web-0a1b2c3d","region":"eu-west-1","buckets":` + buckets + `,"secrets":["` +
		SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "web", "API_TOKEN") + `","` +
		SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "web", "STRIPE_KEY") + `"]}}`
}

// azureSecretOutputs is the identity output the Azure template writes for web with both secrets granted.
func azureSecretOutputs() string {
	return `{"web":{"client_id":"00000000-0000-0000-0000-0000000000dd","account":null,"buckets":{},"vault_uri":"https://kv-demo-prod.vault.azure.net/","tenant_id":"00000000-0000-0000-0000-0000000000ee","secrets":["` +
		SecretEnvRef(SecretEnvStoreAzure, secretEnvTestEnv, "web", "API_TOKEN") + `","` +
		SecretEnvRef(SecretEnvStoreAzure, secretEnvTestEnv, "web", "STRIPE_KEY") + `"]}}`
}

// TestSecretEnv_AWS: web runs as its own ServiceAccount, annotated with its own role; its pod takes each
// variable from the Secret its own ExternalSecret writes, through a namespaced SecretStore that
// authenticates as that ServiceAccount. worker gets none of it.
func TestSecretEnv_AWS(t *testing.T) {
	apps, skipped, _ := FromServices(secretDesign(SecretEnvStoreAWS, false), Options{
		Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv,
		Outputs: map[string]string{BucketIdentityOutput: awsSecretOutputs(false)},
	})
	if len(skipped) != 0 {
		t.Fatalf("nothing should be skipped, got %v", skipped)
	}
	web := appByName(t, apps, "web")
	if web.ServiceAccount != "web-bucket" || web.ServiceAccountAnnotations["eks.amazonaws.com/role-arn"] != "arn:aws:iam::111122223333:role/aks-bkt-web-0a1b2c3d" {
		t.Fatalf("web must run as its own annotated ServiceAccount, got %q %v", web.ServiceAccount, web.ServiceAccountAnnotations)
	}
	want := []AppSecretEnv{{Env: "API_TOKEN", SecretName: "web-secret-env", SecretKey: "API_TOKEN"}, {Env: "STRIPE_KEY", SecretName: "web-secret-env", SecretKey: "STRIPE_KEY"}}
	if len(web.SecretEnv) != 2 || web.SecretEnv[0] != want[0] || web.SecretEnv[1] != want[1] {
		t.Fatalf("secret env = %+v, want %+v", web.SecretEnv, want)
	}
	yaml, err := RenderApp(web)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{
		"kind: SecretStore\nmetadata:\n  name: web-secret-env\n  namespace: default",
		"    aws:\n      service: SecretsManager\n      region: \"eu-west-1\"\n      auth:\n        jwt:\n          serviceAccountRef:\n            name: web-bucket",
		"  secretStoreRef:\n    name: web-secret-env\n    kind: SecretStore",
		"    - secretKey: STRIPE_KEY\n      remoteRef:\n        key: \"alethia/" + secretEnvTestEnv + "/",
		"secretKeyRef:\n                  name: web-secret-env\n                  key: STRIPE_KEY",
	} {
		if !strings.Contains(yaml, s) {
			t.Errorf("render lacks %q:\n%s", s, yaml)
		}
	}
	if strings.Contains(yaml, "ClusterSecretStore") {
		t.Error("a service's secret variables must never be read through the shared ClusterSecretStore")
	}
	worker := appByName(t, apps, "worker")
	if worker.SecretEnvStore != nil || len(worker.SecretEnv) != 0 || worker.ServiceAccount != "" {
		t.Errorf("worker has no secret variable and must get none of the wiring, got %+v", worker)
	}
}

// TestSecretEnv_Azure: the same on Azure, through the pod-labelled workload identity and the
// environment's Key Vault in the identity's tenant.
func TestSecretEnv_Azure(t *testing.T) {
	apps, skipped, _ := FromServices(secretDesign(SecretEnvStoreAzure, false), Options{
		Namespace: "default", Provider: providerAzure, EnvironmentID: secretEnvTestEnv,
		Outputs: map[string]string{BucketIdentityOutput: azureSecretOutputs()},
	})
	if len(skipped) != 0 {
		t.Fatalf("nothing should be skipped, got %v", skipped)
	}
	web := appByName(t, apps, "web")
	if web.ServiceAccountAnnotations["azure.workload.identity/client-id"] != "00000000-0000-0000-0000-0000000000dd" || web.PodLabels[azureWorkloadIdentityLabel] != "true" {
		t.Fatalf("web must carry its own workload identity, got %v %v", web.ServiceAccountAnnotations, web.PodLabels)
	}
	yaml, err := RenderApp(web)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{
		"    azurekv:\n      authType: WorkloadIdentity\n      vaultUrl: \"https://kv-demo-prod.vault.azure.net\"\n      tenantId: \"00000000-0000-0000-0000-0000000000ee\"\n      serviceAccountRef:\n        name: web-bucket",
		"key: \"alethia-11111111222233334444555555555555-",
	} {
		if !strings.Contains(yaml, s) {
			t.Errorf("render lacks %q:\n%s", s, yaml)
		}
	}
}

// TestSecretEnv_SharesTheBucketIdentity: a service bound to a bucket and with secret variables runs as
// ONE ServiceAccount carrying both.
func TestSecretEnv_SharesTheBucketIdentity(t *testing.T) {
	apps, skipped, _ := FromServices(secretDesign(SecretEnvStoreAWS, true), Options{
		Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv,
		Outputs: map[string]string{BucketIdentityOutput: awsSecretOutputs(true)},
	})
	if len(skipped) != 0 {
		t.Fatalf("nothing should be skipped, got %v", skipped)
	}
	web := appByName(t, apps, "web")
	if web.ServiceAccount != "web-bucket" || web.SecretEnvStore == nil || web.SecretEnvStore.ServiceAccount != "web-bucket" {
		t.Fatalf("one service, one ServiceAccount: got pod %q, store %+v", web.ServiceAccount, web.SecretEnvStore)
	}
	found := false
	for _, e := range web.Env {
		found = found || (e.Name == "UPLOADS_BUCKET" && e.Value == "demo-s3-ew1-production-assets")
	}
	if !found || len(web.SecretEnv) != 2 {
		t.Errorf("both the bucket and the secret variables must be wired, got env %+v secret %+v", web.Env, web.SecretEnv)
	}
}

// TestSecretEnv_FailsClosed: whenever a piece is missing or not the service's own, the service gets NO
// secret variable, NO store and NO ExternalSecret (never a secretKeyRef to a Secret nothing writes), and
// the reason is reported.
func TestSecretEnv_FailsClosed(t *testing.T) {
	aws := func(o string) map[string]string { return map[string]string{BucketIdentityOutput: o} }
	otherEnv := SecretEnvRef(SecretEnvStoreAWS, "99999999-2222-3333-4444-555555555555", "web", "STRIPE_KEY")
	otherSvc := SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "worker", "STRIPE_KEY")
	oneGranted := `{"web":{"role_arn":"arn:aws:iam::111122223333:role/r","region":"eu-west-1","buckets":{},"secrets":["` + SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "web", "STRIPE_KEY") + `"]}}`
	cases := map[string]struct {
		opts   Options
		mutate func([]types.ProjectServiceConfig)
	}{
		"no environment":    {opts: Options{Namespace: "default", Provider: providerAWS, Outputs: aws(awsSecretOutputs(false))}},
		"no output":         {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv}},
		"not json":          {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws("{")}},
		"no record":         {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(`{"worker":{}}`)}},
		"not yet granted":   {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(oneGranted)}},
		"bad arn":           {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(`{"web":{"role_arn":"x\ny: z","region":"eu-west-1"}}`)}},
		"bad vault":         {opts: Options{Namespace: "default", Provider: providerAzure, EnvironmentID: secretEnvTestEnv, Outputs: aws(strings.Replace(azureSecretOutputs(), "kv-demo-prod.vault.azure.net", "evil.example.com", 1))}},
		"other namespace":   {opts: Options{Namespace: "apps", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(awsSecretOutputs(false))}},
		"hetzner":           {opts: Options{Namespace: "default", Provider: providerHetzner, EnvironmentID: secretEnvTestEnv}},
		"gcp":               {opts: Options{Namespace: "default", Provider: providerGCP, EnvironmentID: secretEnvTestEnv}},
		"another env's":     {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(awsSecretOutputs(false))}, mutate: func(s []types.ProjectServiceConfig) { s[0].SecretEnv[1].Ref = otherEnv }},
		"another service's": {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(awsSecretOutputs(false))}, mutate: func(s []types.ProjectServiceConfig) { s[0].SecretEnv[1].Ref = otherSvc }},
		"repeated name":     {opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(awsSecretOutputs(false))}, mutate: func(s []types.ProjectServiceConfig) { s[0].SecretEnv[0] = s[0].SecretEnv[1] }},
		"keyless db": {
			opts: Options{Namespace: "default", Provider: providerAWS, EnvironmentID: secretEnvTestEnv, Outputs: aws(awsSecretOutputs(false)),
				Databases: []types.ProjectDatabaseConfig{{Name: "main", Engine: "postgres", IamAuth: &iamOn}}},
			mutate: func(s []types.ProjectServiceConfig) {
				s[0].Bindings = []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: "database", Name: "main"}}}
			},
		},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			svcs := secretDesign(SecretEnvStoreAWS, false)
			if c.opts.Provider == providerAzure {
				svcs = secretDesign(SecretEnvStoreAzure, false)
			}
			if c.mutate != nil {
				c.mutate(svcs)
			}
			apps, skipped, _ := FromServices(svcs, c.opts)
			web := appByName(t, apps, "web")
			if web.SecretEnvStore != nil || len(web.SecretEnv) != 0 {
				t.Fatalf("web must get no secret wiring, got store %+v env %+v", web.SecretEnvStore, web.SecretEnv)
			}
			yaml, err := RenderApp(web)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(yaml, "secret-env") {
				t.Errorf("no secret-env object or reference may be rendered:\n%s", yaml)
			}
			reported := false
			for _, s := range skipped {
				reported = reported || strings.Contains(s, "secret environment variables of web")
			}
			if !reported {
				t.Errorf("the omission must be reported, got %v", skipped)
			}
		})
	}
}

// TestSecretEnv_RenderRefusesAForeignReference: the template is never handed a reference outside the
// grammar SecretEnvRef produces, even if a caller builds the App by hand.
func TestSecretEnv_RenderRefusesAForeignReference(t *testing.T) {
	a := App{Name: "web", Namespace: "default", Image: "ghcr.io/acme/web:1", SecretEnvStore: &secretEnvStoreSpec{
		Provider: providerAWS, ServiceAccount: "web-bucket", Region: "eu-west-1",
		Entries: []secretEnvEntry{{Env: "K", Ref: "prod/shared/db-password"}},
	}}
	if _, err := RenderApp(a); err == nil {
		t.Fatal("a reference outside the secret-variable grammar must be refused")
	}
}

// TestSecretEnvServices_IsWhatTheRendererExpects: the tfvar's names are exactly the references the
// renderer requires the identity to be granted, and a design without secret variables yields nothing.
func TestSecretEnvServices_IsWhatTheRendererExpects(t *testing.T) {
	got := SecretEnvServices(secretDesign(SecretEnvStoreAWS, false), secretEnvTestEnv, providerAWS)
	want := []string{SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "web", "API_TOKEN"), SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "web", "STRIPE_KEY")}
	if len(got) != 1 || len(got["web"]) != 2 || got["web"][0] != want[0] || got["web"][1] != want[1] {
		t.Fatalf("got %v, want web → %v", got, want)
	}
	for _, c := range []struct{ env, provider string }{{"", providerAWS}, {secretEnvTestEnv, providerHetzner}, {secretEnvTestEnv, providerGCP}} {
		if n := len(SecretEnvServices(secretDesign(SecretEnvStoreAWS, false), c.env, c.provider)); n != 0 {
			t.Errorf("%+v: want nothing, got %d", c, n)
		}
	}
	if n := len(SecretEnvServices(bucketDesign(), secretEnvTestEnv, providerAWS)); n != 0 {
		t.Errorf("a design with no secret variable must yield nothing, got %d", n)
	}
}

// TestSecretEnvProblems: the plan refuses each case the renderer would omit, and nothing for a design
// without secret variables.
func TestSecretEnvProblems(t *testing.T) {
	if p := SecretEnvProblems(providerHetzner, secretEnvTestEnv, bucketDesign(), nil); len(p) != 0 {
		t.Fatalf("no secret variable, no problem: got %v", p)
	}
	if p := SecretEnvProblems(providerAWS, secretEnvTestEnv, secretDesign(SecretEnvStoreAWS, false), nil); len(p) != 0 {
		t.Fatalf("a valid design must pass, got %v", p)
	}
	hz := SecretEnvProblems(providerHetzner, secretEnvTestEnv, secretDesign(SecretEnvStoreAWS, false), nil)
	if len(hz) != 1 || hz[0].Reason != types.DesignFieldUnavailableReason("service", "secret_env", types.CloudProviderHetzner) {
		t.Fatalf("Hetzner must be refused with the contract's sentence, got %v", hz)
	}
	foreign := secretDesign(SecretEnvStoreAWS, false)
	foreign[0].SecretEnv[0].Ref = SecretEnvRef(SecretEnvStoreAWS, secretEnvTestEnv, "worker", "STRIPE_KEY")
	if p := SecretEnvProblems(providerAWS, secretEnvTestEnv, foreign, nil); len(p) != 1 || p[0].Variable != "STRIPE_KEY" {
		t.Fatalf("another service's reference must be refused, got %v", p)
	}
	// An AWS reference on Azure is not the service's entry in that store.
	if p := SecretEnvProblems(providerAzure, secretEnvTestEnv, secretDesign(SecretEnvStoreAWS, false), nil); len(p) != 2 {
		t.Fatalf("a reference into another cloud's store must be refused, got %v", p)
	}
	keyless := secretDesign(SecretEnvStoreAWS, false)
	keyless[0].Bindings = []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: "database", Name: "main"}}}
	if p := SecretEnvProblems(providerAWS, secretEnvTestEnv, keyless, []types.ProjectDatabaseConfig{{Name: "main", Engine: "postgres", IamAuth: &iamOn}}); len(p) != 1 {
		t.Fatalf("a keyless database beside secret variables must be refused, got %v", p)
	}
}

// TestSecretEnvProblems_NamesAndUnknownClouds: an invalid or repeated variable name is refused by name,
// a cloud the contract does not list still gets a sentence, and each problem reads as one sentence
// naming the service and, where there is one, the variable.
func TestSecretEnvProblems_NamesAndUnknownClouds(t *testing.T) {
	bad := secretDesign(SecretEnvStoreAWS, false)
	bad[0].SecretEnv = append(bad[0].SecretEnv, types.ServiceSecretEnvVar{Name: "9LIVES", Ref: "x"}, bad[0].SecretEnv[0])
	p := SecretEnvProblems(providerAWS, secretEnvTestEnv, bad, nil)
	if len(p) != 2 || p[0].Variable != "9LIVES" || p[1].Variable != "STRIPE_KEY" {
		t.Fatalf("want the invalid and the repeated name refused, got %v", p)
	}
	if s := p[0].String(); !strings.Contains(s, `service "web", secret variable 9LIVES:`) {
		t.Errorf("a variable's problem must name the service and the variable: %q", s)
	}
	civo := SecretEnvProblems("civo", secretEnvTestEnv, secretDesign(SecretEnvStoreAWS, false), nil)
	if len(civo) != 1 || civo[0].Reason == "" || civo[0].Variable != "" {
		t.Fatalf("a cloud the contract does not list must still be refused with a sentence, got %v", civo)
	}
	if s := civo[0].String(); !strings.HasPrefix(s, `service "web": `) {
		t.Errorf("a service's problem must name the service: %q", s)
	}
	_, skipped, _ := FromServices(secretDesign(SecretEnvStoreAWS, false), Options{Namespace: "default", Provider: "civo", EnvironmentID: secretEnvTestEnv})
	found := false
	for _, s := range skipped {
		found = found || strings.Contains(s, "builds no secret store")
	}
	if !found {
		t.Errorf("the render must report a cloud with no store, got %v", skipped)
	}
}

// TestMergeSecretEnvResolution_OneServiceAccount: if the pod already runs as another ServiceAccount, the
// secret wiring is dropped and reported rather than half-applied.
func TestMergeSecretEnvResolution_OneServiceAccount(t *testing.T) {
	r := bindingResolution{saName: "db-keyless"}
	sec := secretEnvResolution{saName: "web-bucket", store: &secretEnvStoreSpec{}, secretEnv: []AppSecretEnv{{Env: "K"}}}
	if got := mergeSecretEnvResolution(&r, sec, "web"); got != nil || len(r.secretEnv) != 0 || r.saName != "db-keyless" {
		t.Fatalf("a second ServiceAccount must drop the secret wiring, got store %v env %v sa %q", got, r.secretEnv, r.saName)
	}
	if len(r.unresolved) != 1 || !strings.Contains(r.unresolved[0], "one ServiceAccount") {
		t.Errorf("the drop must be reported, got %v", r.unresolved)
	}
}
