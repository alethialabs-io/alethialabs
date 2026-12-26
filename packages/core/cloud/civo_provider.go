// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// civoProvider provisions a managed Civo Kubernetes (k3s) cluster from
// infra/templates/project/civo. The Civo API key is read from CIVO_TOKEN, which the runner exports
// from the connected cloud account for the job; it is never passed through tfvars or written to
// state. The catalog keeps civo hidden until a floor proof passes, so no picker offers this path yet.
type civoProvider struct{}

// Name returns the cloud slug.
func (p *civoProvider) Name() string { return "civo" }

// RequiredCLIs is empty: the civo OpenTofu provider builds the cluster and ConfigureKubeconfig reads
// the kubeconfig from the Civo API over HTTPS, so no civo CLI is needed.
func (p *civoProvider) RequiredCLIs() []string { return []string{} }

// CivoDefaultRegion is the region a civo project gets when its region does not resolve to a Civo
// code. FRA1 keeps a default project in the EU.
const CivoDefaultRegion = "FRA1"

// civoRegions are the Civo region codes (https://www.civo.com/docs/overview/regions). The catalog
// carries no civo region mapping yet, so a canonical region id that is not one of these falls back
// to CivoDefaultRegion rather than reaching the API as an unknown code.
var civoRegions = map[string]bool{"LON1": true, "FRA1": true, "NYC1": true, "MUM1": true, "JKT1": true}

// civoRegion maps a project region to a Civo region code: a Civo code in any case passes through
// upper-cased, anything else is the default.
func civoRegion(region string) string {
	r := strings.ToUpper(strings.TrimSpace(resolveRegion("civo", region)))
	if civoRegions[r] {
		return r
	}
	return CivoDefaultRegion
}

// civoDefaultNodeSize is the node size a civo cluster gets when it pins none: 2 vCPU / 4 GB, the
// provider's own default size.
const civoDefaultNodeSize = "g4s.kube.medium"

// civoSpotRefusal is why civo refuses `capacity_type = spot`.
const civoSpotRefusal = "Civo sells no spot or interruptible nodes, so every node is on-demand; use on_demand or leave it unset"

// civoTagStyle renders classification labels as Kubernetes node labels: [A-Za-z0-9_.-], ≤63.
var civoTagStyle = hetznerTagStyle

// civoRootReserved is every key ProviderTfvars assigns to root tfvars, so no component's
// provider_config can decide one of them. Kept honest by TestCivoUnionCoversEveryKeyItWrites.
var civoRootReserved = []string{
	"buckets", "civo_node_size", "classification_tags", "cloud_dns_enabled", "dns_hosted_zone", "dns_main_domain",
	"environment", "kubernetes_version", "network_allowed_cidr_blocks", "network_cidr",
	"network_id", "project_name", "provision_network", "region", "worker_count",
}

// ValidateConfig refuses a civo project config the template cannot provision: the shared node
// sizing rules, another cloud's machine type, spot capacity, and a cluster_version (Civo versions
// are labels like 1.30.5-k3s1, set through provider_config.kubernetes_version).
func (p *civoProvider) ValidateConfig(config *types.ProjectConfig) error {
	if config == nil {
		return fmt.Errorf("ProjectConfig is required")
	}
	if err := validateServiceNames(config); err != nil {
		return err
	}
	if err := validateNodeSizing(config); err != nil {
		return err
	}
	if err := validateInstanceTypes("civo", config); err != nil {
		return err
	}
	if err := validateCapacityType(config, civoSpotRefusal); err != nil {
		return err
	}
	if v := strings.TrimSpace(config.Cluster.ClusterVersion); v != "" {
		return configError("cluster.cluster_version", v,
			"Civo names its Kubernetes releases with its own labels (for example 1.30.5-k3s1), so a "+
				"bare version is not installable. Clear cluster_version, and set "+
				"provider_config.kubernetes_version to a label `civo kubernetes versions` lists")
	}
	return nil
}

// ProviderTfvars maps a project config to the civo template's variables.
func (p *civoProvider) ProviderTfvars(config *types.ProjectConfig) map[string]interface{} {
	nodeSize := civoDefaultNodeSize
	if inst := resolveNodeTypes("civo", config.Cluster.InstanceTypes, config.Cluster.NodeSize); len(inst) > 0 {
		nodeSize = inst[0]
	}

	// Civo runs the control plane, so every node is a worker. Two by default: the platform's own
	// workloads (ArgoCD, ingress, cert-manager) need more than one 2 vCPU node.
	workerCount := 2
	if config.Cluster.NodeDesiredSize > 0 {
		workerCount = config.Cluster.NodeDesiredSize
	} else if config.Cluster.NodeMinSize > 0 {
		workerCount = config.Cluster.NodeMinSize
	}

	// Greenfield unless the project chose to attach an existing network AND named it.
	provisionNetwork := config.Network.ProvisionNetwork
	if !provisionNetwork && config.Network.NetworkID == "" {
		provisionNetwork = true
	}

	tfvars := map[string]interface{}{
		"project_name":                config.ProjectName,
		"environment":                 config.EnvironmentStage,
		"region":                      civoRegion(config.Region),
		"kubernetes_version":          providerString(config.Cluster.ProviderConfig, "kubernetes_version"),
		"worker_count":                workerCount,
		"civo_node_size":              nodeSize,
		"provision_network":           provisionNetwork,
		"network_id":                  config.Network.NetworkID,
		"network_cidr":                orDefault(config.Network.CIDRBlock, "10.0.0.0/16"),
		"network_allowed_cidr_blocks": ensureStringSlice(config.Network.AllowedCidrBlocks),
		"cloud_dns_enabled":           config.DNS.Enabled && config.DNS.ZoneID == "",
		"dns_main_domain":             config.DNS.DomainName,
		"dns_hosted_zone":             config.DNS.ZoneID,
	}

	tfvars["buckets"] = buildCivoBuckets(config.StorageBuckets)
	tfvars["classification_tags"] = classificationTags(config, civoTagStyle)

	mergeProviderConfig(tfvars, config.Cluster.ProviderConfig, civoRootReserved...)
	mergeProviderConfig(tfvars, config.DNS.ProviderConfig, civoRootReserved...)
	mergeProviderConfig(tfvars, config.Network.ProviderConfig, civoRootReserved...)
	return tfvars
}

// buildCivoBuckets maps the cloud-indifferent buckets to the template's `buckets` shape. Versioning,
// public access, CORS and encryption are not attributes of civo_object_store, so they are not
// carried; `max_size_gb` may be set per bucket through its provider_config.
func buildCivoBuckets(buckets []types.ProjectStorageBucketConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(buckets))
	for _, b := range buckets {
		entry := map[string]interface{}{"name": b.Name}
		mergeItemProviderConfig(entry, b.ProviderConfig, "name")
		result = append(result, entry)
	}
	return result
}

// civoAPIBase is the Civo API root. A variable so tests can point it at a local server.
var civoAPIBase = "https://api.civo.com/v2"

// civoHTTPClient is the client ConfigureKubeconfig reads with.
var civoHTTPClient = &http.Client{Timeout: 30 * time.Second}

// ConfigureKubeconfig reads a fresh admin kubeconfig for the cluster from the Civo API
// (GET /v2/kubernetes/clusters/{id}?region=<region>) with CIVO_TOKEN, writes it to the per-worker
// HOME path and points KUBECONFIG at it. The template never writes a kubeconfig into state.
func (p *civoProvider) ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error {
	// A module that emits its own kubeconfig (a BYO module, the e2e kind module) is used as is.
	if kc := outputString(outputs, "kubeconfig"); kc != "" {
		return writeRawKubeconfig(kc, stdout)
	}
	id := outputString(outputs, "civo_cluster_id")
	if id == "" {
		return fmt.Errorf("no civo_cluster_id in outputs: cannot read the cluster's kubeconfig")
	}
	region := outputString(outputs, "civo_region")
	if region == "" && config != nil {
		region = civoRegion(config.Region)
	}
	token := os.Getenv("CIVO_TOKEN")
	if token == "" {
		return fmt.Errorf("CIVO_TOKEN is not set: the runner exports it from the connected Civo account")
	}
	kc, err := fetchCivoKubeconfig(ctx, id, region, token)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "Writing Civo kubeconfig for cluster %s...\n", ExtractClusterName(outputs))
	return writeRawKubeconfig(kc, stdout)
}

// fetchCivoKubeconfig GETs one cluster from the Civo API and returns its `kubeconfig` field. The
// token is sent only in the Authorization header and never appears in an error.
func fetchCivoKubeconfig(ctx context.Context, clusterID, region, token string) (string, error) {
	u := fmt.Sprintf("%s/kubernetes/clusters/%s?region=%s", civoAPIBase, url.PathEscape(clusterID), url.QueryEscape(region))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	res, err := civoHTTPClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("read civo cluster %s: %w", clusterID, err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("read civo cluster %s: Civo API answered HTTP %d", clusterID, res.StatusCode)
	}
	var body struct {
		KubeConfig string `json:"kubeconfig"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&body); err != nil {
		return "", fmt.Errorf("read civo cluster %s: %w", clusterID, err)
	}
	if strings.TrimSpace(body.KubeConfig) == "" {
		return "", fmt.Errorf("civo cluster %s has no kubeconfig yet (is it still building?)", clusterID)
	}
	return body.KubeConfig, nil
}

var _ CloudProvider = (*civoProvider)(nil)
