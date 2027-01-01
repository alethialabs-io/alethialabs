// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"fmt"
	"io"
	"strings"

	coreaws "github.com/alethialabs-io/alethialabs/packages/core/cloud/aws"
	"github.com/alethialabs-io/alethialabs/packages/core/names"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/eks"
)

// DefaultAuroraPostgresVersion is the single source of truth for the Aurora PostgreSQL minor that
// every unversioned AWS path provisions on. Four copies of this value used to live apart — here, in
// the template's `rds_config` variable (BOTH its optional() and whole-object defaults), in the rds
// module, and in the e2e max-config table — and nothing coupled them.
//
// That cost a nightly: AWS WITHDREW plain 16.6 (only the unrelated "16.6-limitless" remains), so
// every full-bar aws apply died at the cluster with "Cannot find version 16.6 for aurora-postgresql".
// It surfaced only on the weekly full-bar run because the weekday floor provisions no data services.
//
// It is a FULL minor, not a bare major, even though the gcp and azure templates pin bare majors:
// AWS's own DescribeOrderableDBInstanceOptions rejects "16" with "Engine version is not a valid full
// version". 16.8 is the lowest still-offered plain 16.x, and the offered set is identical across
// us-east-1, eu-central-1, eu-west-1 and us-west-2 — one pin serves every region.
//
// Two guards keep it honest, and they catch different things:
//   - TestAuroraVersionCouplings (this package) fails when a .tf copy drifts from this constant.
//     Runs on every PR, needs no cloud.
//   - .github/workflows/catalog-drift.yml re-derives what AWS actually offers each month and files an
//     issue when a shipped version is withdrawn. Only that one can catch the next retirement.
const DefaultAuroraPostgresVersion = "16.8"

type awsProvider struct{}

func (p *awsProvider) Name() string { return "aws" }

func (p *awsProvider) RequiredCLIs() []string {
	// CLI-free: the runner mints the EKS token in-process (kube-token exec-plugin), so
	// aws-iam-authenticator is no longer required. Only cluster tooling remains.
	return []string{"kubectl", "helm"}
}

// ValidateConfig refuses an AWS project config the EKS templates cannot provision: the shared
// node-pool sizing invariants, the `eks_disk_size` floor the template declares, and the VPC-CIDR
// floor.
//
// The CIDR rule moves the refusal to the point of entry. #1936 landed the TEMPLATE-side gate
// (terraform_data.vpc_cidr_carvable_guard) which fails the plan closed, and that guard is correct —
// but it fires after the customer has saved, deployed and waited. Worse, the two bad shapes fail
// differently: a /24 dies inside cidrsubnet() naming no input at all, while a /19 PLANS CLEAN and
// yields /29 public subnets AWS rejects mid-apply, after resources exist (#1942).
func (p *awsProvider) ValidateConfig(config *types.ProjectConfig) error {
	if config == nil {
		return fmt.Errorf("ProjectConfig is required")
	}
	if err := validateServices(config); err != nil {
		return err
	}
	if err := validateCloudGates(config, "aws"); err != nil {
		return err
	}
	if err := validateSQSDeadLetterQueues(config); err != nil {
		return err
	}
	if err := validateSingleDataServices(config, "aws"); err != nil {
		return err
	}
	if err := validateByoDBReservedSecretNames(config); err != nil {
		return err
	}
	if err := validateNodeSizing(config); err != nil {
		return err
	}
	if err := validateInstanceTypes("aws", config); err != nil {
		return err
	}
	if err := validateCapacityType(config, ""); err != nil {
		return err
	}
	if err := validateNodeDiskSize(config, "eks_disk_size", awsNodeDiskFloorGB); err != nil {
		return err
	}
	return validateNetworkCIDR(config, "vpc_cidr", awsMaxNetworkPrefix)
}

func (p *awsProvider) ProviderTfvars(config *types.ProjectConfig) map[string]interface{} {
	enableKarpenter := false
	if v, ok := config.Cluster.ProviderConfig["enable_karpenter"]; ok {
		if b, ok := v.(bool); ok {
			enableKarpenter = b
		}
	}

	// The canvas's two DNS switches seed these; an explicitly-set provider_config key below still
	// overrides, so the documented escape hatch keeps working in both directions (#1810).
	//
	// `waf_enabled` drives the REGIONAL web ACL, not the CloudFront one: no template creates an
	// aws_cloudfront_* resource, so a CLOUDFRONT-scoped ACL could never be attached to anything.
	// cloudfront_waf stays reachable through provider_config for anyone fronting their own
	// distribution.
	cloudfrontWaf := false
	acmCert := config.DNS.ManagedCertificate
	appWaf := config.DNS.WafEnabled
	if v, ok := config.DNS.ProviderConfig["cloudfront_waf"]; ok {
		if b, ok := v.(bool); ok {
			cloudfrontWaf = b
		}
	}
	if v, ok := config.DNS.ProviderConfig["acm_certificate"]; ok {
		if b, ok := v.(bool); ok {
			acmCert = b
		}
	}
	if v, ok := config.DNS.ProviderConfig["application_waf"]; ok {
		if b, ok := v.(bool); ok {
			appWaf = b
		}
	}

	provisionVPC := config.Network.ProvisionNetwork
	if !provisionVPC && config.Network.NetworkID == "" {
		provisionVPC = true
	}

	ecrNames := buildECRNamesMap(config)

	tfvars := map[string]interface{}{
		"project_name":   names.ProjectResourceName(config.ProjectName, config.ResourceName),
		"region":         resolveRegion("aws", config.Region),
		"environment":    config.EnvironmentStage,
		"aws_account_id": config.CloudAccountID,

		// VPC
		"provision_vpc":           provisionVPC,
		"vpc_cidr":                orDefault(config.Network.CIDRBlock, "10.0.0.0/16"),
		"vpc_single_nat_gateway":  config.Network.SingleNatGateway,
		"vpc_allowed_cidr_blocks": ensureStringSlice(config.Network.AllowedCidrBlocks),

		// EKS
		"eks_cluster_version": ResolveK8sVersion("aws", config.Cluster.ClusterVersion),
		"enable_karpenter":    enableKarpenter,
		"eks_cluster_admins":  ensureSlice(config.Cluster.ClusterAdmins),

		// DNS / WAF
		"dns_hosted_zone": config.DNS.ZoneID,
		"dns_main_domain": config.DNS.DomainName,
		// Create the Route 53 zone in-template (parity with GCP/Azure) only when DNS is
		// enabled AND the caller did not bring an existing zone id.
		"cloud_dns_enabled":             config.DNS.Enabled && config.DNS.ZoneID == "",
		"acm_certificate_enable":        acmCert,
		"cloudfront_waf_enabled":        cloudfrontWaf,
		"application_waf_enabled":       appWaf,
		"waf_webacl_cloudwatch_enabled": false,
		"waf_sampled_requests_enabled":  false,
		"waf_logging_enabled":           false,
		"waf_log_retention_days":        90,

		// SQS/SNS
		"provision_sqs": len(config.Queues) > 0 || len(config.Topics) > 0,
		"sqs_queues":    buildSQSQueues(config.Queues, config.Topics),
		"sns_topics":    buildSNSTopics(config.Topics),

		// Cache defaults. The chosen ENGINE decides which module runs — the Caches block below
		// overrides both toggles. Defaulting Redis on keeps an engine-less config unchanged.
		"create_elasticache_redis":  len(config.Caches) > 0,
		"create_elasticache_valkey": false,
		"redis_cluster_size":        1,
		// THESE TWO WERE `false` AND WERE IGNORED. Both knobs were declared at the root and read by
		// no resource, so the aws/modules/redis defaults won — and both of those default TRUE. So
		// every cache provisioned to date runs cluster mode ON and streams to CloudWatch, while
		// this map has been politely asking for neither since it was written.
		//
		// The same change that wires them (#4320) therefore flips what a deployment DOES, not just
		// what it says. Left at `false`, the first apply after that wire lands would have turned
		// cluster mode off — an ElastiCache TOPOLOGY change, not an in-place update — and DESTROYED
		// `aws_cloudwatch_log_group.redis` (it sits under `count = var.cloudwatch_logs_enabled ? 1 :
		// 0`) along with every log event it retained, on every existing AWS deployment, with nobody
		// having asked for it. The firehose fallback is off by default too, so the cache would then
		// deliver no logs at all.
		//
		// So these now send what is ALREADY TRUE in the field. The knobs become real and opt-OUT
		// rather than silently-ignored-then-suddenly-destructive, and no existing deployment moves.
		// Maintainer decision, 2026-09-22: fix the console default, not the template — the template's
		// job is to honour its input, and its input was wrong.
		"redis_cluster_mode_enabled":       true,
		"redis_instance_type":              "cache.t3.micro",
		"redis_engine_version":             "7.1",
		"redis_family":                     "redis7",
		"redis_allowed_cidr_blocks":        []string{},
		"redis_allowed_security_group_ids": []string{},
		"redis_cloudwatch_logs_enabled":    true,

		// Secrets
		"custom_secrets": buildSecrets(config.Secrets),

		// DynamoDB
		"ddb_create":                     len(config.NosqlTables) > 0,
		"ddb_global_create":              hasGlobalTables(config.NosqlTables),
		"ddb_table_configuration":        buildDDBTables(config.NosqlTables, "standard"),
		"ddb_global_table_configuration": buildDDBTables(config.NosqlTables, "global"),

		// S3
		"s3_create":            len(config.StorageBuckets) > 0,
		"bucket_configuration": buildS3Buckets(config.StorageBuckets),

		// ECR (container registry). ecr_names_map drives the module's for_each — one repo per
		// native registry component + one per repo-sourced service (the W2 build destination).
		// It used to stay {} (only the boolean was emitted), so `local.ecr_input` resolved
		// empty and NOTHING was ever created even with provision_ecr=true.
		"provision_ecr": len(ecrNames) > 0,
		"ecr_names_map": ecrNames,
		// The two canvas switches, PER REPOSITORY and keyed like ecr_names_map. Both are attributes
		// of `aws_ecr_repository`, so two registry components with opposite answers stay opposite —
		// an earlier cut of this lane OR-aggregated them into the template's two scalars and quietly
		// overruled whichever component asked to be less safe.
		//
		// Called INLINE rather than through a local, like buildArtifactRegistryRepos on GCP: the
		// offer-parity carrier probe resolves which root tfvar a builder's nested keys belong to by
		// finding `"<root>": <builder>(`, and a variable in between makes `immutable_tags` resolve
		// to nothing — a working fix scoring as an unfixed gap. It is a pure function.
		"ecr_repo_settings": buildECRRepoSettings(config),
		// Left in place as the project-wide DEFAULTS the template falls back to for any repository
		// `ecr_repo_settings` does not name — including every snapshot written before it existed.
		"ecr_repository_image_tag_mutability": "IMMUTABLE",
		"ecr_repository_image_scan_on_push":   true,

		// RDS
		"create_rds": len(config.Databases) > 0,
	}

	// Per-service bucket identity (#10824): written ONLY when a service is bound to a bucket, so a
	// design with none renders byte-identical tfvars and plans no change.
	if bb := bucketBindingsTfvar(config); len(bb) > 0 {
		tfvars["bucket_bindings"] = bb
	}
	// Secret environment variables (#10684): the read grant of each service's own identity, written
	// ONLY when a service has a secret variable, so every other design's tfvars are unchanged.
	if sb := secretEnvBindingsTfvar(config, string(types.CloudProviderAws)); len(sb) > 0 {
		tfvars["secret_env_bindings"] = sb
	}

	if len(config.Databases) > 0 {
		db := config.Databases[0]
		scalingConfig := map[string]interface{}{"min_capacity": 0.5, "max_capacity": 4.0}
		if db.MinCapacity != nil {
			scalingConfig["min_capacity"] = *db.MinCapacity
		}
		if db.MaxCapacity != nil {
			scalingConfig["max_capacity"] = *db.MaxCapacity
		}
		tfvars["rds_scaling_config"] = scalingConfig
		engine, version := resolveDBEngine("aws", db)
		engine = orDefault(engine, "aurora-postgresql")
		version = orDefault(version, DefaultAuroraPostgresVersion)
		// Engine-aware composition (#1504). Everything below must follow the RESOLVED engine — the
		// template's defaults are all Aurora-PostgreSQL-shaped, so an aurora-mysql engine that only
		// set engine/version would get a Postgres parameter-group family, port 5432 and the
		// "postgresql" log export: a MySQL cluster that never comes up.
		defaultPort := 5432
		if awsIsMySQLEngine(engine) {
			defaultPort = 3306
		}
		rdsConfig := map[string]interface{}{
			"engine":         engine,
			"engine_version": version,
			"db_port":        derefIntOr(db.Port, defaultPort),
			"db_name":        db.Name,
		}
		// Omitted (not blanked) when underivable, so the template default stands and the
		// family-matches-engine check decides — never emit a family we can't justify.
		if family := awsAuroraFamily(engine, version); family != "" {
			rdsConfig["cluster_family"] = family
		}
		tfvars["rds_config"] = rdsConfig
		tfvars["rds_logs_exports"] = awsRDSLogExports(engine, db.ProviderConfig)
		if db.InstanceClass != "" {
			tfvars["rds_instance_type"] = db.InstanceClass
		}
		if db.BackupRetentionDays != nil {
			tfvars["rds_backup_retention_period"] = *db.BackupRetentionDays
		}
		if db.IamAuth != nil {
			tfvars["rds_iam_auth_enabled"] = *db.IamAuth
			// Keyless parity (#722): one iam_auth toggle drives BOTH the RDS engine flag and the app
			// IRSA role the keyless workload assumes (rds_iam_auth_irsa_arn) — otherwise enabling IAM
			// auth would produce a DB that accepts tokens but no identity able to mint one.
			tfvars["rds_iam_irsa"] = *db.IamAuth
		}
		// Generic passthrough for knobs with no typed field. `log_exports` is reserved because it is
		// consumed above under a different tfvar name; the two IAM-auth flags are reserved
		// UNCONDITIONALLY (not merely merge-if-absent) so keyless can never be switched on from
		// provider_config for a cell the canvas did not offer — db.IamAuth == nil leaves them unset,
		// and without this a passthrough key would sail past both #1508 and #1510.
		mergeProviderConfig(tfvars, db.ProviderConfig, awsRootReserved...)
	}

	if len(config.Caches) > 0 {
		cache := config.Caches[0]

		// The engine the user picked decides WHICH ElastiCache module runs. #1415 stopped a Valkey
		// version corrupting the Redis config and left the toggle wiring as an explicit follow-up;
		// this is that follow-up. Anything not explicitly Valkey stays Redis, so an engine-less
		// config (an older project, the CLI's minimal shape) builds exactly what it built before.
		valkey := cache.Engine == types.CacheEngineValkey
		tfvars["create_elasticache_valkey"] = valkey
		tfvars["create_elasticache_redis"] = !valkey

		if valkey {
			// Serverless: sized by usage limits, not a node type. MemoryGB is the cloud-indifferent
			// size the canvas collects and maps to the storage ceiling directly (both GB).
			//
			// NumCacheNodes / MultiAz have no serverless analogue — capacity and AZ spread are the
			// service's job — so they are deliberately NOT translated, rather than mapped onto
			// something that merely looks equivalent.
			if cache.MemoryGB > 0 {
				tfvars["valkey_data_storage_max"] = cache.MemoryGB
			}
			if cache.EngineVersion != "" {
				tfvars["valkey_engine_version"] = cache.EngineVersion
			}
		} else {
			tfvars["redis_instance_type"] = orDefault(
				resolveCacheNodeType("aws", cache),
				"cache.t3.medium",
			)
			if cache.EngineVersion != "" {
				tfvars["redis_engine_version"] = cache.EngineVersion
				// Keep the parameter-group FAMILY in lock-step with the version — ElastiCache rejects
				// a version whose major doesn't match `family` ("6.2" under "redis7"). Now that the
				// version is a real picker (#977) this is easy to trip. (#1415)
				if fam := awsRedisFamily(cache.EngineVersion); fam != "" {
					tfvars["redis_family"] = fam
				}
			}
			if cache.NumCacheNodes != nil {
				tfvars["redis_cluster_size"] = *cache.NumCacheNodes
			}
			if cache.MultiAz != nil {
				tfvars["redis_multi_az_enabled"] = *cache.MultiAz
			}
			// The template chain (variables.tf → locals.tf → elasticache.tf's
			// security group) was fully wired and this value was hardcoded empty
			// above — the canvas collected an allow-list and every deploy
			// provisioned the cache without it (#1981). Empty stays empty, so an
			// unset list builds exactly what it built before. Valkey (serverless)
			// is security-group-only — valkey.tf consumes no CIDR input — so the
			// list is deliberately not emitted on that engine.
			if len(cache.AllowedCidrBlocks) > 0 {
				tfvars["redis_allowed_cidr_blocks"] = cache.AllowedCidrBlocks
			}
		}
		// Generic passthrough — same contract as the database's above. The cache is a ROOT-level
		// component on every cloud (one instance, `redis_*`/`valkey_*` variables), so the merge is
		// into tfvars itself. Every key the two branches above emit is reserved UNCONDITIONALLY, not
		// merely protected by merge-if-absent: `redis_multi_az_enabled` is written only when the
		// typed field is set, and without the reservation a provider_config key would fill the gap
		// the canvas left on purpose — the same walk-around the IAM-auth reservation closes.
		mergeProviderConfig(tfvars, cache.ProviderConfig, awsRootReserved...)
	}

	// Container registries are ROOT-level on AWS: the template declares a dozen `ecr_*` variables
	// (encryption type, lifecycle policy, registry scanning, access ARNs) that apply to the ECR
	// module as a whole, so a registry's provider_config merges into tfvars rather than into its
	// `ecr_repo_settings` entry — that map's object type declares only the two canvas switches and
	// would drop anything else. Only NATIVE registries merge: a pluggable registry (connectors.slug)
	// is not ECR's to configure. Merge-if-absent means the first native registry that names a knob
	// wins, the same rule `config.Databases[0]` applies to the database.
	for _, r := range config.ContainerRegistries {
		if r.Provider != "" && r.Provider != "native" {
			continue
		}
		// The same name filter `buildECRNamesMap` and `buildECRRepoSettings` apply. A row whose
		// name normalises to nothing produces no entry in either map, so `provision_ecr` stays
		// false and the row owns no repository — but without this guard its provider_config would
		// still reconfigure the whole ECR module (encryption, lifecycle policy, scanning) for
		// repositories that OTHER registries and repo-sourced services created. Merge-if-absent
		// makes that worse rather than better: reached in slice order, a phantom row wins over a
		// real registry's answer.
		if r.Name == "" || ecrRepoBaseName(r.Name) == "" {
			continue
		}
		mergeProviderConfig(tfvars, r.ProviderConfig, awsRootReserved...)
	}

	if inst := resolveNodeTypes("aws", config.Cluster.InstanceTypes, config.Cluster.NodeSize); len(inst) > 0 {
		tfvars["eks_instance_types"] = inst
	}
	if config.Cluster.NodeMinSize > 0 {
		tfvars["eks_ng_min_size"] = config.Cluster.NodeMinSize
	}
	if config.Cluster.NodeMaxSize > 0 {
		tfvars["eks_ng_max_size"] = config.Cluster.NodeMaxSize
	}
	if config.Cluster.NodeDesiredSize > 0 {
		tfvars["eks_ng_desired_size"] = config.Cluster.NodeDesiredSize
	}
	if config.Cluster.NodeDiskSizeGB != nil {
		tfvars["eks_disk_size"] = *config.Cluster.NodeDiskSizeGB
	}
	// The node group's purchase option (#5266). Unset leaves the template default (ON_DEMAND);
	// clusters provisioned while that default was SPOT carry an explicit "spot" (pinned by migration),
	// so their node groups are not replaced by the default's change.
	if capacity := awsCapacityType(config.Cluster.CapacityType); capacity != "" {
		tfvars["eks_ng_capacity_type"] = capacity
	}

	// Generic passthrough: any provider_config key that names a template variable
	// flows through verbatim (e.g. eks_volume_iops, a CMEK key id, WAF rule list)
	// without a dedicated Go field. Reserved keys are consumed above under a
	// different tfvar name, so they aren't injected as undeclared duplicates.
	// B1.2: classification → resource tags (+ the always-on project-id/environment-id sweep
	// handles), AWS-styled (`alethia:...`). Set before mergeProviderConfig so a user's
	// provider_config can't shadow it. Consumed by the template's classification_tags var (B1.3).
	tfvars["classification_tags"] = classificationTags(config, awsTagStyle)

	mergeProviderConfig(tfvars, config.Cluster.ProviderConfig, awsRootReserved...)
	mergeProviderConfig(tfvars, config.DNS.ProviderConfig, awsRootReserved...)
	mergeProviderConfig(tfvars, config.Network.ProviderConfig, awsRootReserved...)

	// Per-binding database user passwords (docs/adr/byo-binding-db-users.md §2): one generated entry
	// per declared BYO database binding, while ALETHIA_BYO_DB_USERS_ENABLED is on. See byo_db_users.go.
	tfvars["custom_secrets"] = withByoDBUserSecrets(config, tfvars["custom_secrets"], byoDBSecretsAWS)

	return tfvars
}

// The `reserved` list at a merge call site names the keys THAT component's typed mapping owns —
// but every root-level merge writes the SAME flat tfvars map, so a list consulted only at its own
// site closes nothing. A cache's provider_config could set `rds_iam_auth_enabled` whenever the
// database's typed mapping had not, and a nosql table's could set `cloud_sql_iam_auth`. That turns
// keyless database auth on for a cloud × engine cell the canvas deliberately does not offer,
// walking around both the offer-parity guard (#1508) and the `visibleWhen` gate (#1510) — the exact
// walk-around the database's own reservation exists to close, reached from a neighbouring component
// instead. The same shape re-opens an offer withdrawn after measurement: the Azure cache SKU family
// (#1993, #2148), or `redis_multi_az_enabled`, which is written only when the canvas asked for it.
//
// So a root-level merge is passed its CLOUD'S UNION rather than its own component's list. The
// per-component slices stay named because they record who owns what; the union is DERIVED from
// them, so adding a key to one component closes it to every other in the same edit. A second gate
// written by hand would drift from the call sites it mirrors, and that drift stays invisible until
// a knob nobody expected reaches a plan.
//
// Item-level merges (`mergeItemProviderConfig`) are deliberately NOT unioned: they write into a
// per-item object — one queue in `sqs_queues`, one bucket in `bucket_configuration` — where one
// component's keys cannot reach another component at all.
var (
	awsDatabaseReserved = []string{"log_exports", "rds_iam_auth_enabled", "rds_iam_irsa"}
	awsCacheReserved    = []string{
		"create_elasticache_redis", "create_elasticache_valkey",
		"valkey_data_storage_max", "valkey_engine_version",
		"redis_instance_type", "redis_engine_version", "redis_family", "redis_cluster_size",
		"redis_cluster_mode_enabled", "redis_multi_az_enabled", "redis_allowed_cidr_blocks",
		"redis_allowed_security_group_ids", "redis_cloudwatch_logs_enabled",
	}
	awsRegistryReserved = []string{
		"provision_ecr", "ecr_names_map", "ecr_repo_settings",
		"ecr_repository_image_tag_mutability", "ecr_repository_image_scan_on_push",
	}
	awsClusterReserved = []string{"enable_karpenter"}
	awsDNSReserved     = []string{"cloudfront_waf", "acm_certificate", "application_waf"}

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
	awsTypedTfvars = []string{
		"acm_certificate_enable", "application_waf_enabled", "aws_account_id", "bucket_bindings", "bucket_configuration",
		"classification_tags", "cloud_dns_enabled", "cloudfront_waf_enabled",
		"create_elasticache_redis", "create_elasticache_valkey", "create_rds", "custom_secrets",
		"ddb_create", "ddb_global_create", "ddb_global_table_configuration", "ddb_table_configuration",
		"dns_hosted_zone", "dns_main_domain", "ecr_names_map", "ecr_repo_settings",
		"ecr_repository_image_scan_on_push", "ecr_repository_image_tag_mutability",
		"eks_cluster_admins", "eks_cluster_version", "eks_disk_size", "eks_instance_types",
		"eks_ng_capacity_type", "eks_ng_desired_size", "eks_ng_max_size", "eks_ng_min_size", "enable_karpenter", "environment",
		"project_name", "provision_ecr", "provision_sqs", "provision_vpc",
		"rds_backup_retention_period", "rds_config", "rds_iam_auth_enabled", "rds_iam_irsa",
		"rds_instance_type", "rds_logs_exports", "rds_scaling_config", "redis_allowed_cidr_blocks",
		"redis_allowed_security_group_ids", "redis_cloudwatch_logs_enabled",
		"redis_cluster_mode_enabled", "redis_cluster_size", "redis_engine_version", "redis_family",
		"redis_instance_type", "redis_multi_az_enabled", "region", "s3_create", "secret_env_bindings", "sns_topics",
		"sqs_queues", "valkey_data_storage_max", "valkey_engine_version", "vpc_allowed_cidr_blocks",
		"vpc_cidr", "vpc_single_nat_gateway", "waf_log_retention_days", "waf_logging_enabled",
		"waf_sampled_requests_enabled", "waf_webacl_cloudwatch_enabled",
	}

	awsRootReserved = unionReserved(awsTypedTfvars, awsDatabaseReserved, awsCacheReserved, awsRegistryReserved,
		awsClusterReserved, awsDNSReserved)
)

// unionReserved flattens the per-component reserved lists of ONE cloud into the set every
// root-level merge on that cloud is passed.
func unionReserved(lists ...[]string) []string {
	seen := make(map[string]bool, 32)
	out := make([]string, 0, 32)
	for _, l := range lists {
		for _, k := range l {
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
	}
	return out
}

// mergeProviderConfig copies template-variable overrides from a component's
// provider_config JSONB into the flat tfvars map, WITHOUT clobbering keys already
// set by the typed mappings (merge-if-absent). This is the generic "passthrough"
// that lets the UI drive any template variable by name without a dedicated Go field
// per knob. `reserved` lists provider_config keys the typed code already consumed
// under a different tfvar name, so they are skipped (no undeclared-var duplicates). A ROOT-level
// caller passes its cloud's union of those lists, never just its own, so no component's knobs can
// decide a variable another component owns; an item-level caller passes only its own.
func mergeProviderConfig(tfvars map[string]interface{}, pc map[string]any, reserved ...string) {
	if len(pc) == 0 {
		return
	}
	skip := make(map[string]bool, len(reserved))
	for _, r := range reserved {
		skip[r] = true
	}
	for k, v := range pc {
		if skip[k] {
			continue
		}
		if _, exists := tfvars[k]; !exists {
			tfvars[k] = v
		}
	}
}

// mergeItemProviderConfig is mergeProviderConfig for a component the template models as ONE ENTRY
// of a map(object)/list variable — a queue in `sqs_queues`, a bucket in `bucket_configuration`, a
// repository in `artifact_registry_repos` — rather than as root-level variables of its own. The
// contract is identical (merge-if-absent into the per-item object; `reserved` names the attributes
// the builder owns, whether emitted conditionally, consumed under another name, or withdrawn), and
// the body delegates. It exists as a separate name because the SHAPE is the fact a reader needs:
// apps/console/scripts/check-config-carriage.mjs attributes a `mergeProviderConfig` site to a kind
// by the root binding it merges into, and an item site merged under that name would be read as
// reaching root tfvars it never touches.
//
// What survives is the template's decision, exactly as it is for a root variable: a `map(any)` /
// `list(any)` item carries any attribute the caller names, while a typed `object({...})` item
// silently drops an attribute it does not declare (#1994 is the recorded case). Declared coverage
// is measured by check-offer-parity; this is only the plumbing.
func mergeItemProviderConfig(item map[string]interface{}, pc map[string]any, reserved ...string) {
	mergeProviderConfig(item, pc, reserved...)
}

func ensureSlice(s []interface{}) []interface{} {
	if s == nil {
		return []interface{}{}
	}
	return s
}

func orDefault(val, def string) string {
	if val != "" {
		return val
	}
	return def
}

// ddbCapacityMode translates the cloud-neutral capacity mode (on_demand /
// provisioned) to the DynamoDB-style value the IaC templates expect. Defaults to
// on-demand for empty/unknown input.
func ddbCapacityMode(mode string) string {
	if mode == "provisioned" {
		return "PROVISIONED"
	}
	return "PAY_PER_REQUEST"
}

// providerInt reads an int from a provider_config JSONB map (JSON numbers
// decode as float64). Returns false when absent or non-numeric.
func providerInt(cfg map[string]any, key string) (int, bool) {
	if cfg == nil {
		return 0, false
	}
	switch v := cfg[key].(type) {
	case float64:
		return int(v), true
	case int:
		return v, true
	}
	return 0, false
}

// awsRedisFamily derives the ElastiCache parameter-group family ("redis7", "redis6", …) from a Redis
// engine version, so a picked version and the `redis_family` var never disagree. Returns "" for an
// unparseable version, leaving the base default untouched. (#977)
func awsRedisFamily(version string) string {
	major, _, _ := strings.Cut(version, ".")
	if major == "" {
		return ""
	}
	return "redis" + major
}

// awsIsMySQLEngine reports whether a resolved AWS database engine is MySQL-family. Matches the
// catalog value ("aurora-mysql") as well as a legacy hand-set Engine ("mysql"), since resolveDBEngine
// passes the latter through untouched.
func awsIsMySQLEngine(engine string) bool {
	return strings.Contains(strings.ToLower(engine), "mysql")
}

// awsAuroraFamily derives the Aurora DB cluster parameter-group family from the resolved engine +
// version, so a picked engine and the `cluster_family` var can never disagree — the #1382-class trap
// where the canvas offers Aurora MySQL but the tfvars compose it onto the `aurora-postgresql16`
// default, mis-provisioning the cluster.
//
// The two engines name their families DIFFERENTLY, which is the whole reason this can't be one
// sprintf: AWS uses MAJOR.MINOR for Aurora MySQL ("aurora-mysql8.0", "aurora-mysql8.4") but MAJOR
// only for Aurora PostgreSQL ("aurora-postgresql16"). Verified against the AWS Aurora User Guide
// (custom-parameter-group tutorial: "For Parameter group family, choose aurora-mysql8.0").
//
// Returns "" when the version can't yield a valid family (e.g. a MySQL version with no minor), which
// leaves the template default in place. That is safe because the template's
// terraform_data.rds_engine_shape_guard precondition then BLOCKS the apply — a `check` block alone
// would only warn. Never guess a family: a wrong one provisions a cluster that cannot serve.
func awsAuroraFamily(engine, version string) string {
	major, rest, hasMinor := strings.Cut(version, ".")
	if major == "" {
		return ""
	}
	switch {
	case awsIsMySQLEngine(engine):
		minor, _, _ := strings.Cut(rest, ".")
		if !hasMinor || minor == "" {
			return ""
		}
		return "aurora-mysql" + major + "." + minor
	case strings.Contains(strings.ToLower(engine), "postgres"):
		return "aurora-postgresql" + major
	}
	return ""
}

// awsRDSLogExports returns the CloudWatch log-export set for the engine, honouring an explicit
// provider_config `log_exports` when the tenant set one. Aurora MySQL rejects "postgresql" (and vice
// versa), so the DEFAULT must follow the engine or `tofu apply` fails at the cluster.
//
// An explicit set is passed through verbatim, NOT sanitized against the engine: RDS-ENGINE-003
// (checks_data.tf) already blocks an engine-invalid set fail-closed at apply, naming the valid types,
// and silently dropping an entry would hide what the tenant actually asked for.
//
// `general` is absent from the MySQL default on purpose. The MySQL general log records every
// statement with its literal parameter values, so defaulting it on ships whatever the application put
// in a WHERE clause to the customer's CloudWatch, plus the ingest bill. `audit` covers the
// security-forensics case without the statement text; anyone who wants full query logging opts in.
func awsRDSLogExports(engine string, pc map[string]any) []string {
	if v, ok := providerStringSlice(pc, "log_exports"); ok {
		return v
	}
	if awsIsMySQLEngine(engine) {
		return []string{"audit", "error", "slowquery"}
	}
	return []string{"postgresql"}
}

// providerStringSlice reads a []string from a provider_config key. JSON round-trips arrays as
// []any of string, so both that and a native []string are accepted. An explicitly EMPTY list is a
// real choice ("export nothing") and is returned as such, distinct from an absent key.
func providerStringSlice(cfg map[string]any, key string) ([]string, bool) {
	if cfg == nil {
		return nil, false
	}
	switch v := cfg[key].(type) {
	case []string:
		return v, true
	case []any:
		out := make([]string, 0, len(v))
		for _, e := range v {
			s, ok := e.(string)
			if !ok {
				return nil, false // a non-string entry makes the whole list untrustworthy
			}
			out = append(out, s)
		}
		return out, true
	}
	return nil, false
}

// s3SSEAlgorithm resolves the S3 server-side-encryption algorithm from the
// bucket's provider_config (encryption_algorithm), defaulting to AES256 when
// encryption is enabled.
func s3SSEAlgorithm(b types.ProjectStorageBucketConfig) string {
	if b.ProviderConfig != nil {
		if v, ok := b.ProviderConfig["encryption_algorithm"].(string); ok && v != "" {
			return v
		}
	}
	return "AES256"
}

func derefIntOr(p *int, def int) int {
	if p != nil {
		return *p
	}
	return def
}

// derefBoolOr resolves an optional canvas switch to a concrete value. An unset switch is the OFF
// position, not "leave the key out": a tri-state that sometimes omits a key produces a tfvars shape
// that differs between two projects with the same visible configuration, and a template argument
// then falls back to a default nobody chose.
func derefBoolOr(p *bool, def bool) bool {
	if p != nil {
		return *p
	}
	return def
}

// buildSQSQueues maps each canvas queue onto one entry of the `sqs_queues` tfvar.
//
// Ordered delivery is SQS FIFO, and FIFO is not one argument: `fifo_queue` decides it, the queue's
// name must then end in `.fifo`, and the queue's dead-letter queue must be FIFO too (AWS rejects a
// standard DLQ on a FIFO queue). The template owns the name and the DLQ, so what is carried here is
// the decision — `fifo_queue` — plus `content_based_deduplication`, without which every SendMessage
// to a FIFO queue must carry its own MessageDeduplicationId or fail.
//
// `content_based_deduplication` follows `fifo_queue` rather than standing on its own switch: SQS
// refuses it on a standard queue, so the two can never be set independently from one canvas
// boolean.
//
// The dead-letter queue is carried from the queue's own settings (aws_queue_dlq.go): `dlq_enable` is
// written on every entry (off unless the queue asks for it), and `dlq_max_receive_count` only when the
// queue sets a valid one, so the template's default of 10 applies otherwise.
func buildSQSQueues(queues []types.ProjectQueueConfig, topics []types.ProjectTopicConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, q := range queues {
		ordered := derefBoolOr(q.Ordered, false)
		cfg := map[string]interface{}{
			"fifo_queue":                  ordered,
			"content_based_deduplication": ordered,
			"dlq_enable":                  sqsDLQEnabled(q),
		}
		if n, ok := sqsDLQMaxReceiveCount(q); ok {
			cfg["dlq_max_receive_count"] = n
		}
		if q.VisibilityTimeout != nil {
			cfg["visibility_timeout_seconds"] = *q.VisibilityTimeout
		}
		if q.MessageRetention != nil {
			cfg["message_retention_seconds"] = *q.MessageRetention
		}
		if d, ok := providerInt(q.ProviderConfig, "delay_seconds"); ok {
			cfg["delay_seconds"] = d
		}
		// `delay_seconds` and the two dead-letter keys are reserved even though they are consumed just
		// above: each reader refuses a malformed value, and without the reservation that refused value
		// would be re-injected raw.
		mergeItemProviderConfig(cfg, q.ProviderConfig,
			"fifo_queue", "content_based_deduplication", "dlq_enable", "dlq_max_receive_count",
			"visibility_timeout_seconds", "message_retention_seconds", "delay_seconds")
		result[q.Name] = cfg
	}
	return result
}

// buildSNSTopics maps each canvas topic onto one entry of the `sns_topics` tfvar, subscriptions
// included; a topic's provider_config merges into its own entry.
func buildSNSTopics(topics []types.ProjectTopicConfig) map[string]interface{} {
	result := make(map[string]interface{})
	for _, t := range topics {
		subs := []map[string]string{}
		for _, s := range t.Subscriptions {
			subs = append(subs, map[string]string{
				"protocol": string(s.Protocol),
				"endpoint": s.Endpoint,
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

func (p *awsProvider) ConfigureKubeconfig(ctx context.Context, config *types.ProjectConfig, outputs map[string]interface{}, stdout io.Writer) error {
	// BYO-IaC: if the module emitted a ready-made generic `kubeconfig` output, write it
	// directly. This supports a self-managed / non-EKS cluster on AWS whose name EKS does
	// not own — DescribeCluster below would 404 for it. Managed EKS emits no `kubeconfig`
	// output and so falls through to the DescribeCluster path unchanged.
	if kc := extractOutputString(outputs, "kubeconfig"); kc != "" {
		fmt.Fprintf(stdout, "Writing BYO kubeconfig from tofu outputs...\n")
		return writeRawKubeconfig(kc, stdout)
	}

	clusterName := ExtractClusterName(outputs)
	if clusterName == "" {
		return fmt.Errorf("no EKS cluster name in outputs")
	}
	fmt.Fprintf(stdout, "Configuring kubeconfig for EKS cluster %s...\n", clusterName)

	cfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(config.Region))
	if err != nil {
		return fmt.Errorf("failed to load AWS config: %w", err)
	}
	// Safely resolve endpoint/CA/ARN — ErrClusterNotReady (not a nil-deref panic) when the cluster
	// isn't ACTIVE yet, e.g. kubeconfig requested moments after provisioning.
	conn, err := coreaws.ResolveEKSClusterConn(ctx, eks.NewFromConfig(cfg), clusterName)
	if err != nil {
		return err
	}
	// CLI-free: the kubeconfig authenticates via the runner's own `kube-token` exec-plugin
	// (in-process presigned STS token, x-k8s-aws-id bound to this cluster) instead of the
	// aws-iam-authenticator binary. Endpoint + CA come from DescribeCluster.
	return writeExecKubeconfig(
		conn.ARN,
		conn.Endpoint,
		conn.CAData,
		[]string{"kube-token", "--provider", "aws", "--cluster", clusterName, "--region", config.Region},
		stdout,
	)
}

// buildECRNamesMap collects the ECR repositories the template must create, keyed by the
// component's logical name — the SAME key the `ecr_repository_urls_map` output uses, so
// BUILD (#588) and the manifest renderer (#589) can look up a service's push destination
// by its service name. One entry per native container-registry component + one per
// repo-sourced service (the W2 build destination). Values are repo base names; the ecr
// module prefixes them with "<project_name>-".
func buildECRNamesMap(config *types.ProjectConfig) map[string]string {
	out := map[string]string{}
	for _, r := range config.ContainerRegistries {
		// Pluggable non-native registries (connectors.slug) are not ECR's to create.
		if r.Provider != "" && r.Provider != "native" {
			continue
		}
		if base := ecrRepoBaseName(r.Name); base != "" {
			out[r.Name] = base
		}
	}
	for _, s := range config.Services {
		if s.Source.Kind != "repo" {
			continue
		}
		if base := ecrRepoBaseName(s.Name); base != "" {
			out[s.Name] = base
		}
	}
	return out
}

// buildECRRepoSettings answers the canvas's two registry switches PER repository, keyed by the same
// logical name buildECRNamesMap keys by — so `ecr_repo_settings["api"]` and `ecr_names_map["api"]`
// describe one repository, and the template resolves them together in `local.ecr_input`.
//
// Only NATIVE registry components get an entry. A pluggable registry is somebody else's to
// configure, and a repo-sourced SERVICE gets a repository from buildECRNamesMap but no entry here
// on purpose: a service has no registry switches to answer, and inventing an answer would mean
// picking which registry component's settings it inherits. It falls back to the project-wide
// defaults instead, which is what it got before this existed.
//
// A nil switch is an older row or a hand-written snapshot, and reads as the SAFE setting — the one
// the template would have built anyway. Nothing here can downgrade a live repository: a project
// that emits no entry at all keeps `IMMUTABLE` / scan-on-push, and `image_tag_mutability` going
// MUTABLE cannot be undone for images already pushed under it.
func buildECRRepoSettings(config *types.ProjectConfig) map[string]interface{} {
	out := map[string]interface{}{}
	for _, r := range config.ContainerRegistries {
		if r.Provider != "" && r.Provider != "native" {
			continue
		}
		if r.Name == "" || ecrRepoBaseName(r.Name) == "" {
			continue
		}
		out[r.Name] = map[string]interface{}{
			"immutable_tags":         r.ImmutableTags == nil || *r.ImmutableTags,
			"vulnerability_scanning": r.VulnerabilityScanning == nil || *r.VulnerabilityScanning,
		}
	}
	return out
}

// ecrRepoBaseName normalizes a component name into a valid ECR repository base name
// (lowercase alphanumerics with single "-" separators) — deterministic, so re-planning a
// project always addresses the same repository.
func ecrRepoBaseName(name string) string {
	var b strings.Builder
	pendingSep := false
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			if pendingSep && b.Len() > 0 {
				b.WriteByte('-')
			}
			b.WriteRune(r)
			pendingSep = false
		default:
			// Any separator/invalid run collapses to one "-" (never leading/trailing).
			pendingSep = true
		}
	}
	return b.String()
}

// buildSecrets maps each NATIVELY provisioned secret onto one entry of the `custom_secrets` tfvar —
// a generated one by length/charset, a manual one by the `manual` flag; a secret's provider_config
// merges into its own entry.
func buildSecrets(secrets []types.ProjectSecretConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(secrets))
	for _, s := range secrets {
		if !secretProvisionedNatively(s.Provider) {
			continue // read via ESO from its pluggable/cross-account store, not created here
		}
		entry := map[string]interface{}{
			"secret_name": s.Name,
		}
		if s.Generate {
			entry["length"] = s.Length
			entry["special"] = s.SpecialChars
		} else {
			entry["manual"] = true
		}
		// `length`/`special`/`manual` are reserved on BOTH branches: each is written only on one
		// side of the switch, and a provider_config key must not fill the side the switch left empty.
		mergeItemProviderConfig(entry, s.ProviderConfig, "secret_name", "length", "special", "manual")
		result = append(result, entry)
	}
	return result
}

func hasGlobalTables(tables []types.ProjectNosqlConfig) bool {
	for _, t := range tables {
		if t.TableType == "global" {
			return true
		}
	}
	return false
}

// buildDDBTables maps the canvas's NoSQL tables of ONE table type (standard | global) onto the
// matching `ddb_*_table_configuration` list; a table's provider_config merges into its own entry.
func buildDDBTables(tables []types.ProjectNosqlConfig, tableType string) []map[string]interface{} {
	result := []map[string]interface{}{}
	for _, t := range tables {
		if string(t.TableType) != tableType {
			continue
		}
		entry := map[string]interface{}{
			"table_name_suffix":             t.Name,
			"hash_key":                      t.PartitionKey,
			"hash_key_type":                 orDefault(string(t.PartitionKeyType), "S"),
			"range_key":                     t.SortKey,
			"range_key_type":                orDefault(string(t.SortKeyType), "S"),
			"billing_mode":                  ddbCapacityMode(string(t.CapacityMode)),
			"enable_point_in_time_recovery": t.PointInTimeRecovery,
		}
		// The regions the canvas collected for a global table. The template's
		// object type takes `replicas = optional(list(string), [])` and the
		// dynamodb module consumes it — this entry was the only missing hop, so
		// a global table was built with the default replica set instead of the
		// chosen one (#1982). Only a global table has replicas; unset renders
		// the same empty default as before.
		//
		// `table_type = "global"` travels with the replicas. The root's object type defaults
		// table_type to "regional", and modules/dynamodb refuses replicas on a regional table, so
		// replicas without the marker made every replicated table unplannable. The module holds
		// table_type == "global" exactly when replicas is non-empty, so the two are set together;
		// a global table with no regions chosen keeps the entry it always had.
		if tableType == "global" && len(t.GlobalReplicas) > 0 {
			entry["replicas"] = t.GlobalReplicas
			entry["table_type"] = "global"
		}
		// `replicas` and `table_type` are reserved on both table types: a regional table must never
		// carry either, and a global table's come from the canvas's region picker, not from a
		// hand-typed key.
		mergeItemProviderConfig(entry, t.ProviderConfig,
			"table_name_suffix", "hash_key", "hash_key_type", "range_key", "range_key_type",
			"billing_mode", "enable_point_in_time_recovery", "replicas", "table_type")
		result = append(result, entry)
	}
	return result
}

// buildS3Buckets maps each canvas bucket onto one entry of the `bucket_configuration` tfvar —
// public-access block, versioning, SSE and CORS; a bucket's provider_config merges into its own
// entry. `encryption_algorithm` is reserved because s3SSEAlgorithm consumes it under `sse_algorithm`.
func buildS3Buckets(buckets []types.ProjectStorageBucketConfig) []map[string]interface{} {
	result := make([]map[string]interface{}, 0, len(buckets))
	for _, b := range buckets {
		blockPublic := !b.PublicAccess
		cors := []map[string]interface{}{}
		if len(b.CorsOrigins) > 0 {
			cors = append(cors, map[string]interface{}{
				"allowed_headers": []string{"*"},
				"allowed_methods": []string{"GET", "PUT", "POST"},
				"allowed_origins": b.CorsOrigins,
				"expose_headers":  []string{},
				"max_age_seconds": 3600,
			})
		}
		entry := map[string]interface{}{
			"bucket_name_suffix":      b.Name,
			"acl_type":                "private",
			"create_s3_user":          false,
			"versioning_enabled":      b.Versioning,
			"sse_algorithm":           s3SSEAlgorithm(b),
			"store_access_key_in_ssm": false,
			"block_public_acls":       blockPublic,
			"block_public_policy":     blockPublic,
			"ignore_public_acls":      blockPublic,
			"restrict_public_buckets": blockPublic,
			"cors_configuration":      cors,
		}
		mergeItemProviderConfig(entry, b.ProviderConfig,
			"bucket_name_suffix", "acl_type", "create_s3_user", "versioning_enabled",
			"sse_algorithm", "encryption_algorithm", "store_access_key_in_ssm",
			"block_public_acls", "block_public_policy", "ignore_public_acls",
			"restrict_public_buckets", "cors_configuration")
		result = append(result, entry)
	}
	return result
}

var _ CloudProvider = (*awsProvider)(nil)

// awsCapacityType maps the cloud-indifferent node capacity type onto the EKS managed node group's
// spelling. "" (unset, or a value ValidateConfig has already refused) leaves the template default.
func awsCapacityType(capacity types.NodeCapacityType) string {
	switch capacity {
	case types.NodeCapacityTypeSpot:
		return "SPOT"
	case types.NodeCapacityTypeOnDemand:
		return "ON_DEMAND"
	}
	return ""
}
