// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package catalog

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// rateModels lists the models each part of ServiceRates may have; gen-catalog.mjs emits the same
// sets as TypeScript unions.
var rateModels = map[string][]string{
	"nat":      {RateGateway, RateNone, RateNotEstimated},
	"database": {RateCapacity, RateInstance, RateVolume, RateNotEstimated},
	"cache":    {RateInstance, RateMemory, RateVolume, RateNotEstimated},
	// A balancer a cloud has no price for is RateNotEstimated; one its template never creates is
	// RateNone. #10685 added both parts.
	"load_balancer":       {RateLoadBalancer, RateNone, RateNotEstimated},
	"application_gateway": {RateLoadBalancer, RateNone, RateNotEstimated},
}

// TestServiceRatesAreSourced requires a rate per catalog provider for the NAT gateway, the database
// and the cache, each with an https source and the date it was read. A price nobody could read is
// RateNotEstimated with a note saying why; it is never a zero or another cloud's figure.
func TestServiceRatesAreSourced(t *testing.T) {
	c := MustLoad()
	if len(c.ServiceRates) != len(c.Providers) {
		t.Errorf("service_rates has %d entries for %d providers", len(c.ServiceRates), len(c.Providers))
	}
	for _, p := range c.Providers {
		rates, ok := c.ServiceRates[p.Slug]
		if !ok {
			t.Errorf("provider %q has no service_rates entry", p.Slug)
			continue
		}
		for part, rate := range map[string]ServiceRate{
			"nat": rates.NAT, "database": rates.Database, "cache": rates.Cache,
			"load_balancer": rates.LoadBalancer, "application_gateway": rates.ApplicationGateway,
		} {
			where := p.Slug + "." + part
			if !slices.Contains(rateModels[part], rate.Model) {
				t.Errorf("%s: model %q is not one of %v", where, rate.Model, rateModels[part])
			}
			if !strings.HasPrefix(rate.Source, "https://") {
				t.Errorf("%s: source %q is not an https URL", where, rate.Source)
			}
			if _, err := time.Parse(time.DateOnly, rate.AsOf); err != nil {
				t.Errorf("%s: as_of: %v", where, err)
			}
			if rate.Label == "" {
				t.Errorf("%s: no label", where)
			}
			switch rate.Model {
			case RateGateway:
				if rate.HourlyUSD+rate.NodeHourlyUSD <= 0 || rate.AddressHourlyUSD <= 0 {
					t.Errorf("%s: a gateway needs a gateway or node fee, and an address fee", where)
				}
			case RateLoadBalancer:
				if rate.HourlyUSD <= 0 {
					t.Errorf("%s: a load balancer needs an hourly fee", where)
				}
				if rate.CapacityUnits > 0 && rate.CapacityUnitHourlyUSD <= 0 {
					t.Errorf("%s: capacity units without a rate", where)
				}
				if rate.Addresses > 0 && rate.AddressHourlyUSD <= 0 {
					t.Errorf("%s: addresses without a rate", where)
				}
			case RateCapacity:
				if rate.HourlyUSD <= 0 {
					t.Errorf("%s: no hourly rate", where)
				}
			case RateInstance:
				if !slices.ContainsFunc(rate.SKUs, func(s SKURate) bool { return s.SKU == rate.DefaultSKU && s.HourlyUSD > 0 }) {
					t.Errorf("%s: default SKU %q has no rate", where, rate.DefaultSKU)
				}
				if rate.Nodes < 1 {
					t.Errorf("%s: %d nodes", where, rate.Nodes)
				}
			case RateMemory:
				if n := len(rate.Tiers); n == 0 || rate.Tiers[n-1].MaxGB != nil {
					t.Errorf("%s: the last tier must have no upper bound", where)
				}
			case RateVolume:
				if rate.GBMonthUSD <= 0 || rate.DefaultGB <= 0 || rate.MinGB <= 0 {
					t.Errorf("%s: a volume needs a rate, a default size and a minimum size", where)
				}
			case RateNotEstimated:
				if rate.Note == "" {
					t.Errorf("%s: say why it is not estimated", where)
				}
			}
		}
	}
}

// TestServiceRatesPriceTheTemplateDefaults pins the SKUs the estimate prices to the ones the
// templates deploy, so moving a template's default without its price fails here.
func TestServiceRatesPriceTheTemplateDefaults(t *testing.T) {
	rates := MustLoad().ServiceRates
	azureGB := strconv.FormatFloat(rates["azure"].Database.StorageGB*1024, 'f', -1, 64)
	for _, tc := range []struct{ file, variable, want string }{
		{"aws/variables.tf", "rds_instance_type", rates["aws"].Database.InstanceClass},
		{"aws/modules/redis/variables.tf", "cluster_mode_replicas_per_node_group", strconv.Itoa(rates["aws"].Cache.Nodes - 1)},
		{"gcp/variables.tf", "cloud_sql_tier", rates["gcp"].Database.DefaultSKU},
		{"gcp/variables.tf", "cloud_sql_disk_size", strconv.FormatFloat(rates["gcp"].Database.StorageGB, 'f', -1, 64)},
		{"gcp/variables.tf", "memorystore_memory_size_gb", strconv.FormatFloat(rates["gcp"].Cache.DefaultGB, 'f', -1, 64)},
		{"azure/variables.tf", "azure_db_sku_name", rates["azure"].Database.DefaultSKU},
		{"azure/variables.tf", "azure_db_storage_mb", azureGB},
		// One fixed gateway instance reserves ten capacity units (Azure's understanding-pricing page).
		{"azure/variables.tf", "azure_application_gateway_capacity", strconv.FormatFloat(rates["azure"].ApplicationGateway.CapacityUnits/10, 'f', -1, 64)},
	} {
		src, err := os.ReadFile(filepath.Join(templateRoot, tc.file))
		if err != nil {
			t.Fatal(err)
		}
		block := regexp.MustCompile(`(?s)variable "` + tc.variable + `" \{.*?\n\}`).FindString(string(src))
		got := regexp.MustCompile(`(?m)^\s*default\s*=\s*"?([^"\n]*)"?\s*$`).FindStringSubmatch(block)
		if got == nil {
			t.Errorf("%s: variable %q has no default to compare", tc.file, tc.variable)
			continue
		}
		if got[1] != tc.want {
			t.Errorf("%s: %s defaults to %q but the estimate prices %q", tc.file, tc.variable, got[1], tc.want)
		}
	}
	for _, p := range []string{"aws", "azure"} {
		if got, want := rates[p].Cache.DefaultSKU, MustLoad().Cache[p].DefaultTier; got != want {
			t.Errorf("%s: the estimate prices cache %q but the default tier is %q", p, got, want)
		}
	}
}

// TestLoadBalancerRatesFollowTheIngressPath pins which cloud prices which balancer (#10685): the
// shared ALB on AWS, the platform Traefik's LoadBalancer Service on Azure and Hetzner, an
// Application Gateway on Azure only, and no figure on the clouds where public hostnames are not
// offered. A zero or a borrowed rate would read as "this costs nothing".
func TestLoadBalancerRatesFollowTheIngressPath(t *testing.T) {
	rates := MustLoad().ServiceRates
	for cloud, want := range map[string]struct{ lb, agw string }{
		"aws":     {RateLoadBalancer, RateNone},
		"azure":   {RateLoadBalancer, RateLoadBalancer},
		"hetzner": {RateLoadBalancer, RateNone},
		"gcp":     {RateNotEstimated, RateNone},
		"alibaba": {RateNotEstimated, RateNone},
	} {
		if got := rates[cloud].LoadBalancer.Model; got != want.lb {
			t.Errorf("%s: load_balancer model %q, want %q", cloud, got, want.lb)
		}
		if got := rates[cloud].ApplicationGateway.Model; got != want.agw {
			t.Errorf("%s: application_gateway model %q, want %q", cloud, got, want.agw)
		}
	}
	// The Azure template's gateway runs one fixed instance, which reserves ten capacity units.
	if got := rates["azure"].ApplicationGateway.CapacityUnits; got != 10 {
		t.Errorf("azure: application gateway priced at %v capacity units, want 10 (one instance)", got)
	}
}
