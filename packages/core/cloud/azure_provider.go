// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"fmt"
	"io"
	"sort"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

type azureProvider struct{}

func (p *azureProvider) Name() string { return "azure" }

func (p *azureProvider) RequiredCLIs() []string {
	// CLI-free: the runner mints the AKS AAD token in-process (kube-token exec-plugin,
	// workload-identity federated assertion), replacing `az aks get-credentials` + kubelogin.
	return []string{"kubectl", "helm"}
}

// ValidateConfig refuses an Azure project config the AKS templates cannot provision: the shared
// node-pool sizing invariants, the `aks_disk_size_gb` floor (30 GB — the Azure OS-disk minimum,
// which the canvas's single cross-cloud `min: 20` undershoots), and the VNet-CIDR floor implied
// by the four /20 subnets the vnet module carves.
func (p *azureProvider) ValidateConfig(config *types.ProjectConfig) error {
	if config == nil {
		return fmt.Errorf("ProjectConfig is required")
	}
	if err := validateServices(config); err != nil {
		return err
	}
	if err := validateCloudGates(config, "azure"); err != nil {
		return err
	}
	if err := validateSingleDataServices(config, "azure"); err != nil {
		return err
	}
	if err := validateByoDBReservedSecretNames(config); err != nil {
		return err
	}
	if err := validateNodeSizing(config); err != nil {
		return err
	}
	if err := validateInstanceTypes("azure", config); err != nil {
		return err
	}
	if err := validateCapacityType(config, ""); err != nil {
		return err
	}
	if err := validateNodeDiskSize(config, "aks_disk_size_gb", azureNodeDiskFloorGB); err != nil {
		return err
	}
	return validateNetworkCIDR(config, "vnet_cidr", azureMaxNetworkPrefix)
}

// The keys each ROOT-level component's typed mapping owns on Azure, and the union every root merge
// is passed. Azure had the widest hole before the union: the registry loop reserved `provision_acr`
// alone, so a registry's provider_config could set `azure_db_iam_auth` whenever the database had
// not (#1508), and could re-open the whole withdrawn cache SKU family (#1993, #2148) that the cache
// block spends nine lines closing. See `mergeProviderConfig` in aws_provider.go.
var (
	azureDatabaseReserved = []string{"log_exports", "azure_db_iam_auth"}
	azureCacheReserved    = []string{
		"create_azure_cache", "azure_cache_sku_name", "azure_cache_multi_az",
		"azure_cache_sku", "azure_cache_redis_version",
		"azure_cache_allowed_cidr_blocks", "azure_cache_firewall_rules",
		"azure_cache_public_network_access",
	}
	azureRegistryReserved = []string{"provision_acr"}
	azureClusterReserved  = []string{"aks_admin_group_object_ids"}
	azureDNSReserved      = []string{"azure_waf", "managed_certificate"}

	// Every key this file assigns to root tfvars — the KEYS THE TYPED MAPPING WRITES, whether
	// unconditionally or only when the canvas asked. All of them are reserved, because
	// merge-if-absent protects only the unconditional ones: a key written inside an `if` leaves a
	// gap exactly when the canvas declined to fill it, which is the moment a passthrough must not.
	// Cluster node sizing and the brownfield network selectors are the whole reason this list
	// exists rather than the per-component lists alone — none of them appeared in any reservation,
	// so on every cloud a database's provider_config could set the cluster's disk size, and on
	// Alibaba its `network_id` and `subnet_ids`. Found in review.
	//
	// Generated once from the assignments below it and kept honest by
	// TestUnionCoversEveryKeyTheTypedMappingWrites, which re-reads them: a new `tfvars[...]`
	// assignment fails the suite until it is listed here.
	azureTypedTfvars = []string{
		"aks_admin_group_object_ids", "aks_cluster_version", "aks_disk_size_gb", "aks_instance_types",
		"aks_node_desired_size", "aks_node_max_size", "aks_node_min_size", "aks_spot_enabled", "azure_cache_multi_az",
		"azure_cache_sku_name", "azure_db_backup_retention_days", "azure_db_engine",
		"azure_db_engine_version", "azure_db_iam_auth", "azure_db_port", "azure_db_sku_name",
		"azure_dns_domain", "azure_dns_enabled", "azure_dns_zone_name", "azure_waf_enabled", "bucket_bindings",
		"classification_tags", "cosmos_db_collections", "create_azure_cache", "create_azure_db",
		"create_cosmos_db", "create_service_bus", "create_storage_account", "custom_secret_keepers", "custom_secrets",
		"environment", "existing_resource_group_name", "location", "project_name", "provision_acr", "provision_aks", "provision_vnet",
		"secret_env_bindings", "service_bus_queues", "service_bus_topics", "single_nat_gateway", "storage_containers",
		"subnet_ids", "subscription_id", "vnet_allowed_cidr_blocks", "vnet_cidr", "vnet_id",
	}

	azureRootReserved = unionReserved(azureTypedTfvars, azureDatabaseReserved, azureCacheReserved,
		azureRegistryReserved, azureClusterReserved, azureDNSReserved)
)

func (p *azureProvider) ProviderTfvars(config *types.ProjectConfig) map[string]interface{} {
	// Seeded by the canvas's DNS switches; an explicit provider_config key still overrides (#1810).
	wafEnabled := config.DNS.WafEnabled
	if v, ok := config.DNS.ProviderConfig["azure_waf"]; ok {
		if b, ok := v.(bool); ok {
			wafEnabled = b
		}
	}
	// No `managed_certificate` override here: Azure's certificate is issued in-cluster by
	// cert-manager (#1825), so the template declares no certificate variable for one to act on.
	//
	// The escape hatch still WORKS — it moved to `managedCertificateAsk` in
	// packages/core/argocd/infra_facts.go, which is where the decision now lives. Overriding there
	// covers every cloud, converged or not, and is written once instead of restated per provider.
	// Leaving a copy here would keep accepting the key and change nothing, which is the defect this
	// programme exists to remove.

	provisionVnet := config.Network.ProvisionNetwork
	if !provisionVnet && config.Network.NetworkID == "" {
		provisionVnet = true
	}

	tfvars := map[string]interface{}{
		"project_name":    names.ProjectResourceName(config.ProjectName, config.ResourceName),
		"subscription_id": config.CloudAccountID,
		"location":        resolveRegion("azure", config.Region),
		"environment":     config.EnvironmentStage,

		// Network
		"provision_vnet":           provisionVnet,
		"vnet_cidr":                orDefault(config.Network.CIDRBlock, "10.0.0.0/16"),
		"single_nat_gateway":       config.Network.SingleNatGateway,
		"vnet_allowed_cidr_blocks": ensureStringSlice(config.Network.AllowedCidrBlocks),

		// AKS. Default resolves from the catalog SSOT (catalog.json default_k8s_version) — keep it on
		// a version in Azure's STANDARD support window, since an AKS create rejects a version that has
		// aged into LTS-only ("K8sVersionNotSupported"). Bump it in catalog.json, not here (#775).
		"provision_aks":       true,
		"aks_cluster_version": ResolveK8sVersion("azure", config.Cluster.ClusterVersion),

		// DNS
		// CREATE the zone in-template only when DNS is on AND the caller brought no zone of their
		// own — the same rule aws applies via `cloud_dns_enabled` (#1816). Before this, azure
		// created a zone unconditionally, so naming a zone you already own produced a SECOND zone
		// with different name servers: your records were not used and delegation still pointed at
		// the old zone, so nothing resolved until you noticed and re-delegated (#1992).
		"azure_dns_enabled":   config.DNS.Enabled && config.DNS.ZoneID == "",
		"azure_dns_domain":    config.DNS.DomainName,
		"azure_dns_zone_name": config.DNS.ZoneID,

		// WAF
		"azure_waf_enabled": wafEnabled,

		// TLS — no tfvar. Azure's managed certificate is issued IN-CLUSTER by cert-manager
		// (#1825), so nothing in the template consumes the switch and `azure_managed_certificate`
		// is not emitted. The user's ask still reaches the runner, by the path it always used:
		// InfraFacts.ManagedCertificate reads vc.DNS.ManagedCertificate from the config snapshot,
		// never a tfvar or an output.
		//
		// Emitting it anyway would be worse than dead weight. OpenTofu drops a root variable the
		// template does not declare, so the key would vanish at plan time while the offer-parity
		// guard still traced the emit and scored the cell as carried — a green cell for a value
		// that never reaches a plan.

		// Service Bus
		"create_service_bus": len(config.Queues) > 0 || len(config.Topics) > 0,
		"service_bus_queues": buildServiceBusQueues(config.Queues),
		"service_bus_topics": buildServiceBusTopics(config.Topics),

		// Azure Cache
		"create_azure_cache": len(config.Caches) > 0,

		// Cosmos DB
		"create_cosmos_db":      len(config.NosqlTables) > 0,
		"cosmos_db_collections": buildCosmosDBCollections(config.NosqlTables),

		// ACR — only for a NATIVE registry component. A connected registry (connectors.slug) is a pull
		// credential beside the native registry, not a reason to create one: before #10068 the
		// registry_provider guard hid this, because a connector switched the ACR off; now that the
		// guard stays native, counting a connector here would buy an ACR for a project that asked
		// for none. GCP, Alibaba and AWS already count native components only.
		"provision_acr": hasNativeRegistry(config.ContainerRegistries),

		// Storage
		"create_storage_account": len(config.StorageBuckets) > 0,
		"storage_containers":     buildAzureContainers(config.StorageBuckets),

		// Secrets
		"custom_secrets": buildGCPSecrets(config.Secrets),

		// Azure DB
		"create_azure_db": len(config.Databases) > 0,
	}

	// Per-service bucket identity (#10824): written ONLY when a service is bound to a bucket, so a
	// design with none renders byte-identical tfvars and plans no change.
	if bb := bucketBindingsTfvar(config); len(bb) > 0 {
		tfvars["bucket_bindings"] = bb
	}
	// Secret environment variables (#10684): the read grant of each service's own identity, written
	// ONLY when a service has a secret variable, so every other design's tfvars are unchanged.
	if sb := secretEnvBindingsTfvar(config, string(types.CloudProviderAzure)); len(sb) > 0 {
		tfvars["secret_env_bindings"] = sb
	}

	if len(config.Databases) > 0 {
		db := config.Databases[0]
		fam := db.EngineFamily
		if fam == "" {
			fam = "postgres"
			if db.Engine == "mysql" || db.Engine == "aurora-mysql" {
				fam = "mysql"
			}
		}
		tfvars["azure_db_engine"] = fam
		if _, version := resolveDBEngine("azure", db); version != "" {
			tfvars["azure_db_engine_version"] = version
		}
		if db.InstanceClass != "" {
			tfvars["azure_db_sku_name"] = db.InstanceClass
		}
		if db.Port != nil {
			tfvars["azure_db_port"] = *db.Port
		}
		if db.BackupRetentionDays != nil {
			tfvars["azure_db_backup_retention_days"] = *db.BackupRetentionDays
		}
		if db.IamAuth != nil {
			tfvars["azure_db_iam_auth"] = *db.IamAuth
		}
		// Generic passthrough — see mergeProviderConfig (aws_provider.go). azure_db_iam_auth is
		// reserved UNCONDITIONALLY: db.IamAuth == nil leaves it unset, and without this a
		// provider_config key could switch keyless on for a cell the canvas never offered, walking
		// around the offer-parity guard (#1508). `log_exports` is AWS-only — no Azure template
		// variable declares a log-export set — so it is reserved rather than emitted undeclared.
		mergeProviderConfig(tfvars, db.ProviderConfig, azureRootReserved...)
	}

	if len(config.Caches) > 0 {
		cache := config.Caches[0]
		// Size. `azure_cache_sku_name` is the EXACT Managed Redis sku and it wins over the legacy
		// Basic/Standard/Premium map below (infra/templates/project/azure/azure-cache-redis.tf), so
		// emitting it is what makes MemoryGB — the cloud-indifferent size the canvas offers — mean
		// something on Azure.
		if sku := resolveCacheNodeType("azure", cache); sku != "" {
			tfvars["azure_cache_sku_name"] = sku
		}
		// NumCacheNodes is deliberately NOT read on Azure (#1993). It used to flip the legacy
		// tier to "Standard" — a tier flip wearing a count's name: two nodes and twenty produced
		// the same plan, and Azure Managed Redis (azurerm_managed_redis, sized by sku_name with
		// clustering managed by the service) exposes no node/replica/shard count for the number to
		// become. The control is withdrawn on Azure in the inspector (unavailableWhen) and the
		// ceiling is recorded in infra/config-carriage-exclusions.yaml.
		//
		// EngineVersion is deliberately NOT emitted on Azure either (#1993): Managed Redis exposes
		// no engine-version knob at all — verified against the pinned provider, which rejects both
		// `redis_version` and a `version` inside `default_database` as unsupported arguments.
		// Emitting it anyway would be dropped at plan time while the guards still scored the cell as
		// carried. Recorded as a CLOUD CEILING in infra/config-carriage-exclusions.yaml instead.
		if cache.MultiAz != nil {
			tfvars["azure_cache_multi_az"] = *cache.MultiAz
		}
		// Generic passthrough — see mergeProviderConfig (aws_provider.go). The typed emits above are
		// reserved unconditionally, and so are the WITHDRAWN offers, which is the half that matters
		// on Azure: `azure_cache_sku` is the tier flip the node count used to become (#1993),
		// `azure_cache_redis_version` is the engine-version variable the template deleted (#1993),
		// and the three CIDR spellings are what a caller would reach for to re-open the allow-list
		// (#2148) — none is declared, so each would be dropped at plan time while reading to the
		// user exactly like a switch that worked. The same reasoning keeps alibaba's withdrawn
		// `application_waf` reserved.
		mergeProviderConfig(tfvars, cache.ProviderConfig, azureRootReserved...)
	}

	// Container registries are ROOT-level on Azure: the template declares `acr_sku` for the one
	// registry the project gets and no per-repository map, so a NATIVE registry's provider_config
	// merges into tfvars. A pluggable registry (connectors.slug) is not ACR's to configure.
	for _, r := range config.ContainerRegistries {
		if r.Provider != "" && r.Provider != "native" {
			continue
		}
		mergeProviderConfig(tfvars, r.ProviderConfig, azureRootReserved...)
	}

	if inst := resolveNodeTypes("azure", config.Cluster.InstanceTypes, config.Cluster.NodeSize); len(inst) > 0 {
		tfvars["aks_instance_types"] = inst
	}
	if config.Cluster.NodeMinSize > 0 {
		tfvars["aks_node_min_size"] = config.Cluster.NodeMinSize
	}
	if config.Cluster.NodeMaxSize > 0 {
		tfvars["aks_node_max_size"] = config.Cluster.NodeMaxSize
	}
	if config.Cluster.NodeDesiredSize > 0 {
		tfvars["aks_node_desired_size"] = config.Cluster.NodeDesiredSize
	}
	if config.Cluster.NodeDiskSizeGB != nil {
		tfvars["aks_disk_size_gb"] = *config.Cluster.NodeDiskSizeGB
	}
	// The node pool's purchase option (#5315). AKS refuses a Spot SYSTEM (default) pool, so spot
	// cannot flip the pool the cluster already runs on; it turns on the template's separate Spot
	// WORKER pool (`aks_spot_enabled`, scaling from aks_spot_node_min_size to aks_spot_node_max_size)
	// beside the on-demand system pool, which keeps running. The pool's price ceiling, eviction policy
	// and bounds stay ordinary passthrough knobs. Unset leaves a hand-set `aks_spot_enabled` in force.
	if enabled := azureSpotPool(config.Cluster.CapacityType); enabled != nil {
		tfvars["aks_spot_enabled"] = *enabled
	} else {
		// A legacy hand-set passthrough (the legacy capacity passthrough, validate.go).
		if legacy, isSet := config.Cluster.ProviderConfig["aks_spot_enabled"]; isSet {
			tfvars["aks_spot_enabled"] = legacy
		}
	}

	// B4.1 + A2.2: cluster_admins → AKS admin_group_object_ids, UNIONed with an explicit
	// provider_config["aks_admin_group_object_ids"] list (the e2e self-admin seam). Only set
	// when non-empty so the AAD-integrated RBAC block stays unrendered (Kubernetes-RBAC-only,
	// unchanged) for the common case. The AKS-authorized-CIDR and DB-allow-list knobs
	// (aks_authorized_ip_ranges / azure_db_allowed_cidrs) still flow through the generic
	// provider_config passthrough below; aks_admin_group_object_ids is consumed HERE (and
	// reserved from that passthrough) so the two sources merge instead of one clobbering the
	// other.
	if ids := resolveAKSAdminGroupObjectIDs(config.Cluster); len(ids) > 0 {
		tfvars["aks_admin_group_object_ids"] = ids
	}

	if !provisionVnet && config.Network.NetworkID != "" {
		tfvars["vnet_id"] = config.Network.NetworkID
	}
	// Brownfield subnet selection (#1352): the user-picked subnet name(s). Written only on
	// an existing VNet and only when non-empty; the template uses subnet_ids[0] instead of
	// the unordered subnets[0] guess. Empty selection leaves the key absent (today's
	// behaviour).
	if !provisionVnet && len(config.Network.SubnetIDs) > 0 {
		tfvars["subnet_ids"] = config.Network.SubnetIDs
	}

	// Generic passthrough — see mergeProviderConfig (aws_provider.go). Reserved keys
	// are consumed above under a different tfvar name.
	// B1.2: classification → resource tags (+ the always-on project-id/environment-id sweep
	// handles), Azure-styled (`alethia:...`). Set before mergeProviderConfig so a user's
	// provider_config can't shadow it. Consumed by the classification_tags var (B1.3).
	tfvars["classification_tags"] = classificationTags(config, azureTagStyle)

	// aks_admin_group_object_ids is consumed above (unioned from cluster_admins + the explicit
	// provider_config list), so reserve it from the generic passthrough — otherwise a
	// provider_config value would be re-injected verbatim and could drop the cluster_admins half.
	mergeProviderConfig(tfvars, config.Cluster.ProviderConfig, azureRootReserved...)
	mergeProviderConfig(tfvars, config.DNS.ProviderConfig, azureRootReserved...)
	mergeProviderConfig(tfvars, config.Network.ProviderConfig, azureRootReserved...)

	// Per-binding database user passwords (docs/adr/byo-binding-db-users.md §2): one generated entry
	// per declared BYO database binding, while ALETHIA_BYO_DB_USERS_ENABLED is on. See byo_db_users.go.
	tfvars["custom_secrets"] = withByoDBUserSecrets(config, tfvars["custom_secrets"], byoDBSecretsGCPAzure)
	// Their rotation keepers, beside the user's own — reserved from the passthrough above and read
	// from the cluster, DNS and network provider_config, in that order, instead.
	if keepers, ok := customSecretKeepers(config, keepersPassthroughSources(config)); ok {
		tfvars["custom_secret_keepers"] = keepers
	}

	// A resource-group-scoped connection (infra/templates/project/azure/scope.tf) deploys into the
	// customer's group. Written only when set, so every subscription-scoped project renders the same
	// tfvars as before; it comes from the connection, never the design, and is in azureTypedTfvars so a
	// design's passthrough cannot set it.
	if config.CloudResourceGroup != "" {
		tfvars["existing_resource_group_name"] = config.CloudResourceGroup
	}

	return tfvars
}

func (p *azureProvider) ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error {
	clusterName := ExtractClusterName(outputs)
	if clusterName == "" {
		return fmt.Errorf("no AKS cluster name in outputs")
	}

	// CLI-free: write a kubeconfig that authenticates via the runner's own `kube-token`
	// exec-plugin (in-process AKS AAD token from the workload-identity federated assertion)
	// instead of shelling `az aks get-credentials`. A short-lived AAD token (not a
	// long-lived admin cert) survives AKS local-account hardening and leaks nothing durable.
	// Endpoint + CA come from the tofu outputs (non-secret; the admin cert is never surfaced).
	endpoint := extractOutputString(outputs, "aks_cluster_endpoint")
	if endpoint == "" {
		endpoint = extractOutputString(outputs, "cluster_endpoint") // BYO-IaC generic fallback
	}
	ca := extractOutputString(outputs, "aks_cluster_ca_certificate")
	if ca == "" {
		ca = extractOutputString(outputs, "cluster_ca_certificate") // BYO-IaC generic fallback
	}
	if endpoint == "" || ca == "" {
		return fmt.Errorf("missing AKS endpoint/CA in tofu outputs (aks_cluster_endpoint/aks_cluster_ca_certificate or generic cluster_endpoint/cluster_ca_certificate)")
	}
	fmt.Fprintf(stdout, "Configuring kubeconfig for AKS cluster %s...\n", clusterName)
	return writeExecKubeconfig(
		clusterName,
		endpoint,
		ca,
		[]string{"kube-token", "--provider", "azure"},
		stdout,
	)
}

func extractOutputString(outputs map[string]interface{}, key string) string {
	if val, ok := outputs[key]; ok {
		if m, ok := val.(map[string]interface{}); ok {
			if v, ok := m["value"].(string); ok {
				return v
			}
		}
		if s, ok := val.(string); ok {
			return s
		}
	}
	return ""
}

// resolveAKSAdminGroupObjectIDs collects the Entra group OBJECT IDs to grant AKS
// AAD-integrated cluster-admin from BOTH supported sources, unioned + deduped + sorted so
// the resulting tfvar is deterministic:
//
//   - config.Cluster.ClusterAdmins (B4.1) — each admin's `groups` hold Entra group object IDs.
//   - config.Cluster.ProviderConfig["aks_admin_group_object_ids"] — an explicit list. This is
//     the e2e self-admin seam (BYOC A2.2): AAD-integrated RBAC only renders when the admin
//     group list is non-empty (aks/main.tf), so on the managed-cluster default (empty) the
//     runner's short-lived AAD token 401s the fresh API server — the same "runner never
//     authorized" gap seen on EKS/GKE. The infra/azure-e2e stack outputs an Entra admin group
//     (with the e2e service principal as a member) whose object id the e2e cluster JSON drops
//     here (via ALETHIA_E2E_CLUSTER_JSON → the snapshot's cluster.provider_config), so the
//     runner is authorized at create time. The customer default is unchanged: neither source
//     supplying an id leaves this nil and the AAD RBAC block off (Kubernetes-RBAC-only).
func resolveAKSAdminGroupObjectIDs(cluster types.ProjectClusterConfig) []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(s string) {
		if s == "" {
			return
		}
		if _, dup := seen[s]; dup {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	for _, id := range azureAdminGroupObjectIDs(cluster.ClusterAdmins) {
		add(id)
	}
	if raw, ok := cluster.ProviderConfig["aks_admin_group_object_ids"]; ok {
		if list, ok := raw.([]any); ok {
			for _, v := range list {
				if s, ok := v.(string); ok {
					add(s)
				}
			}
		}
	}
	sort.Strings(out)
	return out
}

// azureAdminGroupObjectIDs flattens the Entra group object IDs carried by the project's
// cluster_admins into a deduped list for the AKS admin_group_object_ids knob. Each admin
// entry is a JSONB object ({username, groups[]}); its `groups` hold Entra group object
// IDs. Returns nil when none are present so the caller leaves the AAD RBAC block off.
func azureAdminGroupObjectIDs(admins []any) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, a := range admins {
		m, ok := a.(map[string]any)
		if !ok {
			continue
		}
		groups, ok := m["groups"].([]any)
		if !ok {
			continue
		}
		for _, g := range groups {
			s, ok := g.(string)
			if !ok || s == "" {
				continue
			}
			if _, dup := seen[s]; dup {
				continue
			}
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

// buildServiceBusQueues maps each canvas queue onto one entry of the `service_bus_queues` tfvar.
//
// Ordered delivery on Azure is a Service Bus SESSION: `requires_session` makes the queue hand every
// message carrying one SessionId to a single receiver, in arrival order.
//
// `requires_session` is emitted for EVERY queue, not only when the canvas switch was touched. The
// key used to appear only when `Ordered != nil`, which made the tfvars shape depend on whether a
// user had ever opened the field — two queues that look identical in the console produced different
// input to the template. The module declares `optional(bool, false)`, so emitting the OFF position
// explicitly is a no-op diff for every queue that exists today.
func buildServiceBusQueues(queues []types.ProjectQueueConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, q := range queues {
		cfg := map[string]interface{}{
			"max_delivery_count": 10,
			"lock_duration":      "PT1M",
			"requires_session":   derefBoolOr(q.Ordered, false),
		}
		if q.VisibilityTimeout != nil {
			cfg["lock_duration"] = serviceBusDuration(*q.VisibilityTimeout)
		}
		if q.MessageRetention != nil {
			cfg["default_message_ttl"] = serviceBusDuration(*q.MessageRetention)
		}
		// `delay_seconds` and `forward_dead_lettered_messages_to` were emitted here and are NOT
		// emitted any more (#1994). Both rode the same path `default_message_ttl` did — the root's
		// map(any) accepted them and the module's typed `queues` object dropped them, silently.
		//
		// They are deleted rather than added to that type, because neither describes anything the
		// resource can do. This code's own comment conceded that Service Bus "doesn't have a direct
		// delay_seconds equivalent" — scheduled enqueue is a per-MESSAGE property a sender sets, not
		// a queue setting tofu can provision — and forwarding was emitted as the empty string, which
		// names no queue to forward to. Carrying them further would have satisfied the guard while
		// the values still meant nothing, which is the defect it exists to catch, not a way past it.
		//
		// Both stay RESERVED from the per-queue passthrough for that reason: the root's map(any)
		// would carry them again and the module's typed object would drop them again, silently.
		mergeItemProviderConfig(cfg, q.ProviderConfig,
			"max_delivery_count", "lock_duration", "requires_session", "default_message_ttl",
			"delay_seconds", "forward_dead_lettered_messages_to")
		result[q.Name] = cfg
	}
	return result
}

// serviceBusDuration renders a number of seconds as the ISO 8601 duration Service Bus itself returns.
//
// Service Bus stores a queue's durations as .NET TimeSpans and reads them back in XmlConvert's
// canonical form — whole days as `D`, the rest as `T…H…M…S`, zero units omitted, never months or
// years. azurerm compares the config string with that read verbatim, so any other spelling of the
// same span is a change on the plan right after every apply: `PT345600S` read back as `P4D`
// (MEASURED: azure max-config run 51678444724, `default_message_ttl = "P4D" -> "PT345600S"`).
// Emitting the canonical form is the only spelling a read agrees with.
func serviceBusDuration(seconds int) string {
	if seconds <= 0 {
		return "PT0S"
	}
	days, rem := seconds/86400, seconds%86400
	h, m, sec := rem/3600, rem%3600/60, rem%60
	out := "P"
	if days > 0 {
		out += fmt.Sprintf("%dD", days)
	}
	if rem == 0 {
		return out
	}
	out += "T"
	if h > 0 {
		out += fmt.Sprintf("%dH", h)
	}
	if m > 0 {
		out += fmt.Sprintf("%dM", m)
	}
	if sec > 0 {
		out += fmt.Sprintf("%dS", sec)
	}
	return out
}

// buildServiceBusTopics maps each canvas topic onto one entry of the `service_bus_topics` tfvar,
// its subscriptions named from their endpoints; a topic's provider_config merges into its own entry.
func buildServiceBusTopics(topics []types.ProjectTopicConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, t := range topics {
		subs := []map[string]interface{}{}
		for _, s := range t.Subscriptions {
			subs = append(subs, map[string]interface{}{
				"name":               serviceBusSubscriptionName(s.Endpoint),
				"max_delivery_count": 10,
			})
		}
		entry := map[string]interface{}{
			"subscriptions": subs,
		}
		mergeItemProviderConfig(entry, t.ProviderConfig, "subscriptions")
		result[t.Name] = entry
	}
	return result
}

// buildCosmosDBCollections maps the canvas's NoSQL tables onto the Cosmos DB container shape the
// azure template declares (`cosmos_db_collections`).
//
// `point_in_time_recovery` carries the switch's OWN VALUE rather than gating a key, because on Cosmos
// point-in-time restore is an account-level backup MODE — `backup { type = "Continuous" }` — and the
// template folds these per-container flags into that one mode.
//
// This used to write `analytical_storage_enabled = true` instead (#1838). Analytical storage is
// Synapse Link column storage: a different product, separately billed, and not a backup at all. A
// user who asked for recoverability got an extra bill and no recoverability. `analytical_storage_enabled`
// is still an accepted key of the container shape for anyone who genuinely wants Synapse Link — it is
// simply no longer derived from this switch.
func buildCosmosDBCollections(tables []types.ProjectNosqlConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(tables))
	for _, t := range tables {
		entry := map[string]interface{}{
			"name":                   t.Name,
			"partition_key":          orDefault(t.PartitionKey, "/id"),
			"point_in_time_recovery": t.PointInTimeRecovery,
		}
		// NO `billing_mode`, and `t.CapacityMode` is deliberately not read on Azure (#4320, maintainer
		// ruling 2026-09-23): Cosmos here is serverless only. It used to emit PAY_PER_REQUEST|PROVISIONED
		// per container into an attribute no resource read, so picking provisioned on the canvas
		// silently produced serverless. The template no longer declares the attribute, the catalog no
		// longer offers the mode, and replica regions (below) are the one route to provisioned
		// throughput — bought per ACCOUNT, which is the only unit Cosmos sells it in.
		// The regions the canvas collected for the table (#2158). Cosmos replicates at the
		// ACCOUNT level (`geo_location` blocks), so the template folds every table's list into one
		// account-wide union — the point_in_time_recovery shape above, and the same reason the
		// per-table intent is still emitted per table rather than pre-aggregated here (see
		// buildAzureContainers' versioning_enabled note). Unlike the AWS carry this deliberately
		// does NOT consult TableType: global-vs-standard is a DynamoDB distinction that decides
		// nothing on Cosmos — every container replicates with its account — so any table's chosen
		// regions join the union. Unset emits nothing, so an older snapshot renders the same
		// single-region serverless account as before.
		if len(t.GlobalReplicas) > 0 {
			entry["global_replicas"] = t.GlobalReplicas
		}
		// `analytical_storage_enabled` is deliberately NOT reserved: it is an accepted attribute of
		// the container shape that no typed field derives any more (#1838), which makes it exactly
		// the kind of knob this passthrough exists to reach.
		// `billing_mode` stays RESERVED although it is no longer emitted: it is WITHDRAWN (#4320), and a
		// reserved withdrawn key is what stops a stored provider_config from re-introducing it.
		mergeItemProviderConfig(entry, t.ProviderConfig,
			"name", "partition_key", "billing_mode", "point_in_time_recovery", "global_replicas")
		result = append(result, entry)
	}
	return result
}

// buildAzureContainers turns the canvas's buckets into the `storage_containers` tfvar.
//
// The key is `access_type`, not `container_access_type`. The module has always declared and read
// `access_type` (modules/storage-account) and mapped it onto the resource's own
// `container_access_type` argument; sending the resource's spelling meant the value landed on a name
// nothing read and every container was created private whatever the user chose.
//
// `cors_origins` rides the same rule as `versioning_enabled` below — see the note on the field.
//
// `versioning_enabled` is emitted PER CONTAINER even though Azure blob versioning is a property of
// the storage ACCOUNT, and this template gives a project exactly one. Keeping the per-bucket intent
// visible in the tfvars is what lets the template aggregate it in one place, with one comment
// explaining the coarsening — rather than the provider silently deciding for the whole project here.
func buildAzureContainers(buckets []types.ProjectStorageBucketConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(buckets))
	for _, b := range buckets {
		accessType := "private"
		if b.PublicAccess {
			accessType = "blob"
		}
		entry := map[string]interface{}{
			"name":               b.Name,
			"access_type":        accessType,
			"versioning_enabled": b.Versioning,
			// Emitted per container for the same reason versioning_enabled is: Azure CORS is a
			// property of the storage ACCOUNT (blob_properties.cors_rule) and a project gets one
			// account, so N answers must collapse to one rule — but the coarsening belongs in the
			// template, next to the comment that explains it, not hidden in this builder (#1995).
			// Honored on the other four clouds; azure was the only one dropping it.
			"cors_origins": ensureStringSlice(b.CorsOrigins),
		}
		mergeItemProviderConfig(entry, b.ProviderConfig, "name", "access_type", "versioning_enabled", "cors_origins")
		result = append(result, entry)
	}
	return result
}

var _ CloudProvider = (*azureProvider)(nil)

// azureSpotPool maps the cloud-indifferent node capacity type onto the AKS template's Spot worker
// pool switch. nil for "" (unset, or a value ValidateConfig has already refused).
func azureSpotPool(capacity types.NodeCapacityType) *bool {
	var on bool
	switch capacity {
	case types.NodeCapacityTypeSpot:
		on = true
	case types.NodeCapacityTypeOnDemand:
		on = false
	default:
		return nil
	}
	return &on
}

// hasNativeRegistry reports whether any registry component is the cloud's own (no connector, or
// "native"), which is what provisioning the cloud's registry answers to.
func hasNativeRegistry(regs []types.ProjectContainerRegistryConfig) bool {
	for _, r := range regs {
		if r.Provider == "" || r.Provider == "native" {
			return true
		}
	}
	return false
}
