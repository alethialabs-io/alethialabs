// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package hcloudcost prices the Hetzner Cloud resources of an OpenTofu plan from Hetzner's list
// prices (prices.go).
//
// It exists because Infracost prices AWS, Azure and Google only: on a Hetzner plan it reports every
// hcloud_* resource as unsupported, so a Hetzner plan reached the console with no cost at all and
// the review panel said "not priced" (#9321). Hetzner's prices are public and flat, so the plan can
// be priced exactly without a pricing service and without an API key.
//
// The result has the shape of an Infracost breakdown (infracost.CostBreakdown), because that is
// what the runner posts as `cost_breakdown` and what every console reader parses. Its currency is
// EUR, the currency Hetzner prices in; it is never converted.
//
// What it does not price, on purpose: traffic beyond the included allowance (usage), snapshots and
// uploaded images (their size is not known at plan time), and resources Hetzner does not charge for
// (networks, subnets, firewalls, SSH keys, placement groups, Primary IPv6).
package hcloudcost

import (
	"sort"
	"strconv"
	"strings"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// line is one cost component of a resource, in EUR.
type line struct {
	name    string
	unit    string
	qty     float64
	monthly float64
	hourly  float64
}

// pricing is what one resource costs: its lines, or priced=false when it is chargeable but its
// price cannot be read from the plan (an unknown type, location or size).
type pricing struct {
	lines  []line
	priced bool
}

// Breakdown prices every managed hcloud_* resource in the plan. It returns nil when the plan has
// none, so a plan on another cloud is left to Infracost.
//
// totalMonthlyCost is what the resources cost AFTER the plan; pastTotalMonthlyCost what the ones
// that already exist cost BEFORE it; diffTotalMonthlyCost the change. A resource whose price cannot
// be read is listed without a cost and left out of the totals, as Infracost does for a resource it
// cannot price.
func Breakdown(plan *tfjson.Plan) *infracost.CostBreakdown {
	if plan == nil {
		return nil
	}
	var resources []infracost.CostResource
	var total, totalHourly, past float64
	found := false
	for _, rc := range plan.ResourceChanges {
		if rc == nil || rc.Change == nil || rc.Mode != tfjson.ManagedResourceMode || !strings.HasPrefix(rc.Type, "hcloud_") {
			continue
		}
		found = true
		if before, ok := rc.Change.Before.(map[string]any); ok {
			if p := priceResource(rc.Type, before, nil); p.priced {
				m, _ := sum(p.lines)
				past += m
			}
		}
		after, ok := rc.Change.After.(map[string]any)
		if !ok || rc.Change.Actions.Delete() {
			continue
		}
		unknown, _ := rc.Change.AfterUnknown.(map[string]any)
		p := priceResource(rc.Type, after, unknown)
		if p.priced && len(p.lines) == 0 {
			continue // free
		}
		res := infracost.CostResource{Name: rc.Address, ResourceType: rc.Type}
		if p.priced {
			m, h := sum(p.lines)
			total += m
			totalHourly += h
			res.MonthlyCost = amount(m)
			res.HourlyCost = amount(h)
			for _, l := range p.lines {
				res.CostComponents = append(res.CostComponents, infracost.CostComponent{
					Name:            l.name,
					Unit:            l.unit,
					MonthlyQuantity: amount(l.qty),
					Price:           amount(l.monthly / l.qty),
					MonthlyCost:     amount(l.monthly),
					HourlyCost:      amount(l.hourly),
				})
			}
		}
		resources = append(resources, res)
	}
	if !found {
		return nil
	}
	sort.SliceStable(resources, func(i, j int) bool { return resources[i].Name < resources[j].Name })

	b := &infracost.CostBreakdown{
		Version:              "0.2",
		Currency:             Currency,
		TotalMonthlyCost:     amount(total),
		TotalHourlyCost:      amount(totalHourly),
		PastTotalMonthlyCost: amount(past),
		DiffTotalMonthlyCost: amount(total - past),
		Projects: []infracost.CostProject{{
			Name:     "hetzner",
			Metadata: map[string]any{"pricing": "hetzner-list-price", "pricesAsOf": PricesAsOf},
			Breakdown: infracost.ProjectBreakdown{
				Resources:        resources,
				TotalMonthlyCost: amount(total),
				TotalHourlyCost:  amount(totalHourly),
			},
		}},
	}
	infracost.Summarize(b)
	return b
}

// priceResource prices one hcloud_* resource from its attributes. A resource Hetzner does not
// charge for returns priced with no lines. unknown is the plan's after_unknown map, or nil.
func priceResource(typ string, attrs, unknown map[string]any) pricing {
	switch typ {
	case "hcloud_server":
		return priceServer(attrs, unknown)
	case "hcloud_primary_ip":
		if str(attrs, "type") == "ipv6" {
			return pricing{priced: true}
		}
		if str(attrs, "type") != "ipv4" {
			return pricing{}
		}
		return pricing{priced: true, lines: []line{ipv4Line()}}
	case "hcloud_floating_ip":
		monthly := 0.0
		switch str(attrs, "type") {
		case "ipv4":
			monthly = floatingIPv4MonthlyEUR
		case "ipv6":
			monthly = floatingIPv6MonthlyEUR
		default:
			return pricing{}
		}
		return pricing{priced: true, lines: []line{{name: "Floating IP (" + str(attrs, "type") + ")", unit: "months", qty: 1, monthly: monthly, hourly: monthly / hoursPerMonth}}}
	case "hcloud_load_balancer":
		lbType := strings.ToLower(str(attrs, "load_balancer_type"))
		p, ok := loadBalancerTypePrices[lbType]
		if !ok {
			return pricing{}
		}
		return pricing{priced: true, lines: []line{
			{name: "Load balancer (" + lbType + ")", unit: "months", qty: 1, monthly: p.monthly, hourly: p.hourly},
			ipv4Line(),
		}}
	case "hcloud_volume":
		size, ok := attrs["size"].(float64)
		if !ok || size <= 0 {
			return pricing{}
		}
		monthly := size * volumePerGBMonthEUR
		return pricing{priced: true, lines: []line{{name: "Block storage", unit: "GB", qty: size, monthly: monthly, hourly: monthly / hoursPerMonth}}}
	default:
		return pricing{priced: true}
	}
}

// priceServer prices an hcloud_server: its type in its location, backups when enabled, and the
// Primary IPv4 Hetzner creates for it when the server is not given one.
func priceServer(attrs, unknown map[string]any) pricing {
	serverType := strings.ToLower(str(attrs, "server_type"))
	p, ok := serverTypePrices[serverType][location(attrs)]
	if !ok {
		return pricing{}
	}
	lines := []line{{name: "Server (" + serverType + ")", unit: "months", qty: 1, monthly: p.monthly, hourly: p.hourly}}
	if backups, _ := attrs["backups"].(bool); backups {
		lines = append(lines, line{name: "Backups", unit: "months", qty: 1, monthly: p.monthly * serverBackupShare, hourly: p.hourly * serverBackupShare})
	}
	if getsAutomaticIPv4(attrs, unknown) {
		lines = append(lines, ipv4Line())
	}
	return pricing{priced: true, lines: lines}
}

// getsAutomaticIPv4 reports whether Hetzner will create a Primary IPv4 for the server itself. It
// does when IPv4 is enabled (the default, also when no public_net block is written) and no Primary
// IP is assigned. An assigned one is its own hcloud_primary_ip resource and is priced there; an
// assignment not known until apply is a reference to one, so it is not counted twice.
func getsAutomaticIPv4(attrs, unknown map[string]any) bool {
	if whole, _ := unknown["public_net"].(bool); whole {
		return false
	}
	nets, _ := attrs["public_net"].([]any)
	if len(nets) == 0 {
		return true
	}
	net, _ := nets[0].(map[string]any)
	if enabled, ok := net["ipv4_enabled"].(bool); ok && !enabled {
		return false
	}
	if unknownNets, _ := unknown["public_net"].([]any); len(unknownNets) > 0 {
		if u, _ := unknownNets[0].(map[string]any); u != nil {
			if isUnknown, _ := u["ipv4"].(bool); isUnknown {
				return false
			}
		}
	}
	id, _ := net["ipv4"].(float64)
	return id == 0
}

// ipv4Line is one Primary IPv4.
func ipv4Line() line {
	return line{name: "Primary IPv4", unit: "months", qty: 1, monthly: primaryIPv4.monthly, hourly: primaryIPv4.hourly}
}

// location is the resource's Hetzner location: `location`, or the location part of `datacenter`
// ("fsn1-dc14" is in fsn1). Empty when the plan states neither.
func location(attrs map[string]any) string {
	if loc := strings.ToLower(str(attrs, "location")); loc != "" {
		return loc
	}
	dc := strings.ToLower(str(attrs, "datacenter"))
	if i := strings.Index(dc, "-dc"); i > 0 {
		return dc[:i]
	}
	return dc
}

// str reads a string attribute, trimmed; empty when absent or not a string.
func str(attrs map[string]any, key string) string {
	s, _ := attrs[key].(string)
	return strings.TrimSpace(s)
}

// sum adds the monthly and hourly cost of lines.
func sum(lines []line) (monthly, hourly float64) {
	for _, l := range lines {
		monthly += l.monthly
		hourly += l.hourly
	}
	return monthly, hourly
}

// amount writes a cost the way Infracost does: a decimal string. Four places hold every hourly
// list price exactly.
func amount(v float64) string {
	return strconv.FormatFloat(v, 'f', 4, 64)
}
