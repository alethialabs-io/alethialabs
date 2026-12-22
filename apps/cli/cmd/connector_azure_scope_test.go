// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/internal/cloudshell"
	"github.com/alethialabs-io/alethialabs/apps/cli/internal/connector"
)

// TestAzureScopeFlags pins what --resource-group / --identity-resource-group accept and refuse.
func TestAzureScopeFlags(t *testing.T) {
	cases := []struct {
		name, group, identity string
		wantErr               string
	}{
		{name: "subscription scope", group: "", identity: ""},
		{name: "group scope", group: "team-payments", identity: ""},
		{name: "group scope with its own identity group", group: "team-payments", identity: "ids"},
		{name: "malformed group", group: "no/slash", wantErr: "--resource-group"},
		{name: "trailing period", group: "ends.", wantErr: "--resource-group"},
		{name: "identity group alone", identity: "ids", wantErr: "only with --resource-group"},
		{name: "identity in the scoped group", group: "Team-Payments", identity: "team-payments", wantErr: "rewrite the identity's own trust"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := azureScope(tc.group, tc.identity)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("azureScope() error = %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %v, want it to mention %q", err, tc.wantErr)
			}
		})
	}
}

// TestAzureCredentialsCarryTheGroup pins that a scoped connection stores its group, and only it.
func TestAzureCredentialsCarryTheGroup(t *testing.T) {
	ids := &cloudshell.AzureIDs{TenantID: "t", ClientID: "c", SubscriptionID: "s"}
	if _, ok := azureCredentials(ids, cloudshell.AzureSetupScope{})["resource_group"]; ok {
		t.Error("a subscription-scoped connection must store no resource_group")
	}
	creds := azureCredentials(ids, cloudshell.AzureSetupScope{ResourceGroup: "rg(1)", IdentityResourceGroup: "ids"})
	if creds["resource_group"] != "rg(1)" {
		t.Errorf("resource_group = %v", creds["resource_group"])
	}
	if _, ok := creds["identity_resource_group"]; ok {
		t.Error("the identity's group is not stored")
	}
	if got := azureScopeAssignments(cloudshell.AzureSetupScope{ResourceGroup: "rg(1)"}); got != "ALETHIA_AZURE_RESOURCE_GROUP='rg(1)' " {
		t.Errorf("assignments = %q — a group with parentheses must reach the shell quoted", got)
	}
}

// TestAzureScopeParityWithTheScriptAndModule pins the CLI to the setup it runs and the module it
// mirrors: the env names it sets are the ones the script reads, the script prints the group back,
// the name rule is the script's, and the module takes the same two inputs.
func TestAzureScopeParityWithTheScriptAndModule(t *testing.T) {
	script := connector.AzureSetupScript
	for _, want := range []string{
		`"${` + cloudshell.AzureResourceGroupEnv + `:-}"`,
		`"${` + cloudshell.AzureIdentityResourceGroupEnv + `:-}"`,
		`echo "resource_group=${SCOPE_RG}"`,
	} {
		if !strings.Contains(script, want) {
			t.Errorf("the embedded alethia-azure-setup.sh lacks %s", want)
		}
	}
	m := regexp.MustCompile(`(?m)^RG_RE='([^']*)'$`).FindStringSubmatch(script)
	if m == nil || m[1] != azureResourceGroupRe.String() {
		t.Errorf("the script's RG_RE = %v, the CLI's rule = %s", m, azureResourceGroupRe)
	}
	module, err := os.ReadFile(filepath.Join("..", "..", "..", "infra", "connector", "azure", "main.tf"))
	if err != nil {
		t.Fatalf("read the connector module: %v", err)
	}
	for _, v := range []string{`variable "resource_group_scope"`, `variable "identity_resource_group"`} {
		if !strings.Contains(string(module), v) {
			t.Errorf("infra/connector/azure/main.tf lacks %s", v)
		}
	}
}
