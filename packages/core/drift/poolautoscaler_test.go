// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The three autoscaled shapes infra/templates/project produces outside GCP, each as the refresh-only
// drift entry the autoscaler leaves: bounds min 1 / max 3, recorded count 1, refreshed count 2.
// Each also carries one representational leaf the real fixtures show next to it (labels null -> {}
// on the EKS group, aws_fabric_refresh.json; tags/zones null -> empty on the default pool,
// azure_refresh_noise.json), so the in-scope verdict proves the count leaf and the noise are judged
// separately rather than the whole block being waved through.
const (
	eksGroup   = `module.eks[0].module.eks.module.eks_managed_node_group["eks_workers"].aws_eks_node_group.this[0]`
	aksCluster = "module.aks[0].azurerm_kubernetes_cluster.this"
	aksPool    = `module.aks[0].azurerm_kubernetes_cluster_node_pool.named["batch"]`
)

// poolCase is one autoscaled resource: its address, type, provider, the two views, and the leaf the
// rule may dismiss.
type poolCase struct {
	addr, typ, prov, leaf string
	before, after         map[string]any
}

// eksCase is an EKS managed node group whose desired_size the autoscaler moved 1 -> 2.
func eksCase() poolCase {
	view := func(desired float64, labels any) map[string]any {
		return map[string]any{
			"id": "c:c-ng", "cluster_name": "c", "node_group_name": "c-ng", "labels": labels,
			"scaling_config": []any{map[string]any{"min_size": 1.0, "max_size": 3.0, "desired_size": desired}},
		}
	}
	return poolCase{eksGroup, "aws_eks_node_group", awsProv, "scaling_config[0].desired_size", view(1, nil), view(2, map[string]any{})}
}

// aksClusterCase is an AKS cluster whose default pool's node_count the autoscaler moved 1 -> 2.
func aksClusterCase() poolCase {
	view := func(count float64, tags, zones any) map[string]any {
		return map[string]any{
			"id": "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c", "name": "c",
			"default_node_pool": []any{map[string]any{
				"name": "default", "node_count": count, "min_count": 1.0, "max_count": 3.0, "auto_scaling_enabled": true,
				"tags": tags, "zones": zones,
			}},
		}
	}
	return poolCase{aksCluster, "azurerm_kubernetes_cluster", azProv, "default_node_pool[0].node_count", view(1, nil, nil), view(2, map[string]any{}, []any{})}
}

// aksPoolCase is a separate AKS node pool whose node_count the autoscaler moved 1 -> 2.
func aksPoolCase() poolCase {
	view := func(count float64) map[string]any {
		return map[string]any{
			"id":   "/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/c/agentPools/batch",
			"name": "batch", "node_count": count, "min_count": 1.0, "max_count": 3.0, "auto_scaling_enabled": true,
		}
	}
	return poolCase{aksPool, "azurerm_kubernetes_cluster_node_pool", azProv, "node_count", view(1), view(2)}
}

// plan wraps the case as a one-entry refresh-only plan.
func (c poolCase) plan() *tfjson.Plan {
	return &tfjson.Plan{ResourceDrift: []*tfjson.ResourceChange{{
		Address: c.addr, Mode: tfjson.ManagedResourceMode, Type: c.typ, ProviderName: c.prov,
		Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}, Before: c.before, After: c.after},
	}}}
}

// countBlock returns the map holding the count and bounds in one view: the single block for the
// nested shapes, the resource itself for the AKS pool.
func (c poolCase) countBlock(side map[string]any) map[string]any {
	switch c.typ {
	case "aws_eks_node_group":
		return side["scaling_config"].([]any)[0].(map[string]any)
	case "azurerm_kubernetes_cluster":
		return side["default_node_pool"].([]any)[0].(map[string]any)
	default:
		return side
	}
}

// countKeys names the count, min and max keys of the case's shape.
func (c poolCase) countKeys() (count, lo, hi string) {
	if c.typ == "aws_eks_node_group" {
		return "desired_size", "min_size", "max_size"
	}
	return "node_count", "min_count", "max_count"
}

// verdictOf analyzes the case and returns its dismissal, or nil when it stayed drift (failing when
// it is neither).
func verdictOf(t *testing.T, c poolCase) *NormalizedResource {
	t.Helper()
	p := Analyze(c.plan())
	for i := range p.NormalizedDetails {
		if p.NormalizedDetails[i].Address == c.addr {
			return &p.NormalizedDetails[i]
		}
	}
	for _, d := range p.Details {
		if d.Address == c.addr {
			return nil
		}
	}
	t.Fatalf("%s is neither dismissed nor drifted", c.addr)
	return nil
}

// TestAutoscaledPoolsAreKubernetesOwned: each in-bounds move is dismissed, named under
// kubernetes_owned, with the count leaf AND its representational neighbours listed — the posture is
// in sync and the resource is still visible.
func TestAutoscaledPoolsAreKubernetesOwned(t *testing.T) {
	for name, tc := range map[string]struct {
		c    poolCase
		want string
	}{
		"eks managed node group": {eksCase(), "labels,scaling_config[0].desired_size"},
		"aks default node pool":  {aksClusterCase(), "default_node_pool[0].node_count,default_node_pool[0].tags,default_node_pool[0].zones"},
		"aks separate node pool": {aksPoolCase(), "node_count"},
	} {
		t.Run(name, func(t *testing.T) {
			p := Analyze(tc.c.plan())
			if !p.InSync || p.Drifted != 0 {
				t.Fatalf("want in sync, got drifted=%d %+v", p.Drifted, p.Details)
			}
			n := verdictOf(t, tc.c)
			if n == nil || n.Reason != ReasonKubernetesOwned {
				t.Fatalf("got %+v, want kubernetes_owned", n)
			}
			if !strings.Contains(","+strings.Join(n.Attributes, ",")+",", ","+tc.c.leaf+",") {
				t.Errorf("attributes %v do not name the count leaf %s", n.Attributes, tc.c.leaf)
			}
			if got := strings.Join(n.Attributes, ","); got != tc.want {
				t.Errorf("attributes %s, want %s", got, tc.want)
			}
		})
	}
}

// TestTableP_PoolAutoscalerNarrowings: each row changes ONE thing about an in-bounds move, after
// which the resource must stay drift; it runs against all three shapes. The control row must be
// dismissed, so no row can pass for the wrong reason.
func TestTableP_PoolAutoscalerNarrowings(t *testing.T) {
	type mutation func(c *poolCase)
	setBoth := func(c *poolCase, key string, v any) {
		c.countBlock(c.before)[key] = v
		c.countBlock(c.after)[key] = v
	}
	rows := map[string]struct {
		mutate mutation
		drift  bool
		only   string // restrict to one resource type ("" = all three)
	}{
		"control: moved up within the bounds": {mutate: func(*poolCase) {}},
		"control: moved down to the min": {mutate: func(c *poolCase) {
			cnt, _, _ := c.countKeys()
			c.countBlock(c.before)[cnt], c.countBlock(c.after)[cnt] = 3.0, 1.0
		}},
		"moved above max": {drift: true, mutate: func(c *poolCase) {
			cnt, _, _ := c.countKeys()
			c.countBlock(c.after)[cnt] = 4.0
		}},
		"recorded below min": {drift: true, mutate: func(c *poolCase) {
			cnt, _, _ := c.countKeys()
			c.countBlock(c.before)[cnt] = 0.0
		}},
		"a fractional count": {drift: true, mutate: func(c *poolCase) {
			cnt, _, _ := c.countKeys()
			c.countBlock(c.after)[cnt] = 1.5
		}},
		"a string count": {drift: true, mutate: func(c *poolCase) {
			cnt, _, _ := c.countKeys()
			c.countBlock(c.after)[cnt] = "2"
		}},
		"the max was raised out of band to admit the count": {drift: true, mutate: func(c *poolCase) {
			cnt, _, hi := c.countKeys()
			c.countBlock(c.after)[hi], c.countBlock(c.after)[cnt] = 5.0, 5.0
		}},
		"the min was lowered out of band": {drift: true, mutate: func(c *poolCase) {
			_, lo, _ := c.countKeys()
			c.countBlock(c.after)[lo] = 0.0
		}},
		"no bounds in either view": {drift: true, mutate: func(c *poolCase) {
			_, lo, hi := c.countKeys()
			setBoth(c, lo, nil)
			setBoth(c, hi, nil)
		}},
		"inverted bounds": {drift: true, mutate: func(c *poolCase) {
			_, lo, hi := c.countKeys()
			setBoth(c, lo, 3.0)
			setBoth(c, hi, 1.0)
		}},
		"a zero max": {drift: true, mutate: func(c *poolCase) {
			cnt, lo, hi := c.countKeys()
			setBoth(c, lo, 0.0)
			setBoth(c, hi, 0.0)
			c.countBlock(c.before)[cnt], c.countBlock(c.after)[cnt] = 0.0, 0.0
			c.countBlock(c.after)["name"] = "renamed" // something must still differ
		}},
		"a negative min": {drift: true, mutate: func(c *poolCase) {
			_, lo, _ := c.countKeys()
			setBoth(c, lo, -1.0)
		}},
		"the resource's id differs between the views": {drift: true, mutate: func(c *poolCase) {
			c.after["id"] = "other"
		}},
		"the resource has no id": {drift: true, mutate: func(c *poolCase) {
			c.before["id"], c.after["id"] = "", ""
		}},
		"a different provider": {drift: true, mutate: func(c *poolCase) {
			c.prov = "registry.opentofu.org/example/fork"
		}},
		"another attribute changed too": {drift: true, mutate: func(c *poolCase) {
			c.after["name"] = "renamed"
		}},
		"another leaf in the same block changed too": {drift: true, only: "nested", mutate: func(c *poolCase) {
			c.countBlock(c.after)["name"] = "renamed"
		}},
		"two blocks": {drift: true, only: "nested", mutate: func(c *poolCase) {
			key := "scaling_config"
			if c.typ == "azurerm_kubernetes_cluster" {
				key = "default_node_pool"
			}
			c.before[key] = append(c.before[key].([]any), c.countBlock(c.before))
			c.after[key] = append(c.after[key].([]any), c.countBlock(c.after))
		}},
		"the block is not a list of objects": {drift: true, only: "nested", mutate: func(c *poolCase) {
			key := "scaling_config"
			if c.typ == "azurerm_kubernetes_cluster" {
				key = "default_node_pool"
			}
			c.after[key] = []any{"not an object"}
		}},
		"auto-scaling disabled in both views": {drift: true, only: "azure", mutate: func(c *poolCase) {
			setBoth(c, "auto_scaling_enabled", false)
		}},
		"auto-scaling enabled out of band": {drift: true, only: "azure", mutate: func(c *poolCase) {
			c.countBlock(c.before)["auto_scaling_enabled"] = false
		}},
		"auto-scaling under the azurerm 3.x name": {drift: true, only: "azure", mutate: func(c *poolCase) {
			for _, side := range []map[string]any{c.countBlock(c.before), c.countBlock(c.after)} {
				delete(side, "auto_scaling_enabled")
				side["enable_auto_scaling"] = true
			}
		}},
	}
	cases := map[string]func() poolCase{"eks": eksCase, "aks cluster": aksClusterCase, "aks pool": aksPoolCase}
	for name, r := range rows {
		for cname, mk := range cases {
			c := mk()
			nested := c.typ != "azurerm_kubernetes_cluster_node_pool"
			azure := c.prov == azProv
			if (r.only == "nested" && !nested) || (r.only == "azure" && !azure) {
				continue
			}
			t.Run(name+"/"+cname, func(t *testing.T) {
				r.mutate(&c)
				n := verdictOf(t, c)
				if r.drift && n != nil {
					t.Fatalf("dismissed (%s %v) — this narrowing must keep it as drift", n.Reason, n.Attributes)
				}
				if !r.drift && (n == nil || n.Reason != ReasonKubernetesOwned) {
					t.Fatalf("got %+v, want kubernetes_owned", n)
				}
			})
		}
	}
}

// TestAutoscaledCountLeavesIgnoresOtherTypes: the rule recognises the three shapes only — a GKE
// pool (its own rule), a provider-mismatched type, and an unrelated resource with the same keys all
// return nil.
func TestAutoscaledCountLeavesIgnoresOtherTypes(t *testing.T) {
	c := aksPoolCase()
	for _, rc := range []*tfjson.ResourceChange{
		{Type: "google_container_node_pool", ProviderName: "registry.opentofu.org/hashicorp/google"},
		{Type: "aws_eks_node_group", ProviderName: azProv},
		{Type: "azurerm_kubernetes_cluster_node_pool", ProviderName: awsProv},
		{Type: "azurerm_virtual_machine_scale_set", ProviderName: azProv},
	} {
		if got := autoscaledCountLeaves(rc, c.before, c.after); got != nil {
			t.Errorf("%s under %s: %v, want nil", rc.Type, rc.ProviderName, got)
		}
	}
}
