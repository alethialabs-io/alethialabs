// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

type CloudProvider interface {
	Name() string
	RequiredCLIs() []string
	ProviderTfvars(config *types.ProjectConfig) map[string]interface{}
	// ValidateConfig refuses a project config this cloud's templates cannot provision.
	//
	// It is a SIBLING of ProviderTfvars, not an error return added to it, on purpose:
	// ProviderTfvars is also called by destroy, drift and state import, and those paths must
	// keep working on a stack that was already applied with a bad value. Only the deploy/plan
	// path calls this (packages/core/provisioner/deploy.go) — the asymmetry is deliberate and
	// documented at that call site. See validate.go for the rules and the drift guard.
	ValidateConfig(config *types.ProjectConfig) error
	ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error
}

func NewCloudProvider(provider string) (CloudProvider, error) {
	// Switch on types.CloudProvider so `exhaustive` forces a case for every cloud_provider
	// value — adding a cloud to the enum SSOT makes wiring it here (or explicitly marking it
	// "coming soon") mandatory, and removing one is a compile error.
	switch types.CloudProvider(provider) {
	case types.CloudProviderAws:
		return &awsProvider{}, nil
	case types.CloudProviderGcp:
		return &gcpProvider{}, nil
	case types.CloudProviderAzure:
		return &azureProvider{}, nil
	case types.CloudProviderHetzner:
		// Self-managed Talos Linux Kubernetes on cheap Hetzner Cloud VMs.
		return &hetznerProvider{}, nil
	case types.CloudProviderAlibaba:
		// Full managed stack (ACK + ApsaraDB / Redis / MNS / Tablestore / OSS / KMS / DNS).
		return &alibabaProvider{}, nil
	case types.CloudProviderCivo:
		// Managed Civo Kubernetes (k3s). Hidden in the catalog until a floor proof passes.
		return &civoProvider{}, nil
	case types.CloudProviderDigitalocean, types.CloudProviderOvh:
		// Connectable today (identity + connection test); OpenTofu provisioning
		// templates land in a later pass.
		return nil, fmt.Errorf("provisioning for %s is coming soon (the account can be connected, but clusters can't be provisioned on it yet)", provider)
	default:
		return nil, fmt.Errorf("unsupported cloud provider: %s", provider)
	}
}

// ExtractClusterName reads the K8s cluster name from OpenTofu outputs. It prefers the
// provider-prefixed keys the managed templates emit; when none is present it falls back
// to the generic `cluster_name` key. That generic fallback is the BYO-IaC output contract
// (documented in bring-your-own-iac.mdx): a customer's own module names its output
// `cluster_name`, and without this fallback ExtractClusterName returned "" for it — which
// silently skipped kubeconfig, reachability, ArgoCD and every add-on while the deploy still
// reported success. Provider-prefixed keys stay FIRST so managed templates are unchanged.
func ExtractClusterName(outputs map[string]interface{}) string {
	keys := []string{"eks_cluster_name", "gke_cluster_name", "aks_cluster_name", "talos_cluster_name", "ack_cluster_name", "civo_cluster_name"}
	for _, key := range keys {
		if v := extractOutputString(outputs, key); v != "" {
			return v
		}
	}
	// BYO-IaC generic fallback.
	return extractOutputString(outputs, "cluster_name")
}

// ExtractClusterEndpoint reads the K8s cluster endpoint from OpenTofu outputs. Like
// ExtractClusterName it prefers the provider-prefixed keys and falls back to the generic
// `cluster_endpoint` key that a BYO-IaC module emits.
func ExtractClusterEndpoint(outputs map[string]interface{}) string {
	keys := []string{"eks_cluster_endpoint", "gke_cluster_endpoint", "aks_cluster_endpoint", "talos_cluster_endpoint", "ack_cluster_endpoint", "civo_cluster_endpoint"}
	for _, key := range keys {
		if v := extractOutputString(outputs, key); v != "" {
			return v
		}
	}
	// BYO-IaC generic fallback.
	return extractOutputString(outputs, "cluster_endpoint")
}

// secretProvisionedNatively reports whether a project secret should be created in THIS cloud's native
// secret store (AWS Secrets Manager / GCP Secret Manager / Azure Key Vault / Alibaba KMS). Only a
// NATIVE secret ("" or "native") is: a pluggable-provider secret — a SaaS store (Vault / Doppler /
// generic) or a cross-account *-xacct manager — is read from that external store via ESO and must NOT
// get a stray native secret. Mirrors the same native-only skip in buildECRNamesMap.
//
// This gate is per-SECRET, unlike custom_secrets.tf's dominant-level `secrets_provider == "native"`
// ternary. That template gate only closes when the project's DOMINANT provider is non-native; an
// ADDITIVE *-xacct secret leaves `secrets_provider` at "native", so the list passes the template
// gate and — without this filter — provisions an empty secret in the cluster's own account (#1411).
func secretProvisionedNatively(provider string) bool {
	return provider == "" || provider == "native"
}
