// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"reflect"
	"strings"

	tfjson "github.com/hashicorp/terraform-json"
)

// This file is the EKS and AKS half of the autoscaled-count rule whose GKE half is
// gkeautoscaler.go: a node group's or node pool's count that moved within the autoscaling bounds
// the resource itself records, identically, in both views of state. Read that file's comment
// first; the reasoning (why it is KUBERNETES-OWNED and not representational, why a template's
// `lifecycle.ignore_changes` cannot fix it, what stays trusted) is the same and is not repeated.
//
// The shapes are the ones infra/templates/project produces, and no other:
//
//   - aws: `aws_eks_node_group` from terraform-aws-modules/eks (aws/modules/eks/node_groups.tf),
//     whose `scaling_config` block carries `min_size`, `max_size` and `desired_size`. The count is
//     NESTED, so the dismissal is the one leaf `scaling_config[0].desired_size`, never the whole
//     block: a changed `min_size` or `max_size` is a leaf of its own and stays drift.
//   - azure: the cluster's `default_node_pool` (azure/modules/aks/main.tf, `ignore_changes =
//     [default_node_pool[0].node_count]`) — the leaf `default_node_pool[0].node_count` — and every
//     `azurerm_kubernetes_cluster_node_pool` the module creates (extra, named, spot), whose
//     `node_count` is top level. The template fixes `auto_scaling_enabled = true` on all of them;
//     the rule requires it in both views, under azurerm 4+/5's attribute name (the 3.x name
//     `enable_auto_scaling` is not read, so a 3.x state fails closed).
//
// WHO MOVES THE COUNT. On azure it is AKS's cluster autoscaler, which `auto_scaling_enabled` turns
// on inside the managed control plane — the exact analogue of GKE. On aws the template's node
// autoscaler is Karpenter, which launches its own nodes and does NOT resize a managed node group;
// what moves `desired_size` within its bounds there is a cluster-autoscaler a customer runs, or an
// in-bounds manual scale (`eksctl scale nodegroup`, the console). The rule trusts that the same way
// the GKE rule trusts an in-bounds manual resize: terraform-aws-modules itself treats desired_size
// as runtime-owned (it ignores changes to it), the count stays inside bounds the configuration
// declares, and the group is still NAMED in the posture under kubernetes_owned.
//
// WHY THIS CANNOT HIDE A REAL CHANGE. The dismissal is the count leaf only, and only when:
//
//   - the resource is of the exact type under the exact hashicorp provider, with an id identical
//     and non-empty in both views;
//   - the bounds live in exactly ONE block (EKS `scaling_config`, AKS `default_node_pool`) in both
//     views, and the bound pair is identical in both views — a bound changed out of band is a leaf
//     of its own and also refuses this rule, so a widened max cannot launder the count it admits;
//   - the bounds are whole numbers with 0 <= min <= max and max > 0, and (azure) auto-scaling is
//     enabled in both views;
//   - both the recorded and the refreshed count are whole numbers inside [min, max], and differ.
//
// Every other leaf on the resource — inside the same block or not — is judged on its own in
// examine, so it either earns its own reason or keeps the whole resource as drift.

// autoscaledCountLeaves returns the one leaf path (as diffLeaves spells it) of an EKS node group's
// desired_size or an AKS pool's node_count that moved within that resource's own autoscaling bounds,
// or nil. See the file comment.
func autoscaledCountLeaves(rc *tfjson.ResourceChange, before, after map[string]any) map[string]struct{} {
	if _, ok := sameNonEmpty(before, after, "id"); !ok {
		return nil
	}
	var leaf string
	switch {
	case strings.HasSuffix(rc.ProviderName, awsProviderSuffix) && rc.Type == "aws_eks_node_group":
		if !countWithinBounds(before, after, "scaling_config", "desired_size", "min_size", "max_size", "") {
			return nil
		}
		leaf = "scaling_config[0].desired_size"
	case strings.HasSuffix(rc.ProviderName, azurermProviderSuffix) && rc.Type == "azurerm_kubernetes_cluster":
		if !countWithinBounds(before, after, "default_node_pool", "node_count", "min_count", "max_count", "auto_scaling_enabled") {
			return nil
		}
		leaf = "default_node_pool[0].node_count"
	case strings.HasSuffix(rc.ProviderName, azurermProviderSuffix) && rc.Type == "azurerm_kubernetes_cluster_node_pool":
		if !countWithinBounds(before, after, "", "node_count", "min_count", "max_count", "auto_scaling_enabled") {
			return nil
		}
		leaf = "node_count"
	default:
		return nil
	}
	return map[string]struct{}{leaf: {}}
}

// countWithinBounds reports whether the count attribute moved between before and after while both
// values stay whole numbers inside the [lo, hi] bounds that are identical in both views. The
// attributes are read from the single block named block, or from the resource itself when block is
// "". When enabled is not "", that boolean must be true in both views.
func countWithinBounds(before, after map[string]any, block, count, lo, hi, enabled string) bool {
	sides := [2]map[string]any{before, after}
	if block != "" {
		for i, side := range sides {
			blocks, ok := objectList(side[block])
			if !ok || len(blocks) != 1 {
				return false
			}
			sides[i] = blocks[0].(map[string]any)
		}
	}
	b, a := sides[0], sides[1]
	if reflect.DeepEqual(b[count], a[count]) {
		return false
	}
	for _, k := range []string{lo, hi, enabled} {
		if k != "" && !reflect.DeepEqual(b[k], a[k]) {
			return false
		}
	}
	if enabled != "" && a[enabled] != true {
		return false
	}
	lower, okLo := wholeNumber(a[lo])
	upper, okHi := wholeNumber(a[hi])
	if !okLo || !okHi || lower < 0 || upper <= 0 || lower > upper {
		return false
	}
	for _, side := range sides {
		n, ok := wholeNumber(side[count])
		if !ok || n < lower || n > upper {
			return false
		}
	}
	return true
}
