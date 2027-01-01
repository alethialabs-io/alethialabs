// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// bindingDesign is a design with one service bound to one target through the given injections.
func bindingDesign(kind types.ServiceBindingKind, inj ...types.ServiceBindingInjection) *types.ProjectConfig {
	name := map[types.ServiceBindingKind]string{types.ServiceBindingKindDatabase: "postgres", types.ServiceBindingKindCache: "redis"}[kind]
	if name == "" {
		name = "uploads"
	}
	return &types.ProjectConfig{
		Databases:      []types.ProjectDatabaseConfig{{Name: "postgres"}},
		Caches:         []types.ProjectCacheConfig{{Name: "redis", Engine: types.CacheEngineRedis}},
		StorageBuckets: []types.ProjectStorageBucketConfig{{Name: "uploads"}},
		Services: []types.ProjectServiceConfig{{Name: "web", Bindings: []types.ServiceBinding{{
			Target: types.ServiceBindingTarget{Kind: kind, Name: name},
			Inject: inj,
		}}}},
	}
}

// TestValidateBindings refuses a bucket binding before anything is provisioned, and passes everything
// else: the golden app's Postgres and Redis on AWS and Azure resolve, and what does not resolve
// elsewhere is a plan warning (TestBindingPlanWarnings).
func TestValidateBindings(t *testing.T) {
	url := types.ServiceBindingInjection{Env: "DATABASE_URL", From: types.ServiceBindingFacetConnectionString}
	redisURL := types.ServiceBindingInjection{Env: "REDIS_URL", From: types.ServiceBindingFacetConnectionString}
	bucket := types.ServiceBindingInjection{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint}
	cases := []struct {
		name   string
		cloud  string
		config *types.ProjectConfig
		want   string // "" = accepted
	}{
		{"no bindings", "aws", &types.ProjectConfig{Services: []types.ProjectServiceConfig{{Name: "web"}}}, ""},
		{"aws postgres url", "aws", bindingDesign(types.ServiceBindingKindDatabase, url), ""},
		{"aws redis url", "aws", bindingDesign(types.ServiceBindingKindCache, redisURL), ""},
		{"azure postgres url", "azure", bindingDesign(types.ServiceBindingKindDatabase, url), ""},
		{"azure redis url", "azure", bindingDesign(types.ServiceBindingKindCache, redisURL), ""},
		// Reported in the plan as a warning, not refused: these designs deployed before #10683.
		{"gcp redis url warns", "gcp", bindingDesign(types.ServiceBindingKindCache, redisURL), ""},
		{"hetzner postgres warns", "hetzner", bindingDesign(types.ServiceBindingKindDatabase, url), ""},
		// #10824: AWS and Azure build a per-service identity, so a bucket binding plans there.
		{"aws bucket", "aws", bindingDesign("bucket", bucket), ""},
		{"azure bucket", "azure", bindingDesign("bucket", bucket), ""},
		{"aws bucket the design lacks", "aws", withoutBuckets(bindingDesign("bucket", bucket)), `no bucket named "uploads"`},
		{"azure bucket beside a keyless database", "azure", withKeylessDB(bindingDesign("bucket", bucket)), "keyless"},
		{"aws bucket password facet", "aws", bindingDesign("bucket", types.ServiceBindingInjection{Env: "P", From: types.ServiceBindingFacetPassword}), "the service's own identity is its credential"},
		{"hetzner bucket", "hetzner", bindingDesign("bucket", bucket), "created by hand in the Hetzner Console"},
		{"gcp bucket", "gcp", bindingDesign("bucket", bucket), "not for GCP yet"},
	}
	for _, c := range cases {
		err := validateBindings(c.config, c.cloud)
		switch {
		case c.want == "" && err != nil:
			t.Errorf("%s: refused: %v", c.name, err)
		case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
			t.Errorf("%s: got %v, want a refusal containing %q", c.name, err, c.want)
		case c.want != "" && !strings.Contains(err.Error(), `service "web"'s binding to`):
			t.Errorf("%s: the refusal must name the service and binding: %v", c.name, err)
		}
	}
}

// withoutBuckets drops the design's buckets, leaving its bucket binding pointing at nothing.
func withoutBuckets(c *types.ProjectConfig) *types.ProjectConfig {
	c.StorageBuckets = nil
	return c
}

// withKeylessDB adds a keyless (IAM-auth) database binding to the design's one service.
func withKeylessDB(c *types.ProjectConfig) *types.ProjectConfig {
	iam := true
	c.Databases = []types.ProjectDatabaseConfig{{Name: "postgres", IamAuth: &iam}}
	c.Services[0].Bindings = append(c.Services[0].Bindings, types.ServiceBinding{
		Target: types.ServiceBindingTarget{Kind: types.ServiceBindingKindDatabase, Name: "postgres"},
		Inject: []types.ServiceBindingInjection{{Env: "PGHOST", From: types.ServiceBindingFacetEndpoint}},
	})
	return c
}

// TestValidateBindings_ReachedThroughCloudGates: the gate runs on the path every ValidateConfig takes.
func TestValidateBindings_ReachedThroughCloudGates(t *testing.T) {
	bucket := bindingDesign("bucket", types.ServiceBindingInjection{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint})
	if err := validateCloudGates(bucket, "hetzner"); err == nil || !strings.Contains(err.Error(), "bucket") {
		t.Fatalf("validateCloudGates did not run the binding gate: %v", err)
	}
}

// TestBindingPlanWarnings: what a service will not receive is printed in the plan, and a design that
// resolves everything prints nothing.
func TestBindingPlanWarnings(t *testing.T) {
	url := types.ServiceBindingInjection{Env: "DATABASE_URL", From: types.ServiceBindingFacetConnectionString}
	if got := BindingPlanWarnings(bindingDesign(types.ServiceBindingKindDatabase, url), "aws"); len(got) != 0 {
		t.Errorf("aws warnings = %v", got)
	}
	got := BindingPlanWarnings(bindingDesign(types.ServiceBindingKindDatabase, url), "hetzner")
	if len(got) != 1 || !strings.Contains(got[0], `service "web" will not receive DATABASE_URL`) || !strings.Contains(got[0], "only the port is set") {
		t.Errorf("hetzner warnings = %v", got)
	}
	bucket := bindingDesign("bucket", types.ServiceBindingInjection{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint})
	if got := BindingPlanWarnings(bucket, "aws"); len(got) != 0 {
		t.Errorf("a refusal is not repeated as a warning: %v", got)
	}
}
