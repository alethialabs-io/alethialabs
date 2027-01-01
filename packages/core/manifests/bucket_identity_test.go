// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// bucketDesign is two services in one project: web bound to the assets bucket, worker bound to
// nothing. The isolation tests below ask what worker is given.
func bucketDesign() []types.ProjectServiceConfig {
	return []types.ProjectServiceConfig{
		{
			Name: "web", Type: "deployment", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/web:1"},
			Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "assets"},
				Inject: []types.ServiceBindingInjection{{Env: "UPLOADS_BUCKET", From: types.ServiceBindingFacetEndpoint}},
			}},
		},
		{Name: "worker", Type: "deployment", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/worker:1"}},
	}
}

const (
	awsBucketOutputs   = `{"web":{"role_arn":"arn:aws:iam::111122223333:role/aks-bkt-web-0a1b2c3d","region":"eu-west-1","buckets":{"assets":"demo-s3-ew1-production-assets"}}}`
	azureBucketOutputs = `{"web":{"client_id":"00000000-0000-0000-0000-0000000000dd","account":"stdemoprod","buckets":{"assets":"assets"}}}`
)

// appByName finds one rendered app.
func appByName(t *testing.T, apps []App, name string) App {
	t.Helper()
	for _, a := range apps {
		if a.Name == name {
			return a
		}
	}
	t.Fatalf("no app %q rendered", name)
	return App{}
}

// TestBucketIdentity_AWS: web runs as its own ServiceAccount annotated with its own role, gets the
// bucket name and the region, and no secret env. worker gets none of it.
func TestBucketIdentity_AWS(t *testing.T) {
	apps, skipped, _ := FromServices(bucketDesign(), Options{Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: awsBucketOutputs}})
	for _, s := range skipped {
		if strings.Contains(s, "bucket") {
			t.Fatalf("unexpected bucket report: %s", s)
		}
	}
	web := appByName(t, apps, "web")
	if web.ServiceAccount != "web-bucket" || web.ServiceAccountAnnotations["eks.amazonaws.com/role-arn"] != "arn:aws:iam::111122223333:role/aks-bkt-web-0a1b2c3d" {
		t.Fatalf("web must run as web-bucket annotated with its role, got %q %v", web.ServiceAccount, web.ServiceAccountAnnotations)
	}
	for name, want := range map[string]string{"UPLOADS_BUCKET": "demo-s3-ew1-production-assets", "S3_BUCKET": "demo-s3-ew1-production-assets", "AWS_REGION": "eu-west-1"} {
		if got, _ := envValue(web.Env, name); got != want {
			t.Errorf("web env %s = %q, want %q", name, got, want)
		}
	}
	if len(web.SecretEnv) != 0 {
		t.Fatalf("a bucket binding must inject no secret, got %v", web.SecretEnv)
	}
	for _, e := range web.Env {
		if strings.Contains(e.Name, "ACCESS_KEY") || strings.Contains(e.Name, "SECRET") {
			t.Fatalf("a bucket binding must inject no key, got %s", e.Name)
		}
	}

	worker := appByName(t, apps, "worker")
	if worker.ServiceAccount == "web-bucket" || len(worker.ServiceAccountAnnotations) != 0 {
		t.Fatalf("worker must not run as web's bucket identity, got %q %v", worker.ServiceAccount, worker.ServiceAccountAnnotations)
	}
	if _, ok := envValue(worker.Env, "S3_BUCKET"); ok {
		t.Fatal("worker is bound to no bucket and must be given none")
	}
}

// TestBucketIdentity_Azure: the client id on the ServiceAccount, the workload-identity label on the
// ServiceAccount AND the pod, account and container as plain env.
func TestBucketIdentity_Azure(t *testing.T) {
	apps, _, _ := FromServices(bucketDesign(), Options{Namespace: "default", Provider: providerAzure, Outputs: map[string]string{BucketIdentityOutput: azureBucketOutputs}})
	web := appByName(t, apps, "web")
	if web.ServiceAccount != "web-bucket" || web.ServiceAccountAnnotations["azure.workload.identity/client-id"] != "00000000-0000-0000-0000-0000000000dd" {
		t.Fatalf("web must run as web-bucket annotated with its client id, got %q %v", web.ServiceAccount, web.ServiceAccountAnnotations)
	}
	if web.PodLabels[azureWorkloadIdentityLabel] != "true" || web.ServiceAccountLabels[azureWorkloadIdentityLabel] != "true" {
		t.Fatalf("the workload-identity label must be on the pod and the ServiceAccount, got pod=%v sa=%v", web.PodLabels, web.ServiceAccountLabels)
	}
	for name, want := range map[string]string{"UPLOADS_BUCKET": "assets", "AZURE_STORAGE_CONTAINER": "assets", "AZURE_STORAGE_ACCOUNT": "stdemoprod"} {
		if got, _ := envValue(web.Env, name); got != want {
			t.Errorf("web env %s = %q, want %q", name, got, want)
		}
	}
	worker := appByName(t, apps, "worker")
	if worker.PodLabels[azureWorkloadIdentityLabel] != "" || worker.ServiceAccount == "web-bucket" {
		t.Fatal("worker must not be labelled for, or run as, web's identity")
	}
}

// TestBucketIdentity_FailsClosed: with the output missing, naming no record for the service, or
// carrying a value of the wrong shape, nothing of the bucket wiring is rendered and the reason is
// reported. Above all the pod is not handed a bucket name without its identity.
func TestBucketIdentity_FailsClosed(t *testing.T) {
	cases := map[string]Options{
		"no output":      {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{}},
		"not json":       {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: "{"}},
		"no record":      {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: `{"other":{}}`}},
		"bad arn":        {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: `{"web":{"role_arn":"arn:aws:iam::1:role/x\ninjected: true","region":"eu-west-1","buckets":{"assets":"b-1"}}}`}},
		"bad bucket":     {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: `{"web":{"role_arn":"arn:aws:iam::111122223333:role/r","region":"eu-west-1","buckets":{"assets":"Not A Bucket"}}}`}},
		"bad client id":  {Namespace: "default", Provider: providerAzure, Outputs: map[string]string{BucketIdentityOutput: `{"web":{"client_id":"nope","account":"stdemo","buckets":{"assets":"assets"}}}`}},
		"other ns":       {Namespace: "apps", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: awsBucketOutputs}},
		"hetzner":        {Namespace: "default", Provider: providerHetzner},
		"gcp":            {Namespace: "default", Provider: providerGCP},
		"unknown bucket": {Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: `{"web":{"role_arn":"arn:aws:iam::111122223333:role/r","region":"eu-west-1","buckets":{}}}`}},
	}
	for name, opts := range cases {
		apps, skipped, _ := FromServices(bucketDesign(), opts)
		web := appByName(t, apps, "web")
		if web.ServiceAccount == "web-bucket" || len(web.ServiceAccountAnnotations) != 0 || len(web.PodLabels) != 0 {
			t.Errorf("%s: no identity may be rendered, got sa=%q ann=%v pod=%v", name, web.ServiceAccount, web.ServiceAccountAnnotations, web.PodLabels)
		}
		for _, e := range []string{"UPLOADS_BUCKET", "S3_BUCKET", "AWS_REGION", "AZURE_STORAGE_ACCOUNT", "AZURE_STORAGE_CONTAINER"} {
			if _, ok := envValue(web.Env, e); ok {
				t.Errorf("%s: %s must not be rendered without the identity", name, e)
			}
		}
		if !strings.Contains(strings.Join(skipped, "\n"), "bucket") {
			t.Errorf("%s: the omission must be reported, got %v", name, skipped)
		}
	}
}

// TestBucketIdentity_ConventionalEnvNeverOverrides: the conventional name is added only when the
// service does not set it itself, and only for a single bucket.
func TestBucketIdentity_ConventionalEnvNeverOverrides(t *testing.T) {
	svcs := bucketDesign()
	svcs[0].Env = []types.ServiceEnvVar{{Name: "AWS_REGION", Value: "us-east-1"}}
	svcs[0].Bindings[0].Inject = []types.ServiceBindingInjection{{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint}}
	apps, _, _ := FromServices(svcs, Options{Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: awsBucketOutputs}})
	web := appByName(t, apps, "web")
	counts := map[string]int{}
	for _, e := range web.Env {
		counts[e.Name]++
	}
	if counts["AWS_REGION"] != 1 || counts["S3_BUCKET"] != 1 {
		t.Fatalf("each name must appear once, got %v", counts)
	}
	if v, _ := envValue(web.Env, "AWS_REGION"); v != "us-east-1" {
		t.Fatalf("the service's own AWS_REGION must win, got %q", v)
	}
}

// TestBucketIdentity_OnlyTheEndpointFacet: a bucket hands over its name only.
func TestBucketIdentity_OnlyTheEndpointFacet(t *testing.T) {
	svcs := bucketDesign()
	svcs[0].Bindings[0].Inject = append(svcs[0].Bindings[0].Inject, types.ServiceBindingInjection{Env: "BUCKET_PASSWORD", From: types.ServiceBindingFacetPassword})
	apps, skipped, _ := FromServices(svcs, Options{Namespace: "default", Provider: providerAWS, Outputs: map[string]string{BucketIdentityOutput: awsBucketOutputs}})
	web := appByName(t, apps, "web")
	if _, ok := envValue(web.Env, "BUCKET_PASSWORD"); ok || len(web.SecretEnv) != 0 {
		t.Fatal("a password facet on a bucket must render nothing")
	}
	if !strings.Contains(strings.Join(skipped, "\n"), bucketFacetOnlyEndpoint) {
		t.Fatalf("the omitted facet must be reported, got %v", skipped)
	}
}

// TestBucketBoundServices_AndTheSubjectTheTemplateTrusts: the services the provider writes into the
// tfvar are exactly the bound ones, and each one's ServiceAccount is the one the renderer emits — the
// literal subject the identity trusts.
func TestBucketBoundServices_AndTheSubjectTheTemplateTrusts(t *testing.T) {
	got := BucketBoundServices(bucketDesign())
	if len(got) != 1 || len(got["web"]) != 1 || got["web"][0] != "assets" {
		t.Fatalf("only web is bound, to assets; got %v", got)
	}
	if BucketIdentityServiceAccount("web") != "web-bucket" || BucketIdentityServiceAccount("Web_App") != "web-app-bucket" {
		t.Fatal("the ServiceAccount is the rendered service name + -bucket")
	}
	byo := []types.ProjectServiceConfig{{Name: "x", Bindings: []types.ServiceBinding{{Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "b", Address: "module.b.aws_s3_bucket.this"}}}}}
	if len(BucketBoundServices(byo)) != 0 {
		t.Fatal("a bring-your-own bucket gets no template identity")
	}
}

// TestBucketBindingProblems refuses a bucket the design lacks and a bucket next to a keyless database
// on the same service, on the clouds that build identities only.
func TestBucketBindingProblems(t *testing.T) {
	svcs := bucketDesign()
	if p := BucketBindingProblems(providerAWS, svcs, []types.ProjectStorageBucketConfig{{Name: "assets"}}, nil); len(p) != 0 {
		t.Fatalf("a bound, existing bucket is fine: %v", p)
	}
	if p := BucketBindingProblems(providerAWS, svcs, nil, nil); len(p) != 1 || !p[0].Refuse || !strings.Contains(p[0].Reason, `no bucket named "assets"`) {
		t.Fatalf("a missing bucket must be refused: %v", p)
	}
	iam := true
	svcs[0].Bindings = append(svcs[0].Bindings, types.ServiceBinding{Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "db"}})
	p := BucketBindingProblems(providerAzure, svcs, []types.ProjectStorageBucketConfig{{Name: "assets"}}, []types.ProjectDatabaseConfig{{Name: "db", IamAuth: &iam}})
	if len(p) != 1 || !p[0].Refuse || !strings.Contains(p[0].Reason, "keyless") {
		t.Fatalf("a bucket next to a keyless database must be refused: %v", p)
	}
	if p := BucketBindingProblems(providerHetzner, svcs, nil, nil); p != nil {
		t.Fatalf("Hetzner's refusal is the per-facet table's, not this one's: %v", p)
	}
}

// TestBucketUnavailableMatchesTheDesignContract: the sentence the plan refuses a bucket binding with
// on each cloud is the one the design contract shows, word for word, and a cloud that builds the
// identity is in neither table.
func TestBucketUnavailableMatchesTheDesignContract(t *testing.T) {
	var contract map[types.CloudProvider]string
	for _, b := range types.DesignContractBindingTargets {
		if b.Kind == bindingKindBucket {
			contract = b.Unavailable
		}
	}
	if len(contract) != len(bucketBindingUnavailable) {
		t.Fatalf("contract names %d clouds, the renderer %d", len(contract), len(bucketBindingUnavailable))
	}
	for cloud, sentence := range bucketBindingUnavailable {
		if contract[types.CloudProvider(cloud)] != sentence {
			t.Errorf("%s: contract %q, renderer %q", cloud, contract[types.CloudProvider(cloud)], sentence)
		}
		if BucketIdentityBuilt(cloud) {
			t.Errorf("%s builds the identity and must not carry a refusal", cloud)
		}
	}
}

// TestBucketIdentityNamespaceMatchesTheTemplates: the namespace the templates put in each identity's
// trust subject is the namespace the renderer emits the ServiceAccount into. If they drifted, every
// bound service would be refused by its own identity.
func TestBucketIdentityNamespaceMatchesTheTemplates(t *testing.T) {
	local := regexp.MustCompile(`(?m)^\s*bucket_identity_namespace\s*=\s*"([^"]*)"`)
	for _, cloud := range []string{"aws", "azure"} {
		src, err := os.ReadFile("../../../infra/templates/project/" + cloud + "/bucket_identity.tf")
		if err != nil {
			t.Fatalf("%s: %v", cloud, err)
		}
		m := local.FindSubmatch(src)
		if m == nil {
			t.Fatalf("%s: bucket_identity.tf defines no literal local.bucket_identity_namespace", cloud)
		}
		if string(m[1]) != BucketIdentityNamespace {
			t.Errorf("%s: template trusts namespace %q, the renderer emits into %q", cloud, m[1], BucketIdentityNamespace)
		}
	}
}
