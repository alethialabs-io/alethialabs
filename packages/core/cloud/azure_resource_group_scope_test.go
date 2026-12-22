// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"slices"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestAzureProvider_ResourceGroupScope pins the Go half of the resource-group-scoped connection
// (infra/templates/project/azure/scope.tf): the connection's group reaches the template as
// existing_resource_group_name, a subscription-scoped connection renders no such key at all (so its
// tfvars are unchanged), and a design's passthrough cannot set it.
func TestAzureProvider_ResourceGroupScope(t *testing.T) {
	p := &azureProvider{}
	base := func() *types.ProjectConfig {
		return &types.ProjectConfig{
			ProjectName:      "demo",
			EnvironmentStage: "prod",
			Region:           "westeurope",
			CloudAccountID:   "00000000-0000-0000-0000-000000000001",
		}
	}

	t.Run("subscription scope renders no key", func(t *testing.T) {
		if _, ok := p.ProviderTfvars(base())["existing_resource_group_name"]; ok {
			t.Fatal("a subscription-scoped connection must not render existing_resource_group_name")
		}
	})

	t.Run("resource group scope renders the connection's group", func(t *testing.T) {
		cfg := base()
		cfg.CloudResourceGroup = "team-payments"
		if got := p.ProviderTfvars(cfg)["existing_resource_group_name"]; got != "team-payments" {
			t.Fatalf("existing_resource_group_name = %v, want team-payments", got)
		}
	})

	t.Run("the key is reserved from the passthrough", func(t *testing.T) {
		if !slices.Contains(azureRootReserved, "existing_resource_group_name") {
			t.Fatal("existing_resource_group_name must be reserved, or a design's provider_config could point a deploy at another group")
		}
	})
}
