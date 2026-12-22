// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloudshell

import (
	"strings"
	"testing"
)

// TestShell_RunAzureSetupScopedPassesTheScope pins that the scope reaches the installer as the
// environment it reads, and that the group the setup reports back is captured.
func TestShell_RunAzureSetupScopedPassesTheScope(t *testing.T) {
	shellArgsFile(t)
	script := shellMarkerScript("echo 'tenant_id=t'\necho 'client_id=c'\necho 'subscription_id=s'\n" +
		"echo \"resource_group=${ALETHIA_AZURE_RESOURCE_GROUP}\"\n" +
		"echo \"identity_group_seen=${ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP}\" >&2")

	ids, err := RunAzureSetupScoped(script, "s", testSubject, AzureSetupScope{ResourceGroup: "team-payments", IdentityResourceGroup: "ids"})
	if err != nil {
		t.Fatalf("RunAzureSetupScoped() error = %v", err)
	}
	if ids.ResourceGroup != "team-payments" {
		t.Errorf("ResourceGroup = %q, want the group the setup reported", ids.ResourceGroup)
	}
}

// TestShell_RunAzureSetupScopedRefusesAnUnscopedResult pins that a setup asked for a group which reports
// none is an error: stored without it, the connection would deploy as if subscription-scoped.
func TestShell_RunAzureSetupScopedRefusesAnUnscopedResult(t *testing.T) {
	shellArgsFile(t)
	script := shellMarkerScript("echo 'tenant_id=t'\necho 'client_id=c'\necho 'subscription_id=s'")
	_, err := RunAzureSetupScoped(script, "s", testSubject, AzureSetupScope{ResourceGroup: "team-payments"})
	if err == nil || !strings.Contains(err.Error(), "team-payments") {
		t.Fatalf("error = %v, want one naming the group asked for", err)
	}
}

// TestAzureSetupScopeEnv pins the assignments: none for the subscription scope.
func TestAzureSetupScopeEnv(t *testing.T) {
	if env := (AzureSetupScope{}).Env(); len(env) != 0 {
		t.Errorf("subscription scope env = %v, want none", env)
	}
	got := strings.Join(AzureSetupScope{ResourceGroup: "a", IdentityResourceGroup: "b"}.Env(), " ")
	if got != "ALETHIA_AZURE_RESOURCE_GROUP=a ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP=b" {
		t.Errorf("env = %q", got)
	}
}
