// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The fixture pool (testdata/gcp_fabric_refresh.json) declares autoscaling min 3 / max 4 per zone
// and records node_count 3 in both views. scalePool reproduces nightly run 51303136609's shape on
// it: the autoscaler resized the pool, so the refreshed pool — and the cluster's node_pool element
// that mirrors it — read the new count while the recorded pool keeps the applied one.
func scalePool(t *testing.T, plan *tfjson.Plan, n float64) {
	t.Helper()
	live, _ := poolViews(t, plan)
	live["node_count"] = n
	after(t, plan, gkePool)["node_count"] = n
	clusterPool(t, plan, 0)["node_count"] = n
	if prior := statePrior(t, plan, gkeClusterAddr).AttributeValues["node_pool"]; prior != nil {
		prior.([]any)[0].(map[string]any)["node_count"] = n
	}
}

// poolVerdict returns the pool's dismissal, or nil when it stayed drift (failing when it is neither).
func poolVerdict(t *testing.T, p *Posture) *NormalizedResource {
	t.Helper()
	for i := range p.NormalizedDetails {
		if p.NormalizedDetails[i].Address == gkePool {
			return &p.NormalizedDetails[i]
		}
	}
	for _, d := range p.Details {
		if d.Address == gkePool {
			return nil
		}
	}
	t.Fatal("pool is neither dismissed nor drifted")
	return nil
}

// TestGKEAutoscaledPoolIsKubernetesOwned is run 51303136609 stated as the fixed verdict: the whole
// environment is in sync, and the pool is still NAMED, under kubernetes_owned, with node_count among
// its attributes — never hidden under the empty_collection its other three leaves would earn.
func TestGKEAutoscaledPoolIsKubernetesOwned(t *testing.T) {
	plan := loadPlan(t, gcpFixture)
	scalePool(t, plan, 4)
	p := withGCPSchemas(t)(plan)
	if !p.InSync || p.Drifted != 0 {
		t.Fatalf("want in sync, got drifted=%d %+v", p.Drifted, p.Details)
	}
	n := poolVerdict(t, p)
	if n == nil || n.Reason != ReasonKubernetesOwned {
		t.Fatalf("pool: %+v, want kubernetes_owned", n)
	}
	want := "node_config[0].resource_manager_tags,node_config[0].storage_pools,node_config[0].tags,node_count"
	if got := strings.Join(n.Attributes, ","); got != want {
		t.Errorf("attributes %s, want %s", got, want)
	}
}

// TestTableG_AutoscalerNarrowings: each row changes ONE thing about the resized pool, after which
// it must stay drift. The control row (an in-bounds resize) must be dismissed, so no row can pass
// for the wrong reason.
func TestTableG_AutoscalerNarrowings(t *testing.T) {
	rows := map[string]struct {
		n      float64
		mutate func(t *testing.T, plan *tfjson.Plan)
		drift  bool
	}{
		"control: resized up within the bounds": {n: 4},
		"resized above max":                     {n: 5, drift: true},
		"resized below min":                     {n: 2, drift: true},
		"a fractional count":                    {n: 3.5, drift: true},
		"no autoscaling block in either view": {n: 4, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			setPoolBoth(t, plan, "autoscaling", nil)
			after(t, plan, gkePool)["autoscaling"] = nil
		}},
		"the max was raised out of band to admit the count": {n: 5, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			a := deepCopy(t, after(t, plan, gkePool)["autoscaling"]).([]any)
			a[0].(map[string]any)["max_node_count"] = 5.0
			after(t, plan, gkePool)["autoscaling"] = a
		}},
		"the pool is on total bounds": {n: 4, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			for _, side := range []map[string]any{before(t, plan, gkePool), after(t, plan, gkePool)} {
				a := deepCopy(t, side["autoscaling"]).([]any)
				b := a[0].(map[string]any)
				b["min_node_count"], b["max_node_count"] = 0.0, 0.0
				b["total_min_node_count"], b["total_max_node_count"] = 3.0, 4.0
				side["autoscaling"] = a
			}
		}},
		"the pool's id differs between the views (another pool)": {n: 4, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			after(t, plan, gkePool)["id"] = "projects/example-project/locations/europe-west3-a/clusters/c/nodePools/other"
		}},
		"the pool is under google-beta": {n: 4, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			driftEntry(t, plan, gkePool).ProviderName = "registry.opentofu.org/hashicorp/google-beta"
		}},
		"another attribute changed too": {n: 4, drift: true, mutate: func(t *testing.T, plan *tfjson.Plan) {
			after(t, plan, gkePool)["version"] = "9.99.0-gke.1"
		}},
	}
	for name, r := range rows {
		t.Run(name, func(t *testing.T) {
			plan := loadPlan(t, gcpFixture)
			after(t, plan, gkePool)["node_count"] = r.n
			if r.mutate != nil {
				r.mutate(t, plan)
			}
			n := poolVerdict(t, withGCPSchemas(t)(onlyDrift(t, plan, gkePool)))
			if r.drift && n != nil {
				t.Fatalf("pool was dismissed (%s) — this narrowing must keep it as drift", n.Reason)
			}
			if !r.drift && (n == nil || n.Reason != ReasonKubernetesOwned) {
				t.Fatalf("pool: %+v, want kubernetes_owned", n)
			}
		})
	}
}

// TestWholeNumber pins the count reader: only a whole JSON number is a count.
func TestWholeNumber(t *testing.T) {
	for _, c := range []struct {
		v  any
		n  int
		ok bool
	}{{2.0, 2, true}, {0.0, 0, true}, {2.5, 0, false}, {"2", 0, false}, {nil, 0, false}, {1e12, 0, false}} {
		n, ok := wholeNumber(c.v)
		if n != c.n || ok != c.ok {
			t.Errorf("wholeNumber(%v) = %d, %v; want %d, %v", c.v, n, ok, c.n, c.ok)
		}
	}
}
