// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestHetznerControlPlaneCount_DefaultsByTier: a production environment whose design says nothing
// asks for three control-plane nodes, every other tier for one, and neither is a person's choice
// (#10725). The tier is EnvironmentTier, never EnvironmentStage (the environment's name).
func TestHetznerControlPlaneCount_DefaultsByTier(t *testing.T) {
	p := &hetznerProvider{}
	cases := []struct {
		name  string
		tier  types.EnvironmentStage
		stage types.EnvironmentStage
		want  int
	}{
		{"production", types.EnvironmentStageProduction, "prod", 3},
		{"staging", types.EnvironmentStageStaging, "staging", 1},
		{"development", types.EnvironmentStageDevelopment, "dev", 1},
		{"no tier on an older snapshot", "", "production", 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := baseHetznerConfig()
			cfg.EnvironmentTier = tc.tier
			cfg.EnvironmentStage = tc.stage
			tfvars := p.ProviderTfvars(cfg)
			if got := tfvars["control_plane_count"]; got != tc.want {
				t.Errorf("control_plane_count = %v, want %d", got, tc.want)
			}
			if got := tfvars["control_plane_count_explicit"]; got != false {
				t.Errorf("control_plane_count_explicit = %v, want false for a default", got)
			}
		})
	}
}

// TestHetznerControlPlaneCount_DesignWins: a design that names control_plane_nodes gets exactly that,
// marked explicit, on any tier (non-production can choose three; production can choose one).
func TestHetznerControlPlaneCount_DesignWins(t *testing.T) {
	p := &hetznerProvider{}
	for _, tc := range []struct {
		tier types.EnvironmentStage
		n    int
	}{{types.EnvironmentStageDevelopment, 3}, {types.EnvironmentStageProduction, 1}} {
		cfg := baseHetznerConfig()
		cfg.EnvironmentTier = tc.tier
		cfg.Cluster.ControlPlaneNodes = intPtr(tc.n)
		tfvars := p.ProviderTfvars(cfg)
		if tfvars["control_plane_count"] != tc.n || tfvars["control_plane_count_explicit"] != true {
			t.Errorf("%s with control_plane_nodes=%d: got count %v explicit %v", tc.tier, tc.n,
				tfvars["control_plane_count"], tfvars["control_plane_count_explicit"])
		}
	}
}

// TestHetznerControlPlaneCount_ProviderConfigCannotOverride: both keys are the provider's; a stored
// provider_config cannot shadow them.
func TestHetznerControlPlaneCount_ProviderConfigCannotOverride(t *testing.T) {
	cfg := baseHetznerConfig()
	cfg.EnvironmentTier = types.EnvironmentStageProduction
	cfg.Cluster.ProviderConfig = map[string]any{"control_plane_count": 1, "control_plane_count_explicit": true}
	tfvars := (&hetznerProvider{}).ProviderTfvars(cfg)
	if tfvars["control_plane_count"] != 3 || tfvars["control_plane_count_explicit"] != false {
		t.Errorf("provider_config shadowed the control-plane keys: %v / %v", tfvars["control_plane_count"], tfvars["control_plane_count_explicit"])
	}
}

// TestHetznerValidateConfig_ControlPlaneQuorum: 1 and 3 pass (and unset); anything else is refused
// with the design contract's sentence, word for word.
func TestHetznerValidateConfig_ControlPlaneQuorum(t *testing.T) {
	p := &hetznerProvider{}
	for _, ok := range []*int{nil, intPtr(1), intPtr(3)} {
		cfg := baseHetznerConfig()
		cfg.Cluster.ControlPlaneNodes = ok
		if err := p.ValidateConfig(cfg); err != nil {
			t.Errorf("control_plane_nodes %v refused: %v", ok, err)
		}
	}
	for _, bad := range []int{0, 2, 4, 5, 7} {
		cfg := baseHetznerConfig()
		cfg.Cluster.ControlPlaneNodes = intPtr(bad)
		err := p.ValidateConfig(cfg)
		if err == nil {
			t.Errorf("control_plane_nodes %d accepted", bad)
			continue
		}
		if !strings.Contains(err.Error(), types.ControlPlaneQuorumReason) || !strings.Contains(err.Error(), "cluster.control_plane_nodes") {
			t.Errorf("control_plane_nodes %d: error %q does not carry the field and ControlPlaneQuorumReason", bad, err)
		}
	}
}

// TestHetznerControlPlaneQuorumSentenceMatchesTemplate: the template's control_plane_count
// validation says ControlPlaneQuorumReason word for word, so the refusal reads the same from the
// console, the deploy gate and a direct tofu run.
func TestHetznerControlPlaneQuorumSentenceMatchesTemplate(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("go.work not found; not in a monorepo checkout — skipping template scrape")
	}
	rel := "infra/templates/project/hetzner/variables.tf"
	m := regexp.MustCompile(`(?s)variable "control_plane_count" \{.*?error_message\s*=\s*"([^"]+)"`).FindStringSubmatch(readTemplateSource(t, root, rel))
	if m == nil {
		t.Fatalf("control_plane_count validation not found in %s", rel)
	}
	if m[1] != types.ControlPlaneQuorumReason {
		t.Errorf("%s says %q, want ControlPlaneQuorumReason %q", rel, m[1], types.ControlPlaneQuorumReason)
	}
}
