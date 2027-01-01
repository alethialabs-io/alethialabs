// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// clusterNameOutputKey is the tofu-output key each cloud's ConfigureKubeconfig reads the
// cluster name from (ExtractClusterName checks all five).
func clusterNameOutputKey(providerSlug string) string {
	switch providerSlug {
	case "gcp":
		return "gke_cluster_name"
	case "azure":
		return "aks_cluster_name"
	case "alibaba":
		return "ack_cluster_name"
	case "hetzner":
		return "talos_cluster_name"
	default:
		return "eks_cluster_name"
	}
}

// InspectCluster reads the current ArgoCD add-on health, GitOps apps-Application status,
// and Trivy security posture from an already-provisioned cluster WITHOUT a deploy — the
// day-2 "keep proving it" refresh. It acquires kubeconfig via the cloud provider from the
// given tofu outputs (the drift run's workspace outputs — alibaba needs the sensitive
// `kubeconfig` output and hetzner the `talosconfig` one, neither synthesizable), falling back to a
// synthesized cluster-name entry so aws/gcp/azure work with nil outputs. Then it runs the
// same probes the deploy path uses (argocd.ReadAddOnHealth + readGitopsSnapshot +
// argocd.ReadSecurityPosture). On hetzner, talosMint mints the kubeconfig from the
// `talosconfig` output instead of reading the stored certificate (see talos_remint.go).
// It is NOT read-only: on a dedicated placement it also runs the stranded bootstrap-hook reconcile
// (reapStrandedBootstrapHooks), which requests deletion of keyless bootstrap hooks whose ArgoCD
// operation ended without running a delete policy, under the conditions in bootstrap_reaper.go.
// Everything else here only reads.
// Best-effort by design: no cluster name, an unknown
// provider, or a kubeconfig failure returns (nil, nil, nil) — a day-2 job (drift) must
// never fail because the cluster is briefly unreachable. Cloud creds are assumed already
// activated by the caller. Outputs must never be persisted by callers — they can contain
// sensitive values.
func InspectCluster(
	ctx context.Context,
	vc *types.ProjectConfig,
	providerSlug string,
	outputs map[string]interface{},
	talosMint TalosconfigMinter,
	stdout, stderr io.Writer,
) (map[string]argocd.AddOnHealth, *argocd.SecurityPosture, *argocd.GitopsStatus) {
	if vc == nil || vc.Cluster.ClusterName == "" {
		return nil, nil, nil
	}
	provider, err := cloud.NewCloudProvider(providerSlug)
	if err != nil {
		fmt.Fprintf(stderr, "Cluster inspection skipped: %v\n", err)
		return nil, nil, nil
	}
	merged := clusterOutputs(vc, providerSlug, outputs)
	// On hetzner the kubeconfig is minted now from the talosconfig (#5330). The stored certificate
	// expires after the cluster's admin_kubeconfig_cert_lifetime, and every read below is best-effort,
	// so inspecting with it skipped add-on health and posture with no error anyone would see.
	if err := configureFreshKubeconfig(ctx, provider, vc, providerSlug, talosMint, merged, stdout); err != nil {
		fmt.Fprintf(stderr, "Cluster inspection skipped (kubeconfig): %v\n", err)
		return nil, nil, nil
	}

	var addonStatus map[string]argocd.AddOnHealth
	if len(vc.AddOns) > 0 {
		addonStatus = argocd.ReadAddOnHealth(argocd.AllAddOnNames(vc.AddOns), stdout, stderr)
	}
	// GitOps snapshot (issue #574): day-2 refresh of the apps Application's revision +
	// per-service health, same read the deploy's success path records.
	gitops := readGitopsSnapshot(vc.Repositories.AppsDestinationRepo != "", vc.Repositories.AppsDestinationRepo, stdout, stderr)
	// The day-2 re-read of why a public service's certificate is not issued (#10685), on the
	// dedicated placements where the services run in appNamespace and cert-manager issues them.
	if selectPlacementPath(vc.PlacementMode, providerSlug) == placementDedicated && (providerSlug == "azure" || providerSlug == "hetzner") {
		gitops.Certificates = argocd.ReadServiceCertificates(appNamespace, stderr)
	}
	// The day-2 half of the stranded bootstrap-hook reconcile (#6413): between deploys this is the
	// run that removes a bootstrap-only hook whose operation ended without running a delete policy.
	// Dedicated placements only, matching the deploy path that renders the bootstrap.
	if bootstrapReapApplies(vc, providerSlug) {
		reapStrandedBootstrapHooks(ctx, argocd.UserAppsApplicationName, appNamespace, stdout, stderr)
		reapStrandedBootstrapHooks(ctx, argocd.SharedAppName, appNamespace, stdout, stderr) // #10677
	}
	sec := argocd.ReadSecurityPosture(stdout, stderr)
	return addonStatus, &sec, gitops
}
