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
		Databases: []types.ProjectDatabaseConfig{{Name: "postgres"}},
		Caches:    []types.ProjectCacheConfig{{Name: "redis", Engine: types.CacheEngineRedis}},
		Services: []types.ProjectServiceConfig{{Name: "web", Bindings: []types.ServiceBinding{{
			Target: types.ServiceBindingTarget{Kind: kind, Name: name},
			Inject: inj,
		}}}},
	}
}

// TestValidateBindings refuses, before anything is provisioned, exactly the binding facets the render
// would leave out — and passes the golden app's Postgres and Redis bindings on AWS and Azure.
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
		{"gcp redis url", "gcp", bindingDesign(types.ServiceBindingKindCache, redisURL), "Memorystore"},
		{"hetzner postgres", "hetzner", bindingDesign(types.ServiceBindingKindDatabase, url), "On Hetzner"},
		{"aws bucket", "aws", bindingDesign("bucket", bucket), "a role that can reach only that bucket"},
		{"azure bucket", "azure", bindingDesign("bucket", bucket), "managed identity"},
		{"hetzner bucket", "hetzner", bindingDesign("bucket", bucket), "Object Storage key"},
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

// TestValidateBindings_ReachedThroughCloudGates: the gate runs on the path every ValidateConfig takes.
func TestValidateBindings_ReachedThroughCloudGates(t *testing.T) {
	bucket := bindingDesign("bucket", types.ServiceBindingInjection{Env: "S3_BUCKET", From: types.ServiceBindingFacetEndpoint})
	if err := validateCloudGates(bucket, "aws"); err == nil || !strings.Contains(err.Error(), "bucket") {
		t.Fatalf("validateCloudGates did not run the binding gate: %v", err)
	}
}
