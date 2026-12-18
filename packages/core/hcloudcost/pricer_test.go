// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package hcloudcost

import (
	"encoding/json"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// floorPlan is the shape of the floor Hetzner design's first plan (#9321): one control plane and
// one worker, both CPX22 in nbg1, each with an assigned Primary IPv4 whose id is known after
// apply, plus the free network, subnet and firewall.
const floorPlan = `{
  "format_version": "1.2",
  "resource_changes": [
    {"address": "hcloud_network.this[0]", "mode": "managed", "type": "hcloud_network",
     "change": {"actions": ["create"], "before": null, "after": {"ip_range": "10.0.0.0/16"}, "after_unknown": {"id": true}}},
    {"address": "hcloud_firewall.this", "mode": "managed", "type": "hcloud_firewall",
     "change": {"actions": ["create"], "before": null, "after": {"name": "fw"}, "after_unknown": {"id": true}}},
    {"address": "hcloud_primary_ip.control_plane_ipv4[0]", "mode": "managed", "type": "hcloud_primary_ip",
     "change": {"actions": ["create"], "before": null, "after": {"type": "ipv4", "location": "nbg1"}, "after_unknown": {"id": true}}},
    {"address": "hcloud_primary_ip.worker_ipv4[0]", "mode": "managed", "type": "hcloud_primary_ip",
     "change": {"actions": ["create"], "before": null, "after": {"type": "ipv4", "location": "nbg1"}, "after_unknown": {"id": true}}},
    {"address": "hcloud_server.control_planes[\"cp-1\"]", "mode": "managed", "type": "hcloud_server",
     "change": {"actions": ["create"], "before": null,
       "after": {"server_type": "cpx22", "location": "nbg1", "backups": false,
                 "public_net": [{"ipv4_enabled": true, "ipv6_enabled": true}]},
       "after_unknown": {"id": true, "public_net": [{"ipv4": true, "ipv6": true}]}}},
    {"address": "hcloud_server.workers[\"worker-1\"]", "mode": "managed", "type": "hcloud_server",
     "change": {"actions": ["create"], "before": null,
       "after": {"server_type": "cpx22", "location": "nbg1", "backups": false,
                 "public_net": [{"ipv4_enabled": true, "ipv6_enabled": true}]},
       "after_unknown": {"id": true, "public_net": [{"ipv4": true, "ipv6": true}]}}},
    {"address": "data.hcloud_location.selected", "mode": "data", "type": "hcloud_location",
     "change": {"actions": ["read"], "before": null, "after": {"name": "nbg1"}}}
  ]
}`

// parsePlan decodes a plan JSON fixture.
func parsePlan(t *testing.T, raw string) *tfjson.Plan {
	t.Helper()
	var p tfjson.Plan
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		t.Fatalf("parse plan: %v", err)
	}
	return &p
}

// change builds a single-resource plan.
func change(typ string, actions []string, before, after, afterUnknown map[string]any) *tfjson.Plan {
	acts := make(tfjson.Actions, 0, len(actions))
	for _, a := range actions {
		acts = append(acts, tfjson.Action(a))
	}
	var b, a any
	if before != nil {
		b = before
	}
	if after != nil {
		a = after
	}
	return &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{{
		Address: typ + ".x", Mode: tfjson.ManagedResourceMode, Type: typ,
		Change: &tfjson.Change{Actions: acts, Before: b, After: a, AfterUnknown: afterUnknown},
	}}}
}

func TestBreakdown_FloorDesignIsPriced(t *testing.T) {
	b := Breakdown(parsePlan(t, floorPlan))
	if b == nil {
		t.Fatal("a Hetzner plan must be priced, got nil")
	}
	// 2 × CPX22 in nbg1 (€19.49) + 2 × Primary IPv4 (€0.50). The servers' IPv4 is the assigned
	// Primary IP, so it is not counted a second time.
	if b.Currency != "EUR" {
		t.Errorf("currency = %q, want EUR", b.Currency)
	}
	if b.TotalMonthlyCost != "39.9800" {
		t.Errorf("totalMonthlyCost = %q, want 39.9800", b.TotalMonthlyCost)
	}
	if b.PastTotalMonthlyCost != "0.0000" || b.DiffTotalMonthlyCost != "39.9800" {
		t.Errorf("past/diff = %q/%q, want 0.0000/39.9800", b.PastTotalMonthlyCost, b.DiffTotalMonthlyCost)
	}
	if b.TotalHourlyCost != "0.0640" { // 2 × 0.0312 + 2 × 0.0008
		t.Errorf("totalHourlyCost = %q, want 0.0640", b.TotalHourlyCost)
	}
	if b.Summary == nil || b.Summary.TotalMonthly != 39.98 || b.Summary.ResourcesWithCost != 4 {
		t.Errorf("summary = %+v, want total 39.98 over 4 priced resources", b.Summary)
	}
	// The free network and firewall, and the data source, are not listed.
	if got := len(b.Projects[0].Breakdown.Resources); got != 4 {
		t.Errorf("listed %d resources, want 4", got)
	}
}

// The breakdown must read the same through the parser the console's records go through, so a Go
// struct that drifted from Infracost's JSON would show here.
func TestBreakdown_RoundTripsThroughTheInfracostParser(t *testing.T) {
	raw, err := json.Marshal(Breakdown(parsePlan(t, floorPlan)))
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := infracost.ParseCostBreakdown(raw)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Currency != "EUR" || parsed.Summary.TotalMonthly != 39.98 {
		t.Errorf("round trip = %s %v, want EUR 39.98", parsed.Currency, parsed.Summary.TotalMonthly)
	}
}

func TestBreakdown_NoHetznerResourcesIsNil(t *testing.T) {
	if b := Breakdown(change("aws_instance", []string{"create"}, nil, map[string]any{"instance_type": "t3.micro"}, nil)); b != nil {
		t.Errorf("a plan without hcloud resources must be left to Infracost, got %+v", b)
	}
	if b := Breakdown(nil); b != nil {
		t.Error("a nil plan must give nil")
	}
}

func TestBreakdown_ResourcePrices(t *testing.T) {
	cases := []struct {
		name  string
		typ   string
		after map[string]any
		want  string
	}{
		{"server in helsinki is cheaper", "hcloud_server", map[string]any{"server_type": "cpx22", "location": "hel1", "public_net": []any{map[string]any{"ipv4_enabled": false}}}, "16.4900"},
		{"server with no public_net gets an automatic IPv4", "hcloud_server", map[string]any{"server_type": "cx23", "location": "fsn1"}, "5.9900"},
		{"server location read from datacenter", "hcloud_server", map[string]any{"server_type": "cpx22", "datacenter": "fsn1-dc14", "public_net": []any{map[string]any{"ipv4_enabled": false}}}, "19.4900"},
		{"server with backups adds 20%", "hcloud_server", map[string]any{"server_type": "cpx32", "location": "nbg1", "backups": true, "public_net": []any{map[string]any{"ipv4_enabled": false}}}, "42.5880"},
		{"server with an assigned primary ip id", "hcloud_server", map[string]any{"server_type": "cax11", "location": "nbg1", "public_net": []any{map[string]any{"ipv4_enabled": true, "ipv4": float64(12345)}}}, "5.9900"},
		{"server type is case-insensitive", "hcloud_server", map[string]any{"server_type": "CPX22", "location": "SIN", "public_net": []any{map[string]any{"ipv4_enabled": false}}}, "26.4900"},
		{"load balancer includes its IPv4", "hcloud_load_balancer", map[string]any{"load_balancer_type": "lb11", "location": "fsn1"}, "7.4900"},
		{"volume per GB", "hcloud_volume", map[string]any{"size": float64(100), "location": "fsn1"}, "5.7200"},
		{"floating ipv4", "hcloud_floating_ip", map[string]any{"type": "ipv4"}, "3.0000"},
		{"floating ipv6", "hcloud_floating_ip", map[string]any{"type": "ipv6"}, "1.0000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := Breakdown(change(tc.typ, []string{"create"}, nil, tc.after, nil))
			if b == nil {
				t.Fatal("got nil")
			}
			if b.TotalMonthlyCost != tc.want {
				t.Errorf("total = %q, want %q", b.TotalMonthlyCost, tc.want)
			}
		})
	}
}

func TestBreakdown_FreeResourcesAreNotListed(t *testing.T) {
	for _, tc := range []struct {
		typ   string
		after map[string]any
	}{
		{"hcloud_primary_ip", map[string]any{"type": "ipv6", "location": "nbg1"}},
		{"hcloud_network", map[string]any{"ip_range": "10.0.0.0/16"}},
		{"hcloud_firewall", map[string]any{"name": "fw"}},
	} {
		b := Breakdown(change(tc.typ, []string{"create"}, nil, tc.after, nil))
		if b == nil || b.TotalMonthlyCost != "0.0000" || len(b.Projects[0].Breakdown.Resources) != 0 {
			t.Errorf("%s: want a zero, empty breakdown, got %+v", tc.typ, b)
		}
	}
}

// A chargeable resource whose price cannot be read is listed without a cost — never priced from a
// guessed location or type — and stays out of the total.
func TestBreakdown_UnreadablePriceIsListedUnpriced(t *testing.T) {
	for name, after := range map[string]map[string]any{
		"unknown server type":           {"server_type": "cx99", "location": "nbg1"},
		"type not sold in the location": {"server_type": "cx23", "location": "ash"},
		"no location":                   {"server_type": "cpx22"},
	} {
		b := Breakdown(change("hcloud_server", []string{"create"}, nil, after, nil))
		if b == nil || b.TotalMonthlyCost != "0.0000" {
			t.Fatalf("%s: total = %+v, want 0.0000", name, b)
		}
		res := b.Projects[0].Breakdown.Resources
		if len(res) != 1 || res[0].MonthlyCost != "" {
			t.Errorf("%s: want one resource with no cost, got %+v", name, res)
		}
	}
	if b := Breakdown(change("hcloud_volume", []string{"create"}, nil, map[string]any{"location": "nbg1"}, map[string]any{"size": true})); b.Projects[0].Breakdown.Resources[0].MonthlyCost != "" {
		t.Error("a volume of unknown size must be unpriced")
	}
}

func TestBreakdown_UpdateAndDeleteGiveADelta(t *testing.T) {
	cpx22 := map[string]any{"server_type": "cpx22", "location": "nbg1", "public_net": []any{map[string]any{"ipv4_enabled": false}}}
	cpx32 := map[string]any{"server_type": "cpx32", "location": "nbg1", "public_net": []any{map[string]any{"ipv4_enabled": false}}}

	resize := Breakdown(change("hcloud_server", []string{"update"}, cpx22, cpx32, nil))
	if resize.TotalMonthlyCost != "35.4900" || resize.PastTotalMonthlyCost != "19.4900" || resize.DiffTotalMonthlyCost != "16.0000" {
		t.Errorf("resize: total/past/diff = %s/%s/%s, want 35.4900/19.4900/16.0000",
			resize.TotalMonthlyCost, resize.PastTotalMonthlyCost, resize.DiffTotalMonthlyCost)
	}

	teardown := Breakdown(change("hcloud_server", []string{"delete"}, cpx22, nil, nil))
	if teardown.TotalMonthlyCost != "0.0000" || teardown.DiffTotalMonthlyCost != "-19.4900" {
		t.Errorf("delete: total/diff = %s/%s, want 0.0000/-19.4900", teardown.TotalMonthlyCost, teardown.DiffTotalMonthlyCost)
	}
	if len(teardown.Projects[0].Breakdown.Resources) != 0 {
		t.Error("a deleted resource costs nothing after the plan and must not be listed")
	}
}

// Every server type is priced in at least one location, with a monthly cap above its hourly rate:
// a transposed pair would read as a server costing cents a month.
func TestPriceTableIsWellFormed(t *testing.T) {
	for typ, byLoc := range serverTypePrices {
		if len(byLoc) == 0 {
			t.Errorf("%s has no location", typ)
		}
		for loc, p := range byLoc {
			if p.monthly <= 0 || p.hourly <= 0 || p.monthly < p.hourly*500 || p.monthly > p.hourly*hoursPerMonth {
				t.Errorf("%s/%s: monthly %v vs hourly %v is not a Hetzner cap", typ, loc, p.monthly, p.hourly)
			}
		}
	}
	for typ, p := range loadBalancerTypePrices {
		if p.monthly < p.hourly*500 || p.monthly > p.hourly*hoursPerMonth {
			t.Errorf("%s: monthly %v vs hourly %v is not a Hetzner cap", typ, p.monthly, p.hourly)
		}
	}
}
