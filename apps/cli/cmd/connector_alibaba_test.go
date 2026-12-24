// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/internal/connector"
)

// TestConnectorAlibabaCommandRegistered pins that the command is registered, carries its own
// description, and, Alibaba being offered (the founder's ruling of 2026-12-10), is named in the
// parent's Short with nothing re-enabled.
func TestConnectorAlibabaCommandRegistered(t *testing.T) {
	cloudsRestoreHelp(t)
	var found bool
	var short string
	for _, c := range connectorCmd.Commands() {
		if c.Name() == "alibaba" {
			found = true
			short = c.Short
			break
		}
	}
	if !found {
		t.Fatal("`connector alibaba` command is not registered")
	}
	if !strings.Contains(short, "Alibaba") {
		t.Errorf("connector alibaba Short = %q, want it to mention Alibaba", short)
	}

	cloudsOffer(t, "")
	if connectorCmd.Short != "Connect cloud accounts (AWS, GCP, Azure, Alibaba and Hetzner)" {
		t.Errorf("connector Short = %q, want the five offered clouds listed", connectorCmd.Short)
	}
}

func TestAlibabaConnectorModuleEmbedded(t *testing.T) {
	m := connector.AlibabaConnectorModule
	for _, want := range []string{
		"alicloud_ims_oidc_provider",                 // the RAM OIDC provider
		"alicloud_ram_role",                          // the assumable role
		`"oidc:sub" = var.alethia_connector_subject`, // pinned to the organization's subject
		"var.alethia_issuer_url",                     // issuer trust root (CLI overrides for self-host)
		`output "role_arn"`,                          // the value the user pastes back
	} {
		if !strings.Contains(m, want) {
			t.Errorf("embedded Alibaba module missing %q", want)
		}
	}
	// The trust names a variable, never a literal subject that every organization would share.
	if strings.Contains(m, `"oidc:sub" = "`) {
		t.Error("embedded Alibaba module pins a literal oidc:sub; it must pin var.alethia_connector_subject")
	}
}

// TestAlibabaDefaultRegionIsEU pins the EU-first default: `--terraform` without `--region` prints
// `-var "region=eu-central-1"` (Frankfurt), and the module's own default agrees, so a person who
// runs the module by hand without the flag lands in the same region the CLI would have chosen.
func TestAlibabaDefaultRegionIsEU(t *testing.T) {
	if defaultAlibabaRegion != "eu-central-1" {
		t.Errorf("defaultAlibabaRegion = %q, want eu-central-1", defaultAlibabaRegion)
	}
	if !strings.Contains(connector.AlibabaConnectorModule, `default     = "eu-central-1"`) {
		t.Error("embedded Alibaba module's region variable does not default to eu-central-1")
	}
	flag := connectorAlibabaCmd.Flags().Lookup("region")
	if flag == nil || !strings.Contains(flag.Usage, "eu-central-1") {
		t.Errorf("--region usage does not name the eu-central-1 default")
	}
}
