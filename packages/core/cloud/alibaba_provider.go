// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// alibabaProvider provisions a full managed stack on Alibaba Cloud (ACK cluster + ApsaraDB /
// Redis / MNS / Tablestore / OSS / ACR / KMS / Alibaba DNS), reaching parity with AWS/GCP/Azure.
// Auth is keyless on a managed runner: ActivateAlibabaOIDC (apps/runner) writes a fresh OIDC token
// file and sets ALIBABA_CLOUD_ROLE_ARN / _OIDC_PROVIDER_ARN / _OIDC_TOKEN_FILE, and ProviderTfvars
// hands those to the template's assume_role_with_oidc block (alibabaOIDCIdentityFromEnv), where the provider
// runs AssumeRoleWithOIDC from the file and re-reads it before its session expires. A self-operated
// runner passes nothing and the provider reads its ambient ALICLOUD_* keys. No key reaches
// tfvars/state either way. Kubeconfig is produced
// by the ACK resource and surfaced as a (sensitive) OpenTofu output the runner reads back.
type alibabaProvider struct{}

func (p *alibabaProvider) Name() string { return "alibaba" }

func (p *alibabaProvider) RequiredCLIs() []string {
	return []string{"kubectl", "helm"}
}

// ValidateConfig refuses an Alibaba project config the ACK templates cannot provision: the
// shared node-pool sizing invariants, the `ack_disk_size_gb` floor, and the VPC-CIDR floor
// implied by the vswitch carve.
func (p *alibabaProvider) ValidateConfig(config *types.ProjectConfig) error {
	if config == nil {
		return fmt.Errorf("ProjectConfig is required")
	}
	if err := validateServices(config); err != nil {
		return err
	}
	if err := validateCloudGates(config, "alibaba"); err != nil {
		return err
	}
	if err := validateSingleDataServices(config, "alibaba"); err != nil {
		return err
	}
	if err := validateNodeSizing(config); err != nil {
		return err
	}
	if err := validateInstanceTypes("alibaba", config); err != nil {
		return err
	}
	if err := validateCapacityType(config, ""); err != nil {
		return err
	}
	if err := validateNodeDiskSize(config, "ack_disk_size_gb", alibabaNodeDiskFloorGB); err != nil {
		return err
	}
	return validateNetworkCIDR(config, "network_cidr", alibabaMaxNetworkPrefix)
}

// The keys each ROOT-level component's typed mapping owns on Alibaba, and the union every root
// merge is passed. `application_waf` is the withdrawn offer here: reserved on the DNS site, and
// without the union re-openable from the cache or the cluster. See aws_provider.go.
var (
	alibabaDatabaseReserved = []string{"log_exports"}
	alibabaCacheReserved    = []string{
		"create_kvstore", "kvstore_engine_version", "kvstore_instance_class", "kvstore_multi_az",
		"kvstore_shard_count", "kvstore_security_ips",
	}
	alibabaDNSReserved = []string{"managed_certificate", "application_waf"}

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
	alibabaTypedTfvars = []string{
		"ack_cluster_version", "ack_disk_size_gb", "ack_instance_types", "ack_node_capacity_type",
		"ack_node_desired_size", "ack_node_max_size", "ack_node_min_size", "alibaba_account",
		"alibaba_oidc_provider_arn", "alibaba_oidc_role_arn", "alibaba_oidc_token_file", "alidns_domain", "alidns_enabled",
		"alidns_managed_certificate", "alidns_zone_name", "classification_tags", "cr_repos",
		"create_kvstore", "create_mns", "create_oss", "create_ots", "create_rds", "custom_secrets",
		"environment", "kvstore_engine_version", "kvstore_instance_class", "kvstore_multi_az",
		"kvstore_security_ips", "kvstore_shard_count", "mns_queues", "mns_topics",
		"network_allowed_cidr_blocks", "network_cidr", "network_id", "oss_buckets", "ots_tables",
		"project_name", "provision_ack", "provision_cr", "provision_network",
		"rds_backup_retention_days", "rds_engine", "rds_engine_version", "rds_instance_type",
		"rds_port", "rds_serverless_max_capacity", "rds_serverless_min_capacity", "region",
		"single_cloud_nat", "subnet_ids",
	}

	alibabaRootReserved = unionReserved(alibabaTypedTfvars, alibabaDatabaseReserved, alibabaCacheReserved,
		alibabaDNSReserved)
)

func (p *alibabaProvider) ProviderTfvars(config *types.ProjectConfig) map[string]interface{} {
	// Seeded by the canvas's DNS switches; an explicit provider_config key still overrides (#1810).
	managedCert := config.DNS.ManagedCertificate
	if v, ok := config.DNS.ProviderConfig["managed_certificate"]; ok {
		if b, ok := v.(bool); ok {
			managedCert = b
		}
	}
	// No WAF term, unlike aws/azure/gcp: the offer is WITHDRAWN on Alibaba (#1841). Carrying
	// config.DNS.WafEnabled to a tfvar here is what would resurrect it, and the template
	// deliberately declares no `application_waf_enabled` variable to receive it — see
	// infra/templates/project/alibaba/variables.tf and infra/offer-exclusions.yaml.

	provisionNetwork := config.Network.ProvisionNetwork
	if !provisionNetwork && config.Network.NetworkID == "" {
		provisionNetwork = true
	}

	tfvars := map[string]interface{}{
		"project_name":    names.ProjectResourceName(config.ProjectName, config.ResourceName),
		"region":          resolveRegion("alibaba", config.Region),
		"environment":     config.EnvironmentStage,
		"alibaba_account": config.CloudAccountID,

		// Network (VPC + VSwitch)
		"provision_network":           provisionNetwork,
		"network_cidr":                orDefault(config.Network.CIDRBlock, "10.0.0.0/16"),
		"single_cloud_nat":            config.Network.SingleNatGateway,
		"network_allowed_cidr_blocks": ensureStringSlice(config.Network.AllowedCidrBlocks),

		// ACK (managed Kubernetes)
		"provision_ack":       true,
		"ack_cluster_version": ResolveK8sVersion("alibaba", config.Cluster.ClusterVersion),

		// DNS (Alibaba Cloud DNS) — no WAF term, the offer is withdrawn (#1841).
		// Same rule as aws and azure: CREATE the domain only when the caller brought none of their
		// own. `alicloud_alidns_domain.this` was created unconditionally, so alibaba carried the
		// #1992 defect too — naming a domain you already own registered a SECOND one. Found by
		// checking alibaba in the same pass, as the cloud-parity rule requires; it was not on the
		// board, because the guard measures whether zone_id is READ, and alibaba does read it (into
		// `group_name`, a DNS group, which is a different thing entirely).
		"alidns_enabled":             config.DNS.Enabled && config.DNS.ZoneID == "",
		"alidns_domain":              config.DNS.DomainName,
		"alidns_zone_name":           config.DNS.ZoneID,
		"alidns_managed_certificate": managedCert,

		// MNS (queues + topics)
		"create_mns": len(config.Queues) > 0 || len(config.Topics) > 0,
		"mns_queues": buildMNSQueues(config.Queues),
		"mns_topics": buildMNSTopics(config.Topics),

		// ApsaraDB for Redis (kvstore)
		"create_kvstore": len(config.Caches) > 0,

		// Tablestore (OTS)
		"create_ots": len(config.NosqlTables) > 0,
		"ots_tables": buildOTSTables(config.NosqlTables),

		// Container Registry (CR Enterprise Edition). `cr_repos` drives the module's for_each — one
		// repository per NATIVE registry component. The module used to create an instance and a
		// namespace and no `alicloud_cr_ee_repo` at all (#1837), so a project with a native registry
		// got a PAID Enterprise Edition instance with nowhere to push an image. Both keys derive
		// from the one builder so the flag and the repositories cannot disagree; see the GCP
		// emitter for why the builder is called twice rather than hoisted to a local.
		"provision_cr": len(buildCRRepos(config)) > 0,
		"cr_repos":     buildCRRepos(config),

		// OSS (object storage)
		"create_oss":  len(config.StorageBuckets) > 0,
		"oss_buckets": buildOSSBuckets(config.StorageBuckets),

		// KMS secrets
		"custom_secrets": buildAlibabaSecrets(config.Secrets),

		// ApsaraDB RDS
		"create_rds": len(config.Databases) > 0,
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
		engine := "PostgreSQL"
		if fam == "mysql" {
			engine = "MySQL"
		}
		tfvars["rds_engine"] = engine
		if _, version := resolveDBEngine("alibaba", db); version != "" {
			tfvars["rds_engine_version"] = version
		}
		if db.InstanceClass != "" {
			tfvars["rds_instance_type"] = db.InstanceClass
		}
		if db.Port != nil {
			tfvars["rds_port"] = *db.Port
		}
		if db.BackupRetentionDays != nil {
			tfvars["rds_backup_retention_days"] = *db.BackupRetentionDays
		}
		// Serverless capacity range (#1996). Alibaba is deliberately NOT part of the azure/gcp
		// ceiling for these: `alicloud_db_instance` accepts a `serverless_config` block — verified
		// against the pinned provider, not assumed — so the range is expressible here and was simply
		// never expressed. Emitted only when the user set a bound, so a provisioned (non-serverless)
		// instance renders exactly as it does today; the template gates the block on the same test.
		if db.MinCapacity != nil {
			tfvars["rds_serverless_min_capacity"] = *db.MinCapacity
		}
		if db.MaxCapacity != nil {
			tfvars["rds_serverless_max_capacity"] = *db.MaxCapacity
		}
		// Generic passthrough — see mergeProviderConfig (aws_provider.go). No IAM-auth flag to reserve:
		// Alibaba has no keyless DB cell (ApsaraDB exposes no data-plane token login we could find), so
		// db.IamAuth is never emitted here and the offer-parity baseline records the gap. `log_exports`
		// is AWS-only — no Alibaba template variable declares a log-export set.
		mergeProviderConfig(tfvars, db.ProviderConfig, alibabaRootReserved...)
	}

	if len(config.Caches) > 0 {
		cache := config.Caches[0]
		if cache.EngineVersion != "" {
			tfvars["kvstore_engine_version"] = cache.EngineVersion
		}
		if it := resolveCacheNodeType("alibaba", cache); it != "" {
			tfvars["kvstore_instance_class"] = it
		}
		if cache.MultiAz != nil {
			tfvars["kvstore_multi_az"] = *cache.MultiAz
		}
		// Node count -> shards (#1996). The issue warned this might be a ceiling, because ApsaraDB
		// often encodes topology in the instance-class SKU; probed instead of assumed, and
		// `alicloud_kvstore_instance` does accept `shard_count` as its own argument. (`node_type`,
		// the read-replica axis, is deprecated from provider 1.120.1 and is NOT used.)
		//
		// A cluster-mode Redis spreads the keyspace across shards, so this is the axis a node count
		// means here. Emitted only when set, so an unset count leaves the SKU's own topology alone.
		if cache.NumCacheNodes != nil && *cache.NumCacheNodes > 0 {
			tfvars["kvstore_shard_count"] = *cache.NumCacheNodes
		}
		// Cache allow-list -> instance whitelist (#2149, the alibaba leg of #1981). Probed against
		// the pinned provider rather than assumed: `alicloud_kvstore_instance` accepts
		// `security_ips`, an IP/CIDR allow-list on the instance itself. Emitted only when the user
		// set extra ranges — the template turns an unset list into no argument at all, so an
		// existing cache keeps whatever whitelist it has.
		if len(cache.AllowedCidrBlocks) > 0 {
			tfvars["kvstore_security_ips"] = cache.AllowedCidrBlocks
		}
		// Generic passthrough — see mergeProviderConfig (aws_provider.go). Every typed emit above is
		// reserved unconditionally; all four conditional ones render NOTHING when unset so an
		// existing instance keeps its own topology and whitelist, and a provider_config key must not
		// become the value the canvas deliberately left out.
		mergeProviderConfig(tfvars, cache.ProviderConfig, alibabaRootReserved...)
	}

	if inst := resolveNodeTypes("alibaba", config.Cluster.InstanceTypes, config.Cluster.NodeSize); len(inst) > 0 {
		tfvars["ack_instance_types"] = inst
	}
	if config.Cluster.NodeMinSize > 0 {
		tfvars["ack_node_min_size"] = config.Cluster.NodeMinSize
	}
	if config.Cluster.NodeMaxSize > 0 {
		tfvars["ack_node_max_size"] = config.Cluster.NodeMaxSize
	}
	if config.Cluster.NodeDesiredSize > 0 {
		tfvars["ack_node_desired_size"] = config.Cluster.NodeDesiredSize
	}
	if config.Cluster.NodeDiskSizeGB != nil {
		tfvars["ack_disk_size_gb"] = *config.Cluster.NodeDiskSizeGB
	}
	// The node pool's purchase option (#5315): the worker pool's `spot_strategy`. Spot bids the
	// market rate (SpotAsPriceGo) unless the cluster's provider_config carries `ack_spot_price_limit`
	// ceilings, which the template reads only under SpotWithPriceLimit — so a price-capped Spot pool
	// stays reachable through the one field. Unset leaves a hand-set `ack_node_capacity_type` in force.
	if strategy := alibabaSpotStrategy(config.Cluster.CapacityType, config.Cluster.ProviderConfig); strategy != "" {
		tfvars["ack_node_capacity_type"] = strategy
	} else {
		// A legacy hand-set passthrough (the legacy capacity passthrough, validate.go).
		if legacy, isSet := config.Cluster.ProviderConfig["ack_node_capacity_type"]; isSet {
			tfvars["ack_node_capacity_type"] = legacy
		}
	}

	if !provisionNetwork && config.Network.NetworkID != "" {
		tfvars["network_id"] = config.Network.NetworkID
	}
	// Brownfield subnet selection (#1352): the user-picked vSwitch ids. Written only on an
	// existing VPC and only when non-empty; the template prefers these (ordered) over the
	// unordered data.alicloud_vswitches.existing[0] discovery. Empty selection leaves the
	// key absent (today's behaviour).
	if !provisionNetwork && len(config.Network.SubnetIDs) > 0 {
		tfvars["subnet_ids"] = config.Network.SubnetIDs
	}

	// Generic passthrough — see mergeProviderConfig (aws_provider.go). Reserved DNS keys are
	// consumed above under a different tfvar name.
	// B1.2: classification → resource tags (+ the always-on project-id/environment-id sweep
	// handles), Alibaba-styled (`alethia:...`). Set before mergeProviderConfig so a user's
	// provider_config can't shadow it. Consumed by the classification_tags var (B1.3).
	tfvars["classification_tags"] = classificationTags(config, alibabaTagStyle)

	// Keyless provider authentication — written before any passthrough and reserved, so no
	// provider_config can name the identity the provider assumes.
	if id, ok := alibabaOIDCIdentityFromEnv(os.Getenv); ok {
		tfvars["alibaba_oidc_token_file"] = id.tokenFile
		tfvars["alibaba_oidc_role_arn"] = id.roleARN
		tfvars["alibaba_oidc_provider_arn"] = id.providerARN
	}

	mergeProviderConfig(tfvars, config.Cluster.ProviderConfig, alibabaRootReserved...)
	// `application_waf` stays RESERVED even though nothing consumes it any more. The offer is
	// withdrawn (#1841), so unreserving it would let a legacy provider_config key pass through
	// verbatim as a tfvar the root template no longer declares — a value silently dropped at plan
	// time, which reads to the user exactly like a switch that worked.
	mergeProviderConfig(tfvars, config.DNS.ProviderConfig, alibabaRootReserved...)
	mergeProviderConfig(tfvars, config.Network.ProviderConfig, alibabaRootReserved...)

	return tfvars
}

// ConfigureKubeconfig writes a working kubeconfig for the ACK cluster and points KUBECONFIG at it.
// Two paths, mirroring aws_provider.go:
//   - DEDICATED / BYO: the ACK tofu run emitted a full `kubeconfig` sensitive output — write it verbatim.
//   - OUTPUT-FREE placement (namespace/vcluster, #1129): no tofu ran, so only the synthesized
//     `ack_cluster_name` key is present. Resolve the cluster BY NAME via the keyless RRSA-signing client
//     (name → ClusterId → DescribeClusterUserKubeconfig), which returns a complete, SHORT-LIVED user
//     kubeconfig (embedded x509 client cert — ACK has no exec-plugin bearer model), and write that.
func (p *alibabaProvider) ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error {
	// Dedicated / BYO: a ready-made kubeconfig output is written directly.
	if kubeconfig := alibabaOutputString(outputs, "kubeconfig"); kubeconfig != "" {
		fmt.Fprintf(stdout, "Writing ACK kubeconfig for cluster %s...\n", ExtractClusterName(outputs))
		return p.writeKubeconfig(kubeconfig, stdout)
	}

	// Output-free placement: resolve the existing cluster by name via the signing client.
	clusterName := ExtractClusterName(outputs)
	if clusterName == "" {
		return fmt.Errorf("no kubeconfig and no ACK cluster name in outputs")
	}
	region := resolveRegion("alibaba", config.Region)
	if region == "" {
		return fmt.Errorf("ack placement: no region on the config snapshot — cannot resolve cluster %q output-free", clusterName)
	}
	fmt.Fprintf(stdout, "Resolving ACK cluster %q (region %s) output-free via keyless RRSA...\n", clusterName, region)

	client, err := newAlibabaSigningClient(ctx, region)
	if err != nil {
		return fmt.Errorf("ack placement: build keyless signing client: %w", err)
	}
	clusterID, err := ResolveACKClusterID(ctx, client, region, clusterName)
	if err != nil {
		return fmt.Errorf("ack placement: resolve cluster id for %q: %w", clusterName, err)
	}
	kubeconfig, err := ResolveACKUserKubeconfig(ctx, client, region, clusterID)
	if err != nil {
		return fmt.Errorf("ack placement: fetch user kubeconfig for %q (%s): %w", clusterName, clusterID, err)
	}
	fmt.Fprintf(stdout, "Writing short-lived ACK kubeconfig for cluster %s (%s)...\n", clusterName, clusterID)
	return p.writeKubeconfig(kubeconfig, stdout)
}

// writeKubeconfig persists a kubeconfig to the per-worker HOME path (0600) and points KUBECONFIG at it.
func (p *alibabaProvider) writeKubeconfig(kubeconfig string, stdout io.Writer) error {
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

// alibabaOutputString reads a string OpenTofu output, tolerating both the `{"value": ...}`
// wrapper (from `tofu output -json`) and a bare string.
func alibabaOutputString(outputs map[string]interface{}, key string) string {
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

// buildMNSQueues maps each canvas queue onto one entry of the `mns_queues` tfvar; a queue's
// provider_config merges into its own entry.
func buildMNSQueues(queues []types.ProjectQueueConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, q := range queues {
		cfg := map[string]interface{}{}
		if q.VisibilityTimeout != nil {
			cfg["visibility_timeout"] = *q.VisibilityTimeout
		}
		if q.MessageRetention != nil {
			cfg["message_retention_period"] = *q.MessageRetention
		}
		mergeItemProviderConfig(cfg, q.ProviderConfig, "visibility_timeout", "message_retention_period")
		result[q.Name] = cfg
	}
	return result
}

// buildMNSTopics maps each canvas topic onto one entry of the `mns_topics` tfvar, subscriptions
// included; a topic's provider_config merges into its own entry.
func buildMNSTopics(topics []types.ProjectTopicConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, t := range topics {
		subs := []map[string]string{}
		for _, s := range t.Subscriptions {
			subs = append(subs, map[string]string{
				"protocol": string(s.Protocol),
				"endpoint": s.Endpoint,
			})
		}
		entry := map[string]interface{}{"subscriptions": subs}
		mergeItemProviderConfig(entry, t.ProviderConfig, "subscriptions")
		result[t.Name] = entry
	}
	return result
}

// buildOTSTables shapes the canvas's NoSQL tables into `ots_tables`.
//
// The key name is load-bearing and was wrong (#1836). This emitted a scalar `primary_key` plus a
// `primary_key_type`, while `modules/ots/main.tf` reads
// `try(each.value.primary_keys, [{ name = "id", type = "String" }])` — a LIST under a different
// name. `try` swallows the miss, so the plan was always clean and every Tablestore table in every
// Alibaba project was built with the module's fallback key `id`/`String` rather than the partition
// key the user chose. Nothing failed; the choice was simply discarded.
//
// So the emit is a list under the name the module actually reads. Tablestore's primary key is
// immutable, so correcting this REPLACES any table that was built with the wrong key — which is the
// cost of the table having been wrong, not a new hazard introduced here.
func buildOTSTables(tables []types.ProjectNosqlConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(tables))
	for _, t := range tables {
		entry := map[string]interface{}{
			"name": t.Name,
			"primary_keys": []map[string]interface{}{
				{
					"name": t.PartitionKey,
					"type": otsKeyType(string(t.PartitionKeyType)),
				},
			},
		}
		// `primary_key` / `primary_key_type` are the WRONG spellings this builder used to emit
		// (#1836); reserving them keeps a stale provider_config from re-emitting the pair the
		// module's `try` would once again swallow.
		mergeItemProviderConfig(entry, t.ProviderConfig, "name", "primary_keys", "primary_key", "primary_key_type")
		result = append(result, entry)
	}
	return result
}

// otsKeyType maps a cloud-neutral key type (S/N/B) to Tablestore's type names.
func otsKeyType(t string) string {
	switch t {
	case "N":
		return "Integer"
	case "B":
		return "Binary"
	default:
		return "String"
	}
}

// buildCRRepos collects the Container Registry repositories the template must create, keyed by the
// registry component's logical name — the same key the `cr_repository_urls` output is keyed by.
//
// It did not exist, and neither did the repositories: `modules/cr` created an
// `alicloud_cr_ee_instance` and an `alicloud_cr_ee_namespace` and stopped there (#1837). A namespace
// is not a place to push an image, so a native Alibaba registry produced a paid Enterprise Edition
// subscription and nothing usable. That absence is also why `registry:immutable_tags` could not be
// wired on Alibaba: `tag_immutability` is an argument on the repository, and there was no repository.
//
// Only NATIVE registry components produce a repository, and the switches travel per repository — the
// instance's own arguments are never touched by them. That matters more here than elsewhere: the CR EE
// instance is `payment_type = "Subscription"`, so a canvas switch landing on one of its arguments
// would put a monthly commitment behind a checkbox and, worse, could force its replacement.
// `vulnerability_scanning` (#1845) rides the same per-repository entry; on the template side it
// becomes a REPO-scoped `alicloud_cr_scan_rule` — a SIBLING resource, never an instance argument
// (`image_scanner`/`vpc_quota` on the instance are the #1933 traps: not ForceNew yet absent from
// the provider's Update function, so a change applies "cleanly" and does nothing).
func buildCRRepos(config *types.ProjectConfig) map[string]interface{} {
	out := map[string]interface{}{}
	for _, r := range config.ContainerRegistries {
		// A pluggable registry (connectors.slug) is not CR's to create.
		if r.Provider != "" && r.Provider != "native" {
			continue
		}
		if r.Name == "" {
			continue
		}
		// A nil switch is an older row or a hand-written snapshot. Read it as the SAFE setting
		// rather than as false, so an upgrade never turns a live repository's tags mutable.
		immutable := true
		if r.ImmutableTags != nil {
			immutable = *r.ImmutableTags
		}
		// The OPPOSITE default from ImmutableTags, and deliberately so (the GCP pair pins the
		// same asymmetry): nil means "leave the template default alone", and the template's
		// default here is NO scan rule — before #1845 the module created none, so an older
		// snapshot must keep planning none.
		scanning := r.VulnerabilityScanning != nil && *r.VulnerabilityScanning
		entry := map[string]interface{}{
			"summary":                "Container images for " + r.Name,
			"immutable_tags":         immutable,
			"vulnerability_scanning": scanning,
		}
		// The registry is an ITEM on Alibaba, as on GCP: the template declares no root `cr_*` knob
		// beyond the provision flag and this map, and — per the note above — the instance's own
		// arguments are never a place for a per-registry value to land.
		mergeItemProviderConfig(entry, r.ProviderConfig, "summary", "immutable_tags", "vulnerability_scanning")
		out[r.Name] = entry
	}
	return out
}

// ossSSEAlgorithm resolves the OSS server-side-encryption algorithm from the bucket's
// provider_config (encryption_algorithm), defaulting to AES256 when encryption is enabled.
// Mirrors s3SSEAlgorithm.
//
// AES256 (SSE-OSS) is the only safe default: Alibaba bills it as "None. Free of charge.", while
// SSE-KMS incurs a per-call KMS fee. A tenant who wants KMS asks for it explicitly and accepts the
// bill. "SM4" is deliberately NOT reachable by default even though the Terraform provider's own
// ValidateFunc accepts it — PutBucketEncryption documents only AES256/KMS and answers anything else
// with InvalidEncryptionAlgorithmError, so a provider-valid SM4 would plan clean and fail at apply.
// modules/oss/variables.tf refuses it fail-closed at plan time for the same reason.
func ossSSEAlgorithm(b types.ProjectStorageBucketConfig) string {
	if b.ProviderConfig != nil {
		if v, ok := b.ProviderConfig["encryption_algorithm"].(string); ok && v != "" {
			return v
		}
	}
	return "AES256"
}

// buildOSSBuckets renders the canvas's storage buckets into the `oss_buckets` tfvar.
//
// `name_suffix` (not `name`) is the cross-cloud spelling — GCP's cloud-storage module and AWS's s3
// module both take a suffix and compose the real name from the project's own prefix. This builder
// emitted `name_suffix` while modules/oss keyed on `b.name`, so EVERY Alibaba project carrying a
// bucket died at plan with "This object does not have an attribute named name" (#1834). That is
// fixed on the template side rather than here, which keeps the three clouds spelled alike — and the
// suffix is the honest name besides: OSS bucket names are globally unique across all of Alibaba
// Cloud, so a raw "assets" could never have been created even once the key names lined up.
func buildOSSBuckets(buckets []types.ProjectStorageBucketConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(buckets))
	for _, b := range buckets {
		acl := "private"
		if b.PublicAccess {
			acl = "public-read"
		}
		// BOTH POSITIONS ARE EMITTED, and that is the point. OSS applies NO default server-side
		// encryption to a new bucket — GetBucketEncryption answers 400 NoSuchServerSideEncryptionRule,
		// and PutBucket's x-oss-server-side-encryption header has no documented default on a page
		// where every other optional header states one. So unlike S3/GCS/Blob, leaving this switch
		// uncarried does not land on an encrypted bucket. It lands on unencrypted objects (#1814).
		//
		// Emitting the key ONLY in the `true` branch would be half a fix: the OFF position would
		// silently inherit whatever the template defaults to, which is exactly the shape that scores
		// green while the gap survives (#1829). "None" is OSS's own spelling for "no rule", and the
		// module turns it into an absent server_side_encryption_rule block.
		sseAlgorithm := "None"
		if b.EncryptionEnabled {
			sseAlgorithm = ossSSEAlgorithm(b)
		}
		entry := map[string]interface{}{
			"name_suffix":   b.Name,
			"acl":           acl,
			"versioning":    b.Versioning,
			"cors_origins":  b.CorsOrigins,
			"sse_algorithm": sseAlgorithm,
		}
		// `encryption_algorithm` is reserved because ossSSEAlgorithm consumes it under `sse_algorithm`.
		mergeItemProviderConfig(entry, b.ProviderConfig,
			"name_suffix", "acl", "versioning", "cors_origins", "sse_algorithm", "encryption_algorithm")
		result = append(result, entry)
	}
	return result
}

// buildAlibabaSecrets maps each NATIVELY provisioned secret onto one entry of the `custom_secrets`
// tfvar (KMS); a secret's provider_config merges into its own entry.
func buildAlibabaSecrets(secrets []types.ProjectSecretConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(secrets))
	for _, s := range secrets {
		if !secretProvisionedNatively(s.Provider) {
			continue // read via ESO from its pluggable/cross-account store, not created here
		}
		entry := map[string]interface{}{
			"name":          s.Name,
			"generate":      s.Generate,
			"length":        s.Length,
			"special_chars": s.SpecialChars,
		}
		mergeItemProviderConfig(entry, s.ProviderConfig, "name", "generate", "length", "special_chars")
		result = append(result, entry)
	}
	return result
}

var _ CloudProvider = (*alibabaProvider)(nil)

// alibabaSpotStrategy maps the cloud-indifferent node capacity type onto the ACK node pool's
// `spot_strategy` (template variable `ack_node_capacity_type`). "" for unset, or a value
// ValidateConfig has already refused.
func alibabaSpotStrategy(capacity types.NodeCapacityType, pc map[string]any) string {
	switch capacity {
	case types.NodeCapacityTypeSpot:
		if limits, ok := pc["ack_spot_price_limit"].([]any); ok && len(limits) > 0 {
			return "SpotWithPriceLimit"
		}
		return "SpotAsPriceGo"
	case types.NodeCapacityTypeOnDemand:
		return "NoSpot"
	}
	return ""
}

// The environment ActivateAlibabaOIDC sets (apps/runner/internal/agent/alibaba_credentials.go).
const (
	envAlibabaOIDCTokenFile   = "ALIBABA_CLOUD_OIDC_TOKEN_FILE"
	envAlibabaOIDCRoleARN     = "ALIBABA_CLOUD_ROLE_ARN"
	envAlibabaOIDCProviderARN = "ALIBABA_CLOUD_OIDC_PROVIDER_ARN"
)

// alibabaOIDCIdentity is the keyless identity a managed runner activated: the OIDC token file it keeps
// fresh and the two ARNs the provider's AssumeRoleWithOIDC names.
type alibabaOIDCIdentity struct {
	tokenFile, roleARN, providerARN string
}

// alibabaOIDCIdentityFromEnv reads the identity ActivateAlibabaOIDC set, for the template's three
// keyless-auth variables.
//
// The alicloud provider reads ALIBABA_CLOUD_OIDC_* only as the defaults of an assume_role_with_oidc
// block, so setting the environment alone authenticated nothing: ActivateAlibabaOIDC also clears the
// ALICLOUD_* keys, and a managed runner's tofu then had no credential source at all. The template
// declares that block only when alibaba_oidc_token_file is set (main.tf), because an unconditional
// block is a configuration error on a self-operated runner with ambient keys.
//
// All three or none: a partial identity would render a block the provider completes from whatever
// the environment holds, so it is reported as absent here and refused again by the template's
// validation.
func alibabaOIDCIdentityFromEnv(getenv func(string) string) (alibabaOIDCIdentity, bool) {
	id := alibabaOIDCIdentity{
		tokenFile:   getenv(envAlibabaOIDCTokenFile),
		roleARN:     getenv(envAlibabaOIDCRoleARN),
		providerARN: getenv(envAlibabaOIDCProviderARN),
	}
	if id.tokenFile == "" || id.roleARN == "" || id.providerARN == "" {
		return alibabaOIDCIdentity{}, false
	}
	return id, true
}
