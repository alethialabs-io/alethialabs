// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"reflect"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

const secretEnvTestEnvironment = "11111111-2222-3333-4444-555555555555"

// secretEnvDesign: web has one secret variable on the given cloud, worker has none.
func secretEnvDesign(cloud types.CloudProvider) *types.ProjectConfig {
	store := manifests.SecretEnvStoreFor(string(cloud))
	if store == "" {
		store = manifests.SecretEnvStoreAWS // a reference for a cloud that builds no store
	}
	return &types.ProjectConfig{
		Provider:      cloud,
		EnvironmentID: secretEnvTestEnvironment,
		Services: []types.ProjectServiceConfig{
			{Name: "web", SecretEnv: []types.ServiceSecretEnvVar{{Name: "STRIPE_KEY", Ref: manifests.SecretEnvRef(store, secretEnvTestEnvironment, "web", "STRIPE_KEY")}}},
			{Name: "worker"},
		},
	}
}

// TestSecretEnvBindingsTfvar_OnlyTheServiceWithSecrets: the tfvar names web alone, with its one
// ServiceAccount and exactly its secret, on AWS and Azure; a design with no secret variable writes no
// key at all (the zero-diff promise at the tfvars layer).
func TestSecretEnvBindingsTfvar_OnlyTheServiceWithSecrets(t *testing.T) {
	for _, c := range []struct {
		cloud types.CloudProvider
		p     CloudProvider
		store string
	}{{types.CloudProviderAws, &awsProvider{}, manifests.SecretEnvStoreAWS}, {types.CloudProviderAzure, &azureProvider{}, manifests.SecretEnvStoreAzure}} {
		design := secretEnvDesign(c.cloud)
		got := c.p.ProviderTfvars(design)["secret_env_bindings"]
		want := map[string]interface{}{"web": map[string]interface{}{
			"service_account": "web-bucket",
			"secrets":         []interface{}{manifests.SecretEnvRef(c.store, secretEnvTestEnvironment, "web", "STRIPE_KEY")},
		}}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: secret_env_bindings = %#v, want %#v", c.cloud, got, want)
		}
		design.Services[0].SecretEnv = nil
		if _, ok := c.p.ProviderTfvars(design)["secret_env_bindings"]; ok {
			t.Errorf("%s: a design with no secret variable must write no secret_env_bindings key", c.cloud)
		}
		if _, ok := c.p.ProviderTfvars(bucketBoundDesign())["secret_env_bindings"]; ok {
			t.Errorf("%s: a bucket-bound design with no secret variable must write no secret_env_bindings key", c.cloud)
		}
	}
}

// TestValidateSecretEnv: the plan refuses secret variables where no store is built, and a reference that
// is not the service's own; it passes a valid design and every design with none.
func TestValidateSecretEnv(t *testing.T) {
	for _, cloud := range []types.CloudProvider{types.CloudProviderAws, types.CloudProviderAzure} {
		if err := validateSecretEnv(secretEnvDesign(cloud), string(cloud)); err != nil {
			t.Errorf("%s: a valid design must pass, got %v", cloud, err)
		}
	}
	for _, cloud := range []types.CloudProvider{types.CloudProviderHetzner, types.CloudProviderGcp, types.CloudProviderAlibaba} {
		err := validateSecretEnv(secretEnvDesign(cloud), string(cloud))
		want := types.DesignFieldUnavailableReason("service", "secret_env", cloud)
		if err == nil || want == "" || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: want the contract's refusal %q, got %v", cloud, want, err)
		}
		if err := validateSecretEnv(bucketBoundDesign(), string(cloud)); err != nil {
			t.Errorf("%s: a design without secret variables must pass, got %v", cloud, err)
		}
	}
	foreign := secretEnvDesign(types.CloudProviderAws)
	foreign.Services[0].SecretEnv[0].Ref = manifests.SecretEnvRef(manifests.SecretEnvStoreAWS, secretEnvTestEnvironment, "worker", "STRIPE_KEY")
	if err := validateSecretEnv(foreign, "aws"); err == nil || !strings.Contains(err.Error(), "STRIPE_KEY") {
		t.Errorf("another service's reference must be refused naming the variable, got %v", err)
	}
}
