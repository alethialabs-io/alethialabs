// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// clusterNameOutput is the tofu output each template names its cluster in.
var clusterNameOutput = map[string]string{
	"aws":     "eks_cluster_name",
	"azure":   "aks_cluster_name",
	"gcp":     "gke_cluster_name",
	"hetzner": "talos_cluster_name",
}

// TargetFromConfig builds a Target from a job's project config and the environment's tofu outputs
// (the probe already reads both). The designed version is resolved exactly as the template receives
// it (cloud.ResolveK8sVersion), so an unpinned design compares against the catalog default that was
// actually applied. The cluster name prefers the output (what was built) over the snapshot.
func TargetFromConfig(provider string, vc *types.ProjectConfig, outputs map[string]interface{}) Target {
	t := Target{Provider: provider}
	if vc == nil {
		return t
	}
	t.Region = vc.Region
	t.AccountID = vc.CloudAccountID
	t.ClusterName = vc.Cluster.ClusterName
	if s, ok := outputs[clusterNameOutput[provider]].(string); ok && s != "" {
		t.ClusterName = s
	}
	if provider == "azure" {
		t.ResourceGroup = vc.CloudResourceGroup
		if s, ok := outputs["resource_group_name"].(string); ok && s != "" {
			t.ResourceGroup = s
		}
	}
	t.Designed = cloud.ResolveK8sVersion(provider, vc.Cluster.ClusterVersion)
	return t
}
