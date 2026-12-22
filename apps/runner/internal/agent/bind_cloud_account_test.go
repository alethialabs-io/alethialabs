// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestBindCloudAccount_ResourceGroupComesOnlyFromAnAzureConnection pins where a job's resource group
// comes from: the Azure connection, and nothing else — not another cloud's identity, not the ambient
// environment of a runner with no stored identity.
func TestBindCloudAccount_ResourceGroupComesOnlyFromAnAzureConnection(t *testing.T) {
	cases := []struct {
		name     string
		identity *CloudIdentity
		provider string
		wantRG   string
		wantAcct string
	}{
		{"azure resource group scope", &CloudIdentity{Provider: "azure", SubscriptionID: "sub-1", ResourceGroup: " team-payments "}, "azure", "team-payments", "sub-1"},
		{"azure subscription scope", &CloudIdentity{Provider: "azure", SubscriptionID: "sub-1"}, "azure", "", "sub-1"},
		{"another cloud ignores the field", &CloudIdentity{Provider: "gcp", ProjectID: "p-1", ResourceGroup: "x"}, "gcp", "", "p-1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vc := &types.ProjectConfig{}
			bindCloudAccount(vc, tc.identity, tc.provider)
			if vc.CloudResourceGroup != tc.wantRG || vc.CloudAccountID != tc.wantAcct {
				t.Fatalf("got account %q group %q, want %q %q", vc.CloudAccountID, vc.CloudResourceGroup, tc.wantAcct, tc.wantRG)
			}
		})
	}

	t.Run("an ambient runner takes its operator's group", func(t *testing.T) {
		t.Setenv("ARM_SUBSCRIPTION_ID", "sub-ambient")
		t.Setenv("ALETHIA_AZURE_RESOURCE_GROUP", " e2e-rgscope ")
		vc := &types.ProjectConfig{}
		bindCloudAccount(vc, nil, "azure")
		if vc.CloudResourceGroup != "e2e-rgscope" {
			t.Fatalf("group = %q", vc.CloudResourceGroup)
		}
		// A stored connection's scope wins over the runner's environment.
		vc = &types.ProjectConfig{}
		bindCloudAccount(vc, &CloudIdentity{Provider: "azure", SubscriptionID: "sub-1"}, "azure")
		if vc.CloudResourceGroup != "" {
			t.Fatalf("a subscription-scoped connection took the runner's group %q", vc.CloudResourceGroup)
		}
	})

	t.Run("an ambient runner keeps the subscription scope", func(t *testing.T) {
		t.Setenv("ARM_SUBSCRIPTION_ID", "sub-ambient")
		vc := &types.ProjectConfig{}
		bindCloudAccount(vc, nil, "azure")
		if vc.CloudAccountID != "sub-ambient" || vc.CloudResourceGroup != "" {
			t.Fatalf("got account %q group %q", vc.CloudAccountID, vc.CloudResourceGroup)
		}
	})
}
