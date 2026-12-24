// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"math"
	"reflect"
	"strings"

	tfjson "github.com/hashicorp/terraform-json"
)

// This file is the GKE half of the KUBERNETES-OWNED tier (ReasonKubernetesOwned): a node pool's
// `node_count` that the GKE cluster autoscaler moved.
//
// The shape it exists for, measured on the scheduled e2e nightly run 51303136609 (gcp, dimension=
// floor, main's tree d503b78, 2026-12-23): the idempotency re-prove read drifted=1, and the one
// drift was
//
//	module.gke[0].google_container_node_pool.default[0]
//	    node_count  1 -> 2
//	    node_config.{resource_manager_tags, storage_pools, tags}  null -> []   (empty_collection)
//
// The pool is declared with `autoscaling { min_node_count = 1, max_node_count = 2 }` and no
// `node_count` (infra/templates/project/gcp/modules/gke/main.tf). The cluster autoscaler scaled the
// pool up for the workloads the run installs; the next refresh read the instance group's new size
// into the Optional+Computed `node_count`. The dev-branch floor of 2026-12-22 (run 51159843152), on
// the same template and drift code, had the identical null -> [] collections dismissed and passed —
// its pool simply had not scaled. So the verdict depended on whether the autoscaler happened to act
// before the re-prove, not on the infrastructure.
//
// A template change cannot fix it. The configuration never sets `node_count` — the provider docs
// say it "should not be used alongside autoscaling" — so a normal plan already proposes nothing;
// the delta exists only in a refresh-only plan's resource_drift, which `lifecycle.ignore_changes`
// does not govern (the same finding as gcpbackref.go, backref.go, awsbackref.go).
//
// WHY IT IS KUBERNETES-OWNED, AND NOT REPRESENTATIONAL. The pool did change: it has a different
// number of nodes. What owns that change is the cluster's autoscaler, acting within bounds the
// configuration itself declares — the same standing as the AWS Load Balancer Controller's
// security-group rule (k8sowned.go), and so the same reason, ranked weakest and kept visible in the
// posture's NormalizedDetails. The evidence here is the pool's own state rather than a scan-time
// cluster read: the bounds the autoscaler is confined to are recorded on the resource.
//
// WHY THIS CANNOT HIDE A REAL CHANGE. The dismissal is the `node_count` root only, and only when:
//
//   - the resource is a hashicorp/google `google_container_node_pool` (google-beta is a different
//     provider address and is not matched) whose id is identical and non-empty in both views;
//   - `autoscaling` is exactly ONE block, identical in both views — a bound changed out of band is
//     a delta on `autoscaling`, judged on its own and never dismissed here, and it also refuses this
//     rule, so a widened max cannot launder the count it admits;
//   - the bounds are the PER-ZONE pair (`min_node_count` <= `max_node_count`, max > 0) with the
//     total pair unset (0). `node_count` is per instance group, i.e. per zone, so only the per-zone
//     bounds are comparable to it. A pool on total bounds stays drift (a stated, fail-closed limit);
//   - both the recorded and the refreshed `node_count` are whole numbers inside [min, max].
//
// So a manual resize outside the bounds, a resize of a pool with no autoscaling, a pool whose
// autoscaling was disabled or re-bounded, and any other attribute on the pool (judged leaf by leaf
// in examine) all stay drift. What remains trusted is the autoscaler itself: an operator who resizes
// an autoscaled pool by hand to a size inside its own declared bounds is reported as
// kubernetes-owned — which is a change the autoscaler would undo or keep on its own terms anyway,
// and it is still named in the posture.

// gkeAutoscalerOwnedRoots returns {"node_count"} when a GKE node pool's node count moved within the
// autoscaling bounds that pool declares identically in both views, or nil. See the file comment.
func gkeAutoscalerOwnedRoots(rc *tfjson.ResourceChange, before, after map[string]any) map[string]struct{} {
	if !strings.HasSuffix(rc.ProviderName, googleProviderSuffix) || rc.Type != "google_container_node_pool" {
		return nil
	}
	if _, ok := sameNonEmpty(before, after, "id"); !ok {
		return nil
	}
	if reflect.DeepEqual(before["node_count"], after["node_count"]) {
		return nil
	}
	if !reflect.DeepEqual(before["autoscaling"], after["autoscaling"]) {
		return nil
	}
	blocks, ok := objectList(after["autoscaling"])
	if !ok || len(blocks) != 1 {
		return nil
	}
	b := blocks[0].(map[string]any)
	lo, okLo := wholeNumber(b["min_node_count"])
	hi, okHi := wholeNumber(b["max_node_count"])
	tlo, okTlo := wholeNumber(b["total_min_node_count"])
	thi, okThi := wholeNumber(b["total_max_node_count"])
	if !okLo || !okHi || !okTlo || !okThi || tlo != 0 || thi != 0 || hi <= 0 || lo < 0 || lo > hi {
		return nil
	}
	for _, side := range []map[string]any{before, after} {
		n, ok := wholeNumber(side["node_count"])
		if !ok || n < lo || n > hi {
			return nil
		}
	}
	return map[string]struct{}{"node_count": {}}
}

// wholeNumber reads a JSON number that is a whole value. Anything else — null, a string, a
// fraction — is not one.
func wholeNumber(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || math.IsInf(f, 0) || f < math.MinInt32 || f > math.MaxInt32 {
		return 0, false
	}
	return int(f), true
}
