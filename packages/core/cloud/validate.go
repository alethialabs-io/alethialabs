// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"net"
	"slices"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/catalog"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The validation seam ProviderTfvars never had.
//
// ProviderTfvars returns map[string]interface{} and NO error, so no provider can refuse a
// value: `orDefault` only substitutes on an empty string, it never parses. Every out-of-range
// number the canvas or the CLI can express therefore rides straight into a tfvar, and the user
// discovers the problem either at plan (a template `validation` block) or — worse — mid-apply,
// from the cluster API, with half a stack standing.
//
// CloudProvider.ValidateConfig is that seam. It is deliberately a SIBLING of ProviderTfvars
// rather than a new return value on it: ProviderTfvars is called from destroy, drift and state
// import too, and those paths must keep working on a stack that was applied with a bad value
// (see the call-site comment in provisioner/deploy.go).
//
// Two hard rules govern everything in this file:
//
//  1. Every rule must be STRICTLY NARROWER than what the templates already accept. This gate is
//     fail-closed on the live provisioning path, so a rule that is even slightly wider than the
//     template starts refusing projects that deploy fine today.
//  2. No template literal is hand-copied. Each constant below is re-scraped out of the .tf it
//     came from by validate_drift_test.go on every run, the way packages/core/compat binds the
//     tofu version — a template bump that leaves the Go copy behind reds the build.

// configError describes why a project config can't be provisioned. It mirrors the shape of
// gateError (packages/core/provisioner/placement.go): one message form for every refusal,
// naming the field, the value it holds, the constraint it broke and the way out — because this
// error is what the user gets INSTEAD of a plan, and it is the whole explanation.
func configError(field string, got any, constraint string) error {
	return fmt.Errorf(
		"invalid project configuration: %s is %v, but %s — fix it on the canvas (or with "+
			"`alethia project component set`) and deploy again",
		field, got, constraint)
}

// validateNodeSizing enforces the node-pool sizing invariants that hold on every cloud.
//
// A zero is UNSET, not "zero nodes". Every ProviderTfvars guards its emission on `> 0`
// (aws_provider.go:282-290 and the four siblings), so a field left at 0 reaches no tfvar at all
// and the template's own default applies. Treating 0 as a real value here would refuse every
// project that simply omits the field — which is most of them.
//
// `node_desired_size` is the field this exists for: it is validated by NOTHING at any layer
// today. No cloud's HCL checks min <= desired <= max (all five only check max >= min), the
// column has no check constraint, and the canvas has no refinement. A desired outside the range
// plans clean and is rejected by the cluster API mid-apply.
func validateNodeSizing(config *types.ProjectConfig) error {
	minSize := config.Cluster.NodeMinSize
	maxSize := config.Cluster.NodeMaxSize
	desired := config.Cluster.NodeDesiredSize

	// A negative count is silently DROPPED by the emitters (the `> 0` guard), so today it
	// deploys the template default and the user never learns their input was discarded.
	for _, f := range []struct {
		name  string
		value int
	}{
		{"cluster.node_min_size", minSize},
		{"cluster.node_max_size", maxSize},
		{"cluster.node_desired_size", desired},
	} {
		if f.value < 0 {
			return configError(f.name, f.value, "a node count cannot be negative")
		}
	}

	if minSize > 0 && maxSize > 0 && maxSize < minSize {
		return configError("cluster.node_max_size", maxSize,
			fmt.Sprintf("it must be at least cluster.node_min_size (%d)", minSize))
	}

	// Only a SET desired is range-checked; 0 means "let the template default apply", and the
	// template's default is always inside its own default min/max.
	if desired > 0 {
		if minSize > 0 && desired < minSize {
			return configError("cluster.node_desired_size", desired,
				fmt.Sprintf("it must be at least cluster.node_min_size (%d)", minSize))
		}
		if maxSize > 0 && desired > maxSize {
			return configError("cluster.node_desired_size", desired,
				fmt.Sprintf("it must be at most cluster.node_max_size (%d)", maxSize))
		}
	}
	return nil
}

// validateCapacityType refuses a node capacity type the cloud cannot honour (#5266, #5315).
//
// "" (unset) and "on_demand" are valid everywhere: every cloud's node pool is on-demand unless asked
// otherwise. "spot" is valid on every cloud whose provider maps it onto the template's own
// interruptible-capacity knob — aws `eks_ng_capacity_type`, gcp `gke_spot`, azure `aks_spot_enabled`
// (a separate Spot WORKER pool; AKS keeps its system pool on-demand), alibaba
// `ack_node_capacity_type`. `spotRefusal` is "" on those clouds and, on a cloud with nothing to map
// onto, the reason a user reads — accepting "spot" there would store a choice the deploy silently
// ignores.
func validateCapacityType(config *types.ProjectConfig, spotRefusal string) error {
	switch config.Cluster.CapacityType {
	case "", types.NodeCapacityTypeOnDemand:
		return nil
	case types.NodeCapacityTypeSpot:
		if spotRefusal == "" {
			return nil
		}
		return configError("cluster.capacity_type", config.Cluster.CapacityType, spotRefusal)
	default:
		return configError("cluster.capacity_type", config.Cluster.CapacityType,
			"it must be on_demand or spot")
	}
}

// hetznerSpotRefusal is why hetzner refuses `capacity_type = spot`: the cloud has no interruptible
// tier at all, so there is no knob to map it onto.
const hetznerSpotRefusal = "Hetzner Cloud sells no spot or interruptible servers, so every node is on-demand; use on_demand or leave it unset"

// The legacy capacity passthrough (#5315) — written down once here, applied at each provider.
//
// gcp `gke_spot`/`gke_preemptible`, azure `aks_spot_enabled` and alibaba `ack_node_capacity_type`
// are reserved: `capacity_type` owns them, so the generic merge never writes them. But before #5315
// they were ordinary passthrough knobs the inspector offered, and a cluster may run on Spot because
// one was set by hand. Rows are never rewritten to move that value onto the column, so dropping it
// would turn the next apply into a node-pool replacement onto on-demand capacity. Each provider
// therefore copies its own keys from the cluster's provider_config, verbatim, ONLY while
// `capacity_type` is unset; once it is set, the typed mapping writes the keys and the passthrough is
// ignored. The copy is inlined at each site because TestUnionCoversEveryKeyTheTypedMappingWrites
// refuses a root-map write it cannot enumerate.

// Worker-node root-disk floors. Each is the `>= N` in that cloud's own disk-size variable
// validation block — the value the template would reject at plan time — so the rule can only
// ever refuse a config the template was going to refuse anyway.
//
// TestNodeDiskFloorsMatchTemplates re-derives all four from the .tf on every run.
const (
	// infra/templates/project/aws/variables.tf — `var.eks_disk_size >= 20`.
	awsNodeDiskFloorGB = 20
	// infra/templates/project/gcp/variables.tf — `var.gke_disk_size_gb >= 20`.
	gcpNodeDiskFloorGB = 20
	// infra/templates/project/azure/variables.tf — `var.aks_disk_size_gb >= 30`
	// (the Azure OS-disk minimum; the canvas's single cross-cloud `min: 20` undershoots it).
	azureNodeDiskFloorGB = 30
	// infra/templates/project/alibaba/variables.tf — `var.ack_disk_size_gb >= 20`.
	alibabaNodeDiskFloorGB = 20
)

// validateNodeDiskSize refuses a worker root-disk size below the floor the cloud's own template
// enforces. NodeDiskSizeGB is a POINTER and nil means unset — the per-cloud template default
// applies (EKS 50 / GKE 50 / AKS 100 / ACK 40) — so nil is never checked.
//
// Hetzner has no equivalent: its Talos nodes take the server type's own disk, and the template
// declares no disk-size variable at all. TestNodeDiskFloorsMatchTemplates asserts that absence,
// so the day Hetzner grows one, this list stops being silently incomplete.
func validateNodeDiskSize(config *types.ProjectConfig, tfvar string, floorGB int) error {
	if config.Cluster.NodeDiskSizeGB == nil {
		return nil
	}
	if got := *config.Cluster.NodeDiskSizeGB; got < floorGB {
		return configError("cluster.node_disk_size_gb", got,
			fmt.Sprintf("this cloud provisions it as %s, which must be at least %d GB", tfvar, floorGB))
	}
	return nil
}

// validateInstanceTypes refuses a pinned machine type that the catalog lists for a DIFFERENT
// cloud and not for this one — an AWS cluster moved onto a GCP identity that still says
// `t3.large` (#5269). Without it the SKU rides into `gke_instance_types` and the failure arrives
// at plan or apply, from the cloud's API, after the deploy was queued.
//
// It is deliberately NOT "every entry must be in this cloud's catalog". The catalog's compute
// inventory is a short curated list, and real projects pin types outside it on purpose: the
// nightly e2e pins `Standard_D2s_v3` on Azure, the seed data pins `m6i.large` and `cpx31`, and
// the canvas offers whatever the live capability sync says the account can launch. A strict
// membership rule would refuse all of those, which breaks rule 1 at the top of this file. So
// the rule fires only on POSITIVE evidence that the SKU is another cloud's: the catalog names
// an owner, and the owner is not `provider`. An SKU the catalog has never heard of passes,
// exactly as before, and the cloud's API stays the authority on it.
//
// The resolved `node_size` path needs no check — it is resolved against `provider`'s own
// inventory, so it cannot produce another cloud's SKU.
func validateInstanceTypes(provider string, config *types.ProjectConfig) error {
	cat := catalog.MustLoad()
	for _, sku := range config.Cluster.InstanceTypes {
		owners := cat.InstanceOwners(sku)
		if len(owners) == 0 || slices.Contains(owners, provider) {
			continue
		}
		hint := "a machine type of this cloud"
		if d := cat.Compute[provider].DefaultInstance; d != "" {
			hint = fmt.Sprintf("a %s machine type (the default is %s)", provider, d)
		}
		return configError("cluster.instance_types", fmt.Sprintf("%q", sku),
			fmt.Sprintf("that is a %s machine type and this cluster deploys to %s — pick %s, "+
				"or clear instance_types and set node_size so it resolves on any cloud",
				strings.Join(owners, "/"), provider, hint))
	}
	return nil
}

// Network-CIDR floors: the LARGEST prefix length (the narrowest network) each template can
// still carve its subnets out of. Every one is derived from a `cidrsubnet()` newbits
// expression, because a cidrsubnet() whose newbits go negative — or whose result would run past
// /32 — is a hard tofu error, not a warning.
//
// TestNetworkCIDRFloorsMatchTemplates re-derives all three from the .tf on every run, and also
// pins the two clouds that deliberately have NO rule.
const (
	// infra/templates/project/azure/modules/vnet/main.tf:13-18 — four subnets at
	// `cidrsubnet(var.vnet_cidr, 20 - local.vnet_prefix_length, 0..3)`. cidrsubnet() also
	// requires netnum < 2^newbits, so carving netnum 3 needs newbits >= 2, i.e. prefix <= 18.
	// newbits >= 0 alone (prefix <= 20) admits /19 and /20, which die inside tofu with an
	// opaque "does not accommodate a subnet numbered N" error.
	azureMaxNetworkPrefix = 18
	// infra/templates/project/hetzner/network.tf — THREE carves share the network, and the
	// floor is the narrowest prefix that keeps all of them well-formed AND mutually disjoint
	// (checks_network.tf's `cidrs_distinct` precondition blocks the apply fail-closed
	// otherwise):
	//
	//   - node subnet (line 11): `cidrsubnet(local.network_ip_range, 24 - tonumber(…), 0)` —
	//     always the FIRST /24, and newbits >= 0 requires prefix <= 24;
	//   - pod_cidr (line 77): `cidrsubnet(local.network_ip_range, 1, 1)` — starts halfway in,
	//     at offset 2^(31-prefix), which stays clear of the node /24 (256 addresses) only
	//     while prefix <= 23;
	//   - service_cidr (line 78): `cidrsubnet(local.network_ip_range, 3, 3)` — starts at
	//     offset 3*2^(29-prefix): 96 for a /24 and 192 for a /23, both inside the node /24;
	//     384 for a /22, the first prefix that clears it.
	//
	// So the floor is the service carve's /22, not the node carve's /24 — a /23 or /24 parses,
	// carves, and then dies at plan on the disjointness precondition.
	// TestNetworkCIDRFloorsMatchTemplates re-derives this minimum from all three template
	// expressions on every run.
	hetznerMaxNetworkPrefix = 22
	// infra/templates/project/alibaba/modules/network/main.tf:35 — vswitches are
	// `cidrsubnet(var.network_cidr, 4, count.index)`, so prefix + 4 <= 32 requires prefix <= 28.
	//
	// Alibaba's own vSwitch minimum mask puts the FUNCTIONAL floor above this (a /28 VPC yields
	// /32 vswitches, which the API refuses long before /28). Only the structurally-certain
	// bound is encoded: rule 1 at the top of this file says a rule may never be wider than the
	// template, and the API's exact minimum is not derivable from the tree.
	alibabaMaxNetworkPrefix = 32 - 4
	// infra/templates/project/aws/networking.tf, `local.vpc_cidr_is_carvable` — it is
	// `prefix >= 8 && prefix <= 18`, and 18 is the number this mirrors.
	//
	// NOT re-derived here, deliberately. The template owns it (#1936 computed it from the subnet
	// plan: public subnets are 1/1024 of the VPC and AWS's minimum subnet is /28, which binds the
	// constraint at 18), and TestNetworkCIDRFloorsMatchTemplates scrapes that bound out of the .tf
	// on every run. #1942 warned explicitly against hand-mirroring the number, so the value is
	// stated once and the drift test is what keeps the two honest — the same treatment the other
	// three carved clouds get.
	awsMaxNetworkPrefix = 18
)

// provisionsOwnNetwork mirrors — exactly — the greenfield/brownfield resolution every
// ProviderTfvars makes (aws_provider.go:83-86 and the four siblings): the user's switch, plus
// the "made no choice AND named no network" fallback that still provisions.
//
// It has to mirror every condition, not just the switch. A CIDR floor may only apply when the
// template actually CARVES that CIDR; on the brownfield path the CIDR is ignored (the attached
// network's own range is the supernet) and refusing there would block a deploy over a field the
// apply never reads. But the fallback runs the other way too — `provision_network = false` with
// no network id still provisions from the CIDR — so keying off the bare bool would leave a real
// failure unguarded.
func provisionsOwnNetwork(network types.ProjectNetworkConfig) bool {
	if network.ProvisionNetwork {
		return true
	}
	return network.NetworkID == ""
}

// validateNetworkCIDR refuses a network CIDR too narrow for the cloud's template to carve its
// subnets out of. It is skipped entirely when the CIDR is unset (the provider substitutes
// 10.0.0.0/16) or when the project attaches an existing network.
func validateNetworkCIDR(config *types.ProjectConfig, tfvar string, maxPrefix int) error {
	cidr := config.Network.CIDRBlock
	if cidr == "" || !provisionsOwnNetwork(config.Network) {
		return nil
	}

	_, ipnet, err := net.ParseCIDR(cidr)
	if err != nil || ipnet.IP.To4() == nil {
		return configError("network.cidr_block", cidr,
			fmt.Sprintf("%s must be a valid IPv4 CIDR, e.g. 10.0.0.0/16", tfvar))
	}

	ones, _ := ipnet.Mask.Size()
	if ones > maxPrefix {
		return configError("network.cidr_block", cidr,
			fmt.Sprintf("this cloud carves its subnets out of %s with cidrsubnet(), which needs "+
				"a /%d or wider network", tfvar, maxPrefix))
	}
	return nil
}

// validateServiceNames refuses a project whose services would render the same Kubernetes object
// (#2234).
//
// Every service name goes through dns1123 before it becomes a Deployment and a Service name, and
// that function is lossy three ways: case ("api"/"API"), separator folding ("a.b"/"a-b"/"a_b"),
// and truncation at 63 characters. Two names that differ only in one of those ways collapse onto
// one label, and ArgoCD then applies both manifests to one object last-write-wins — so a workload
// is silently absent while the deploy reports SUCCESS. #2054 made both files get written, which
// moved the harm into the GitOps repo where it is at least visible, but did not remove it.
//
// This is the cloud-agnostic half of the rule and runs on every provider: the collapse happens in
// manifest rendering, which no cloud varies.
//
// The collision test itself is manifests.NameCollisions rather than a second copy of dns1123 here
// — rule 2 of this file. A hand-rolled "are these the same?" would have to re-derive all three
// kinds of lossiness, and would drift the first time one of them changed.
func validateServiceNames(config *types.ProjectConfig) error {
	collisions := manifests.NameCollisions(serviceNamesOf(config))
	if len(collisions) == 0 {
		return nil
	}
	c := collisions[0]
	return configError(
		fmt.Sprintf("services %s", strings.Join(c.Names, ", ")),
		fmt.Sprintf("the Kubernetes object name %q", c.Label),
		"service names must stay distinct after they are lowercased, punctuation-folded and cut to "+
			"63 characters — otherwise they render one Deployment and one Service between them, and "+
			"only one workload runs")
}

// serviceNamesOf lists the project's service names, un-normalized.
func serviceNamesOf(config *types.ProjectConfig) []string {
	out := make([]string, 0, len(config.Services))
	for _, s := range config.Services {
		out = append(out, s.Name)
	}
	return out
}

// validateServices runs the cloud-agnostic service rules: names that stay distinct once rendered,
// and a workload type that has a manifest template.
func validateServices(config *types.ProjectConfig) error {
	if err := validateServiceNames(config); err != nil {
		return err
	}
	return validateServiceTypes(config)
}

// RenderedServiceWorkloadTypes are the workload types manifests.FromServices has a template for.
// Every other value of the enum is skipped at render time ("has no manifest template yet"), so a
// service holding one deploys nothing while the deploy reports success. The console mirrors this
// list (apps/console/lib/validations/service-workload-types.ts) and TestRenderedServiceWorkloadTypesMirror
// holds the two together.
var RenderedServiceWorkloadTypes = []types.ServiceWorkloadType{types.ServiceWorkloadTypeDeployment}

// validateServiceTypes refuses a service whose workload type renders nothing (job, cronjob and
// statefulset today). An empty type is a deployment: the column defaults to it and FromServices
// renders "" as one.
func validateServiceTypes(config *types.ProjectConfig) error {
	for _, s := range config.Services {
		if s.Type == "" || slices.Contains(RenderedServiceWorkloadTypes, s.Type) {
			continue
		}
		return configError(
			fmt.Sprintf("service %q's type", s.Name), s.Type,
			"Alethia renders only Deployment workloads today, so this service would not run; "+
				"change its type to deployment")
	}
	return nil
}

// SingleInstanceDataClouds are the clouds whose project template builds ONE database and ONE cache
// per environment: each ProviderTfvars reads `config.Databases[0]` and `config.Caches[0]` and
// nothing after them, so a second one is left out without a word while the deploy reports success.
// Hetzner is not here: it runs each database and cache as its own in-cluster release.
//
// The console refuses the same designs before they are saved
// (apps/console/lib/cloud-providers/data-service-limits.ts); TestSingleInstanceDataCloudsMirror
// holds the two lists together.
var SingleInstanceDataClouds = []string{"aws", "azure", "gcp", "alibaba"}

// cloudDisplayName is how a refusal names a cloud.
var cloudDisplayName = map[string]string{
	"aws":     "AWS",
	"azure":   "Azure",
	"gcp":     "Google Cloud",
	"alibaba": "Alibaba Cloud",
}

// validateSingleDataServices refuses a second database or a second cache on a cloud whose template
// builds only the first (see SingleInstanceDataClouds).
func validateSingleDataServices(config *types.ProjectConfig, cloud string) error {
	if !slices.Contains(SingleInstanceDataClouds, cloud) {
		return nil
	}
	name := cloudDisplayName[cloud]
	if len(config.Databases) > 1 {
		names := make([]string, 0, len(config.Databases))
		for _, d := range config.Databases {
			names = append(names, d.Name)
		}
		return configError("databases", strings.Join(names, ", "), fmt.Sprintf(
			"%s supports one database per environment today, and every database after the first "+
				"would not be built; keep one database in this environment", name))
	}
	if len(config.Caches) > 1 {
		names := make([]string, 0, len(config.Caches))
		for _, c := range config.Caches {
			names = append(names, c.Name)
		}
		return configError("caches", strings.Join(names, ", "), fmt.Sprintf(
			"%s supports one cache per environment today, and every cache after the first "+
				"would not be built; keep one cache in this environment", name))
	}
	return nil
}
