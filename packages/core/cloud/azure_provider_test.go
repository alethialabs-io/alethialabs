// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestAzureProvider_MySQLReachesTheTemplate pins the Go half of #1382. The template half was the
// bug — every resource in the azure-db module was gated on `is_postgres` while the module's own
// variable validation accepted "mysql", so selecting MySQL provisioned nothing and reported success.
//
// The provider was always correct, which is precisely why nothing caught it: the engine reached
// tfvars, and the template ignored it. This locks the contract the template now honours.
func TestAzureProvider_MySQLReachesTheTemplate(t *testing.T) {
	p := &azureProvider{}
	cfg := &types.ProjectConfig{
		Cluster:   types.ProjectClusterConfig{ProviderConfig: map[string]any{}},
		DNS:       types.ProjectDNSConfig{ProviderConfig: map[string]any{}},
		Databases: []types.ProjectDatabaseConfig{{Name: "main", EngineFamily: "mysql"}},
	}
	tfvars := p.ProviderTfvars(cfg)

	if got := tfvars["azure_db_engine"]; got != "mysql" {
		t.Errorf("azure_db_engine = %v, want mysql", got)
	}
	// MySQL Flexible Server accepts only 5.7 / 8.0.21 / 8.4 — a PostgreSQL-shaped major here is
	// rejected at apply with an error that names the field and not the reason.
	version, _ := tfvars["azure_db_engine_version"].(string)
	if version == "" {
		t.Fatal("azure_db_engine_version is empty — the catalog default did not resolve for mysql")
	}
	accepted := map[string]bool{"5.7": true, "8.0.21": true, "8.4": true}
	if !accepted[version] {
		t.Errorf("azure_db_engine_version = %q, which Azure MySQL does not accept", version)
	}
}

// TestServiceBusDurationIsTheSpellingServiceBusReadsBack pins the canonical TimeSpan form. Any other
// spelling of the same span planned a change right after every apply — PT345600S read back as P4D in
// azure max-config run 51678444724 — so each case here is what Service Bus returns for that input.
func TestServiceBusDurationIsTheSpellingServiceBusReadsBack(t *testing.T) {
	cases := map[int]string{
		0:       "PT0S",
		20:      "PT20S",
		60:      "PT1M",
		90:      "PT1M30S",
		120:     "PT2M",
		3600:    "PT1H",
		86400:   "P1D",
		90061:   "P1DT1H1M1S",
		345600:  "P4D",
		1209600: "P14D",
	}
	for in, want := range cases {
		if got := serviceBusDuration(in); got != want {
			t.Errorf("serviceBusDuration(%d) = %q, want %q", in, got, want)
		}
	}
}
