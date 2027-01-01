// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/catalog"
	"github.com/alethialabs-io/alethialabs/packages/core/names"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// hetznerProvider provisions a self-managed Talos Linux Kubernetes cluster on
// Hetzner Cloud. Unlike the managed-K8s clouds (EKS/GKE/AKS), the cluster's PKI
// and kubeconfig are produced by the OpenTofu run itself (the siderolabs/talos
// provider), so ConfigureKubeconfig just reads the `kubeconfig` output rather than
// calling a cloud API. The Hetzner API token is read from the HCLOUD_TOKEN env var
// (activated by the runner from the cloud identity), never passed through tfvars/state.
type hetznerProvider struct{}

func (p *hetznerProvider) Name() string { return "hetzner" }

// RequiredCLIs is empty: the talos Terraform provider handles machine-config,
// bootstrap and kubeconfig retrieval in-apply, and the runner writes the emitted
// kubeconfig directly — no talosctl/kubectl are needed to bring the cluster up.
func (p *hetznerProvider) RequiredCLIs() []string { return []string{} }

// hetznerServerArch returns the Talos image architecture for a Hetzner server type:
// CAX* are Ampere ARM (arm64); everything else (CX*, CPX*, CCX*) is x86 (amd64).
func hetznerServerArch(serverType string) string {
	if strings.HasPrefix(strings.ToLower(serverType), "cax") {
		return "arm64"
	}
	return "amd64"
}

// cidrSubnet carves a sub-CIDR out of base, mirroring Terraform's cidrsubnet(): it
// extends base's prefix by newBits and selects the netNum-th block within it (e.g.
// cidrSubnet("10.0.0.0/16", 1, 1) => "10.0.128.0/17"). IPv4 only (the Hetzner template
// is IPv4). Returns "" for an unparseable/oversized input so callers fall back to a
// safe literal default.
func cidrSubnet(base string, newBits, netNum int) string {
	_, ipnet, err := net.ParseCIDR(base)
	if err != nil {
		return ""
	}
	ip := ipnet.IP.To4()
	if ip == nil {
		return ""
	}
	ones, _ := ipnet.Mask.Size()
	newPrefix := ones + newBits
	if newPrefix < 0 || newPrefix > 32 {
		return ""
	}
	shift := uint(32 - newPrefix)
	// netNum must fit within the newly added bits.
	if newBits < 0 || (newBits < 32 && netNum >= (1<<uint(newBits))) || netNum < 0 {
		return ""
	}
	sub := binary.BigEndian.Uint32(ip) | (uint32(netNum) << shift)
	var out [4]byte
	binary.BigEndian.PutUint32(out[:], sub)
	return fmt.Sprintf("%d.%d.%d.%d/%d", out[0], out[1], out[2], out[3], newPrefix)
}

// ValidateConfig refuses a Hetzner project config the Talos template cannot provision: the
// shared node-pool sizing invariants, plus the private-network CIDR floor implied by the /24
// node subnet AND the pod/service split the template carves out of the same network — the
// narrowest network whose service carve still clears the node subnet is a /22.
//
// There is NO disk rule: Talos nodes take the server type's own disk and the template declares
// no disk-size variable at all (asserted, so it can't silently gain one).
//
// The sizing rules are applied here even though Hetzner reads only `worker_count` (from
// desired, else min) and has no min/max variables of its own — so min/max are the one place
// where this gate is marginally stricter than the template, which would ignore them. That is
// intentional: a max below a min is a user error on every cloud, and today Hetzner answers it
// by silently discarding the input.
func (p *hetznerProvider) ValidateConfig(config *types.ProjectConfig) error {
	if config == nil {
		return fmt.Errorf("ProjectConfig is required")
	}
	if err := validateServices(config); err != nil {
		return err
	}
	if err := validateCloudGates(config, "hetzner"); err != nil {
		return err
	}
	if err := validateNodeSizing(config); err != nil {
		return err
	}
	if err := validateInstanceTypes("hetzner", config); err != nil {
		return err
	}
	if err := validateCapacityType(config, hetznerSpotRefusal); err != nil {
		return err
	}
	if err := validateHetznerClusterVersion(config); err != nil {
		return err
	}
	if err := validateHetznerControlPlaneNodes(config); err != nil {
		return err
	}
	return validateNetworkCIDR(config, "network_cidr", hetznerMaxNetworkPrefix)
}

// validateHetznerControlPlaneNodes refuses a control-plane size other than 1 or 3 (#10725) with the
// design contract's sentence, word for word (types.ControlPlaneQuorumReason — the console's
// CONTROL_PLANE_QUORUM_REASON and the template's control_plane_count validation say the same). Unset
// is the environment's default and always valid.
func validateHetznerControlPlaneNodes(config *types.ProjectConfig) error {
	n := config.Cluster.ControlPlaneNodes
	if n == nil || *n == 1 || *n == 3 {
		return nil
	}
	return fmt.Errorf("invalid project configuration: cluster.control_plane_nodes is %d. %s", *n, types.ControlPlaneQuorumReason)
}

// hetznerControlPlaneCount returns the control-plane size the template is asked for, and whether a
// person chose it: the design's control_plane_nodes when set, else the tier default
// (types.DefaultControlPlaneNodes on EnvironmentTier — not EnvironmentStage, which carries the
// environment's name: 3 for production, 1 otherwise). A cluster that already runs keeps
// the size it was built with whatever this says (infra/templates/project/hetzner/api_lb.tf, THE
// EXISTING-CLUSTER RULE): a default is kept quietly, an explicit different size is refused at plan.
func hetznerControlPlaneCount(config *types.ProjectConfig) (count int, explicit bool) {
	if n := config.Cluster.ControlPlaneNodes; n != nil {
		return *n, true
	}
	return types.DefaultControlPlaneNodes(types.CloudProviderHetzner, config.EnvironmentTier), false
}

// HetznerKubernetesVersion is the Kubernetes version a Hetzner cluster installs: Talos v1.13.6's
// coupled patch. It is the default of `kubernetes_version` in
// infra/templates/project/hetzner/variables.tf. That file is the source; this is its Go copy, and
// TestHetznerKubernetesPinMatchesTemplate re-reads the template (plus the cilium.tf render
// fallback and the console's generated template-knobs manifest) on every run, so a change to
// one copy that leaves the others behind fails the build.
const HetznerKubernetesVersion = "1.35.6"

// hetznerKubernetesVersion returns the version tofu receives as `kubernetes_version`: an
// explicit provider_config pin, else HetznerKubernetesVersion. ProviderTfvars and
// validateHetznerClusterVersion both call it, so the version the gate admits and the version
// Talos installs are one value.
func hetznerKubernetesVersion(config *types.ProjectConfig) string {
	return orDefault(providerString(config.Cluster.ProviderConfig, "kubernetes_version"), HetznerKubernetesVersion)
}

// validateHetznerClusterVersion refuses a `cluster_version` that is neither unset nor the minor
// Hetzner installs (#5366). ProviderTfvars never forwards `cluster_version` on Hetzner (Talos
// installs a concrete patch, see hetznerKubernetesVersion), so any other value is a version the
// cluster does not run. The compat gate and the console card would still read it, and would judge
// and show a version that is not installed. Existing rows are not rewritten: a row that holds
// another value gets this error on its next apply, and the error names the fix.
func validateHetznerClusterVersion(config *types.ProjectConfig) error {
	set := strings.TrimSpace(config.Cluster.ClusterVersion)
	if set == "" {
		return nil
	}
	installed := hetznerKubernetesVersion(config)
	if k8sMinor(set) == k8sMinor(installed) {
		return nil
	}
	return configError("cluster.cluster_version", set, fmt.Sprintf(
		"Hetzner installs Kubernetes %s, pinned by its Talos release, and does not read "+
			"cluster_version. Clear cluster_version (or set it to %s)",
		installed, k8sMinor(installed)))
}

// k8sMinor trims a Kubernetes version to "MAJOR.MINOR" ("v1.35.6" -> "1.35"). A value with no
// minor part is returned as written, so it never equals a real minor.
func k8sMinor(v string) string {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	parts := strings.SplitN(v, ".", 3)
	if len(parts) < 2 {
		return v
	}
	return parts[0] + "." + parts[1]
}

// Every key this file assigns to root tfvars. Hetzner has ONE root-level component — the database,
// cache and queue are in-cluster charts, and buckets and registry hosts merge into per-item objects
// — so there is no second component whose knobs could decide these. It still gets a union, and the
// reason is `hcloud_token` and the four `hetzner_s3_*` credentials sitting in this list: relying on
// "it is written unconditionally, so merge-if-absent covers it" makes the guarantee depend on the
// ORDER of two statements, and the day one of those moves inside an `if` the cluster's own
// provider_config can name the cloud credential. Reserving them says so instead of assuming it.
//
// Kept honest by TestUnionCoversEveryKeyTheTypedMappingWrites, which re-reads the assignments below:
// a new `tfvars[...]` fails the suite until it is listed here.
var hetznerRootReserved = []string{
	"buckets", "classification_tags", "cloud_dns_enabled", "control_plane_arch",
	"control_plane_count", "control_plane_count_explicit", "control_plane_server_type", "dns_hosted_zone", "dns_main_domain",
	"environment", "hcloud_token", "hetzner_s3_access_key", "hetzner_s3_endpoint",
	"hetzner_s3_region", "hetzner_s3_secret_key", "incluster_registry_hosts", "kubernetes_version",
	"network_allowed_cidr_blocks", "network_cidr", "network_id", "pod_cidr", "project_name",
	"provision_network", "region", "service_cidr", "talos_version", "worker_arch", "worker_count",
	"worker_server_type",
}

// hetznerDefaultServerType is the server type a hetzner cluster gets when it pins nothing: the
// catalog's default. "cpx22" is only the fallback for a catalog with no hetzner default, which the
// embedded catalog cannot be (TestTemplateNodeDefaultsEqualTheCatalog fails on it first).
func hetznerDefaultServerType() string {
	if cp, ok := catalog.MustLoad().Compute["hetzner"]; ok && cp.DefaultInstance != "" {
		return cp.DefaultInstance
	}
	return "cpx22"
}

func (p *hetznerProvider) ProviderTfvars(config *types.ProjectConfig) map[string]interface{} {
	// Node sizing: prefer an explicit/ resolved instance type, else the CATALOG's default for
	// hetzner (compute.hetzner.default_instance — cpx22, 2 vCPU / 4 GB amd64, at the time of
	// writing). The catalog is the single source of truth for defaults (#5266): this used to be a
	// literal here, a second copy that nothing compared with the catalog or the template's own
	// worker_server_type default. TestTemplateNodeDefaultsEqualTheCatalog pins the template half.
	// cax11 (ARM) is capacity-unreliable and cpx11 is retired, which is why the default is an
	// amd64 shared-vCPU type — catalog/nodefit_test.go holds the default to a shape that fits.
	workerType := hetznerDefaultServerType()
	if inst := resolveNodeTypes("hetzner", config.Cluster.InstanceTypes, config.Cluster.NodeSize); len(inst) > 0 {
		workerType = inst[0]
	}

	// Worker count from the cloud-indifferent node sizing (desired, then min), default 1.
	workerCount := 1
	if config.Cluster.NodeDesiredSize > 0 {
		workerCount = config.Cluster.NodeDesiredSize
	} else if config.Cluster.NodeMinSize > 0 {
		workerCount = config.Cluster.NodeMinSize
	}

	// Control plane: 3 nodes behind an API load balancer for a production environment, 1 for any
	// other, unless the design names control_plane_nodes (hetznerControlPlaneCount, #10725).
	// The CP server type follows the resolved worker type so a single instance_types
	// override moves BOTH pools together — otherwise a pinned amd64 worker still forces
	// an arm64 Talos image build for a hard-coded arm64 CP, making the cluster
	// unprovisionable during a Hetzner ARM (cax) capacity shortage.
	controlPlaneType := workerType
	controlPlaneCount, controlPlaneExplicit := hetznerControlPlaneCount(config)

	// Pod + service CIDRs MUST be non-overlapping SUBNETS of network_cidr: the template
	// runs Cilium in native-routing mode with ipv4NativeRoutingCIDR = network_cidr, and
	// the node's `network_cidr via <gw> dev eth1` route + the private-network firewall
	// only cover pods/services that live inside network_cidr. Disjoint CIDRs (the old
	// hard-coded 10.244.0.0/16 / 10.96.0.0/12) break cross-node pod->apiserver routing —
	// a real hel1 provision came up Ready then failed the datapath gate (a pod could not
	// reach the API ClusterIP cross-node). Derive them from network_cidr with the same
	// split checks.tf documents (pod = upper /17, service = /19), disjoint from the node
	// subnet (first /24) — for every override ValidateConfig admits. NOT for any override:
	// on a /23 the service carve lands at offset 192 and on a /24 both carves land inside
	// the first /24, which is why hetznerMaxNetworkPrefix (validate.go) refuses anything
	// narrower than a /22 up front instead of letting checks_network.tf's disjointness
	// precondition kill the apply.
	networkCIDR := orDefault(config.Network.CIDRBlock, "10.0.0.0/16")

	// Greenfield vs brownfield network, resolved the same way aws (`provision_vpc`) and gcp
	// (`provision_network`) resolve it: a project that never made the choice AND named no existing
	// network still provisions its own, so today's behaviour is the default in both directions.
	// #1816: until now the Hetzner template ALWAYS created `hcloud_network.this` and the canvas's
	// switch reached no tfvar, so "attach the network I already have" silently built a second one.
	provisionNetwork := config.Network.ProvisionNetwork
	if !provisionNetwork && config.Network.NetworkID == "" {
		provisionNetwork = true
	}

	// On the BROWNFIELD path these stay nil, and the template derives them from the range of the
	// network that actually resolved. That is the only correct source there: `network_cidr` is
	// ignored when attaching an existing network, so a CIDR split from it describes a network the
	// cluster is not on — and the canvas hides the CIDR field on that path, so the value would be
	// the 10.0.0.0/16 default for every user regardless of what they attached. The template's
	// fail-closed precondition would then block the apply on a network we chose for them.
	//
	// On the greenfield path we know network_cidr (we emit it), so the split is computed here and
	// the tfvars stay explicit — the same values, from the same rule the template uses.
	var podCIDR, serviceCIDR interface{}
	if provisionNetwork {
		podCIDR = orDefault(cidrSubnet(networkCIDR, 1, 1), "10.0.128.0/17")
		serviceCIDR = orDefault(cidrSubnet(networkCIDR, 3, 3), "10.0.96.0/19")
	}

	tfvars := map[string]interface{}{
		"project_name": names.ProjectResourceName(config.ProjectName, config.ResourceName),
		"environment":  config.EnvironmentStage,
		"region":       orDefault(resolveRegion("hetzner", config.Region), "fsn1"),

		// Talos / Kubernetes versions (pin via provider_config to override).
		// Cloud-parity note (#879 lifts the #775 exclusion): the catalog SSOT default is now 1.35 for
		// Hetzner too, but its k8s version is coupled to the pinned Talos release and — unlike the
		// managed clouds, which accept a bare minor — Talos installs the version VERBATIM as the
		// component image tag (registry.k8s.io/kube-apiserver:v<ver>), which only exists per-patch.
		// So we pin a concrete PATCH in lockstep with talos_version (Talos v1.13.6 → k8s 1.35.6) rather
		// than passing the SSOT minor through; override either via provider_config. config.Cluster.
		// ClusterVersion (a bare minor from the console) is deliberately NOT forwarded here — it would
		// resolve to an unpullable image tag.
		"talos_version":      orDefault(providerString(config.Cluster.ProviderConfig, "talos_version"), "v1.13.6"),
		"kubernetes_version": hetznerKubernetesVersion(config),

		// Control plane: see hetznerControlPlaneCount. An existing cluster keeps its size (api_lb.tf).
		"control_plane_count":          controlPlaneCount,
		"control_plane_count_explicit": controlPlaneExplicit,
		"control_plane_server_type":    controlPlaneType,

		// Workers.
		"worker_count":       workerCount,
		"worker_server_type": workerType,
		"worker_arch":        hetznerServerArch(workerType),
		"control_plane_arch": hetznerServerArch(controlPlaneType),

		// Networking (pod/service are non-overlapping subnets of network_cidr).
		// `network_id` is the hcloud network to ATTACH to when provision_network is false; it is
		// read by `data "hcloud_network" "existing"` and ignored on the greenfield path.
		"provision_network": provisionNetwork,
		"network_id":        config.Network.NetworkID,
		"network_cidr":      networkCIDR,
		"pod_cidr":          podCIDR,
		"service_cidr":      serviceCIDR,
		// Extra source ranges permitted inbound, added to hcloud_firewall.this as their own rules
		// (#1987). Empty is the default and adds nothing.
		"network_allowed_cidr_blocks": ensureStringSlice(config.Network.AllowedCidrBlocks),

		// DNS. Hetzner's Cloud API grew Zones in 2025 (GA in the hcloud provider at 1.56), so DNS
		// on Hetzner is a first-class tofu resource like Route 53 / Cloud DNS / Azure DNS — not the
		// in-cluster story its TLS and WAF exclusions describe. Same shape as aws (#1816): create
		// the zone in-template when the user wants Alethia to own it AND named no existing zone;
		// otherwise `dns_hosted_zone` carries the one they already have.
		"cloud_dns_enabled": config.DNS.Enabled && config.DNS.ZoneID == "",
		"dns_main_domain":   config.DNS.DomainName,
		"dns_hosted_zone":   config.DNS.ZoneID,
	}

	// The hcloud provider authenticates from HCLOUD_TOKEN in the runner env (activated
	// from the cloud identity), but the in-cluster hcloud-CCM + CSI driver need the token
	// as a Kubernetes Secret, which the template materializes from this tfvar. State lives
	// in the encrypted S3 backend (same as RDS passwords / custom secrets on the big clouds).
	if tok := os.Getenv("HCLOUD_TOKEN"); tok != "" {
		tfvars["hcloud_token"] = tok
	}

	// Object Storage (S3-compatible) buckets via the aminueza/minio provider against Hetzner's
	// S3 endpoint. Buckets are periphery: always emit the list (empty => the minio provider is
	// declared but never exercised, so a bucket-free cluster still plans clean with empty S3
	// creds). The S3 endpoint host derives from the region; Object Storage lives only in
	// fsn1/nbg1/hel1, so compute-only regions fall back to fsn1. The S3 keys are DISTINCT from
	// the Cloud API token (Hetzner has no API to mint them — the customer generates them by
	// hand); the runner exports them as HETZNER_S3_ACCESS_KEY / HETZNER_S3_SECRET_KEY at claim.
	// In-cluster registry hosts the kubelet must be told to trust (#2431).
	//
	// A Hetzner `registry` node becomes a Harbor release exposed as a plain-HTTP ClusterIP. containerd
	// tries HTTPS for any non-localhost host, so WITHOUT a mirror entry the kubelet cannot pull from
	// it at all — no credential fixes that, and the failure looks like an auth error. Emitting the
	// hosts lets talos.tf render `machine.registries.mirrors`.
	//
	// Safe to change on a live cluster: `hcloud_server` carries
	// `lifecycle { ignore_changes = [user_data, image] }`, and the config is pushed over the Talos
	// API by `talos_machine_configuration_apply` — so this does NOT replace nodes, which is the
	// obvious fear and is wrong.
	tfvars["incluster_registry_hosts"] = buildHetznerRegistryHosts(config.ContainerRegistries)

	tfvars["buckets"] = buildHetznerBuckets(config.StorageBuckets)
	s3Region := hetznerS3Region(orDefault(resolveRegion("hetzner", config.Region), "fsn1"))
	tfvars["hetzner_s3_region"] = s3Region
	tfvars["hetzner_s3_endpoint"] = s3Region + ".your-objectstorage.com"
	if ak := os.Getenv("HETZNER_S3_ACCESS_KEY"); ak != "" {
		tfvars["hetzner_s3_access_key"] = ak
	}
	if sk := os.Getenv("HETZNER_S3_SECRET_KEY"); sk != "" {
		tfvars["hetzner_s3_secret_key"] = sk
	}

	// Generic passthrough: any provider_config key that names a template variable
	// flows through verbatim (talos_version consumed above under the same name is
	// merge-if-absent, so it isn't duplicated).
	// B1.2: classification → node labels (+ the always-on project-id/environment-id sweep
	// handles), Hetzner/K8s-styled (`alethia_...`, ≤63, alnum boundaries). Set before
	// mergeProviderConfig so a user's provider_config can't shadow it. Consumed by the
	// classification_tags var (B1.3).
	tfvars["classification_tags"] = classificationTags(config, hetznerTagStyle)

	mergeProviderConfig(tfvars, config.Cluster.ProviderConfig, hetznerRootReserved...)
	// DNS was the other half of #4319: hetzner grew a real `hcloud_zone` resource and, unlike the
	// four managed clouds, never got the merge call to reach it.
	mergeProviderConfig(tfvars, config.DNS.ProviderConfig, hetznerRootReserved...)
	mergeProviderConfig(tfvars, config.Network.ProviderConfig, hetznerRootReserved...)

	return tfvars
}

// ConfigureKubeconfig writes outputs["kubeconfig"] to a per-worker HOME path and points KUBECONFIG
// at it. There is no cloud API call.
//
// The managed hetzner template stores NO kubeconfig in state (infra/templates/project/hetzner/talos.tf,
// the `removed` block): a stored one was a standing system:masters credential and a pending change on
// every plan. Callers put a kubeconfig MINTED from the state's `talosconfig` output into the map first
// (provisioner.talosAdminOutputs / configureFreshKubeconfig, the placement mint), so the key here is
// that fresh credential. Only a module that is not the managed template — the e2e harness's kind
// module, a BYO module — still supplies its own `kubeconfig` output.
func (p *hetznerProvider) ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error {
	kubeconfig := outputString(outputs, "kubeconfig")
	if kubeconfig == "" {
		// The wording keeps "no kubeconfig in Talos outputs" (callers and tests match on it) and says
		// what the caller should have done.
		return fmt.Errorf("no kubeconfig in Talos outputs: mint one from the state's talosconfig before configuring (the managed template stores none)")
	}
	fmt.Fprintf(stdout, "Writing Talos kubeconfig for cluster %s...\n", ExtractClusterName(outputs))

	// Absolute, HOME-based path (not cwd-relative) so concurrent worker subprocesses —
	// which share a cwd but each have a private HOME — never read each other's kubeconfig.
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = os.TempDir()
	}
	kubeDir := filepath.Join(home, ".alethia")
	kubeconfigPath := filepath.Join(kubeDir, "kubeconfig")
	if err := os.MkdirAll(kubeDir, 0700); err != nil {
		return err
	}
	if err := os.WriteFile(kubeconfigPath, []byte(kubeconfig), 0600); err != nil {
		return err
	}
	os.Setenv("KUBECONFIG", kubeconfigPath)
	fmt.Fprintf(stdout, "Kubeconfig written to %s\n", kubeconfigPath)
	return nil
}

// providerString reads a string from a provider_config JSONB map. Returns "" when
// absent or non-string.
func providerString(cfg map[string]any, key string) string {
	if cfg == nil {
		return ""
	}
	if v, ok := cfg[key].(string); ok {
		return v
	}
	return ""
}

// outputString reads a string OpenTofu output value, tolerating both the raw
// `{"value": ...}` wrapper (from `tofu output -json`) and a bare string.
func outputString(outputs map[string]interface{}, key string) string {
	val, ok := outputs[key]
	if !ok {
		return ""
	}
	if m, ok := val.(map[string]interface{}); ok {
		if s, ok := m["value"].(string); ok {
			return s
		}
		return ""
	}
	if s, ok := val.(string); ok {
		return s
	}
	return ""
}

// hetznerS3Locations are the Hetzner Object Storage locations (a strict subset of the
// hcloud compute regions — Object Storage is not offered in ash/hil/sin).
var hetznerS3Locations = map[string]bool{"fsn1": true, "nbg1": true, "hel1": true}

// hetznerS3Region maps a cluster region to a valid Object Storage location. Compute-only
// regions (ash/hil/sin) have no Object Storage, so they fall back to fsn1.
func hetznerS3Region(region string) string {
	if hetznerS3Locations[region] {
		return region
	}
	return "fsn1"
}

// buildHetznerBuckets maps the cloud-indifferent bucket configs to the shape the hetzner
// template's `buckets` tfvar (and the minio provider) consumes.
//
// CORS now BUILDS something (#4320): the template creates a minio_s3_bucket_cors rule for
// any bucket that names an origin. The provider runs in s3_compat_mode, which names CORS
// among the features it SKIPS rather than fails when a backend does not implement them, so
// the request is honoured where Hetzner supports it and is a no-op where it is not — never
// an apply failure. This comment used to say CORS was ignored outright, which was true of
// the template as written and is no longer.
//
// `encryption_enabled` is NOT emitted, and the template no longer declares it (#4320, maintainer
// ruling 2026-09-23). It was informational and reached no resource, for a reason no wiring could fix:
// Hetzner Object Storage supports exactly one encryption type, SSE-C (per-request customer-supplied
// keys), and has no bucket-level default-encryption configuration for a resource to write. Objects are
// encrypted at rest either way. The cross-cloud `EncryptionEnabled` field stays — AWS/GCP/Azure/
// Alibaba read it — and the key stays RESERVED below as withdrawn, so a stored provider_config
// cannot put it back.
func buildHetznerBuckets(buckets []types.ProjectStorageBucketConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(buckets))
	for _, b := range buckets {
		entry := map[string]interface{}{
			"name":          b.Name,
			"versioning":    b.Versioning,
			"public_access": b.PublicAccess,
			"cors_origins":  ensureStringSlice(b.CorsOrigins),
		}
		// The bucket is the ONE leaf component Hetzner provisions through OpenTofu. The database,
		// cache, queue, topic, nosql table and secret are in-cluster charts (CloudNativePG, Valkey,
		// RabbitMQ, ScyllaDB, Vault) driven by Helm values, and the registry is a Harbor release
		// whose only tofu surface is `incluster_registry_hosts` — a list(string) of mirror hosts with
		// no per-registry object to merge into. None of those gets a passthrough invented for it
		// here; each is a named exclusion in TestProviderTfvars_LeafPassthrough.
		mergeItemProviderConfig(entry, b.ProviderConfig,
			"name", "versioning", "encryption_enabled", "public_access", "cors_origins")
		result = append(result, entry)
	}
	return result
}

// ensureStringSlice returns a non-nil slice so the emitted tfvar is a JSON [] rather than
// null (the minio template's optional(list(string), []) default only kicks in when the
// key is absent, not when it is JSON null).
func ensureStringSlice(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

var _ CloudProvider = (*hetznerProvider)(nil)

// buildHetznerRegistryHosts lists the in-cluster registry hosts containerd must reach over plain
// HTTP. The host string MUST match the one the console put in the chart's externalURL and the one
// the runner keys the dockerconfigjson on (argocd.HetznerRegistries) — a mirror for a host nobody
// pulls from is inert, and a pull host with no mirror cannot be reached at all. Always emitted, even
// empty, so a registry-free cluster still plans clean.
func buildHetznerRegistryHosts(registries []types.ProjectContainerRegistryConfig) []string {
	out := make([]string, 0, len(registries))
	for _, r := range registries {
		if r.Name == "" {
			continue
		}
		out = append(out, "registry-"+r.Name+".registries.svc.cluster.local")
	}
	return out
}
