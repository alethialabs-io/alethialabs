// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"reflect"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// bucketBoundDesign: web bound to assets, worker bound to nothing, both in one project.
func bucketBoundDesign() *types.ProjectConfig {
	return &types.ProjectConfig{
		StorageBuckets: []types.ProjectStorageBucketConfig{{Name: "assets"}, {Name: "reports"}},
		Services: []types.ProjectServiceConfig{
			{Name: "web", Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{Kind: "bucket", Name: "assets"},
				Inject: []types.ServiceBindingInjection{{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint}},
			}}},
			{Name: "worker"},
		},
	}
}

// TestBucketBindingsTfvar_OnlyTheBoundServiceWithItsOwnSubject: the tfvar names web alone, with the
// ServiceAccount the renderer emits and only the bucket it is bound to. worker — a second service in
// the same project — is in no entry, so no identity trusts it.
func TestBucketBindingsTfvar_OnlyTheBoundServiceWithItsOwnSubject(t *testing.T) {
	got := bucketBindingsTfvar(bucketBoundDesign())
	want := map[string]interface{}{
		"web": map[string]interface{}{
			"namespace":       "default",
			"service_account": "web-bucket",
			"buckets":         map[string]interface{}{"assets": "read-write"},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("bucket_bindings = %#v, want %#v", got, want)
	}
}

// TestBucketBindingsTfvar_WrittenOnlyWhenBound is the zero-diff promise at the tfvars layer: a design
// with no bucket binding writes no `bucket_bindings` key at all on either cloud, so its tfvars — and so
// its plan — are what they were before #10824. A bound design writes it on AWS and Azure.
func TestBucketBindingsTfvar_WrittenOnlyWhenBound(t *testing.T) {
	unbound := bucketBoundDesign()
	unbound.Services[0].Bindings = nil
	for _, p := range []CloudProvider{&awsProvider{}, &azureProvider{}} {
		if _, ok := p.ProviderTfvars(unbound)["bucket_bindings"]; ok {
			t.Errorf("%T: a design with no bucket binding must write no bucket_bindings key", p)
		}
		if _, ok := p.ProviderTfvars(bucketBoundDesign())["bucket_bindings"]; !ok {
			t.Errorf("%T: a bound design must write bucket_bindings", p)
		}
	}
}

// TestBucketBindingsTfvar_IgnoresBringYourOwnBuckets: a bucket from a customer's own module has no
// template identity.
func TestBucketBindingsTfvar_IgnoresBringYourOwnBuckets(t *testing.T) {
	c := bucketBoundDesign()
	c.Services[0].Bindings[0].Target.Address = "module.storage.aws_s3_bucket.this"
	if got := bucketBindingsTfvar(c); len(got) != 0 {
		t.Fatalf("a bring-your-own bucket must build no identity, got %v", got)
	}
}
