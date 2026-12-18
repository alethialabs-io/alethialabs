// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// cpx22Plan is a plan that creates one CPX22 in nbg1 with an automatic Primary IPv4.
func cpx22Plan() *tfjson.Plan {
	return &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{{
		Address: "hcloud_server.cp", Mode: tfjson.ManagedResourceMode, Type: "hcloud_server",
		Change: &tfjson.Change{
			Actions: tfjson.Actions{tfjson.ActionCreate},
			After:   map[string]any{"server_type": "cpx22", "location": "nbg1"},
		},
	}}}
}

func TestHetznerPlanCost_PricesAHetznerPlan(t *testing.T) {
	var out bytes.Buffer
	b := hetznerPlanCost(true, cpx22Plan(), &out)
	if b == nil {
		t.Fatal("a Hetzner plan job must carry a cost breakdown (#9321)")
	}
	if b.Currency != "EUR" || b.TotalMonthlyCost != "19.9900" {
		t.Errorf("breakdown = %s %s, want EUR 19.9900", b.Currency, b.TotalMonthlyCost)
	}
	if !strings.Contains(out.String(), "Hetzner list prices") || !strings.Contains(out.String(), "19.99") {
		t.Errorf("job log = %q, want the Hetzner estimate", out.String())
	}
}

func TestHetznerPlanCost_LeavesOtherPlansAndAppliesAlone(t *testing.T) {
	var out bytes.Buffer
	if b := hetznerPlanCost(false, cpx22Plan(), &out); b != nil {
		t.Error("an apply must keep its behaviour: no Hetzner breakdown")
	}
	aws := &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{{
		Address: "aws_instance.a", Mode: tfjson.ManagedResourceMode, Type: "aws_instance",
		Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionCreate}, After: map[string]any{}},
	}}}
	if b := hetznerPlanCost(true, aws, &out); b != nil {
		t.Error("a plan with no hcloud resources is left to Infracost")
	}
	if b := hetznerPlanCost(true, nil, &out); b != nil {
		t.Error("no plan JSON, no breakdown")
	}
	if out.Len() != 0 {
		t.Errorf("nothing priced, nothing logged; got %q", out.String())
	}
}
