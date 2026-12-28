# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Root outputs: everything the runner and the console read after an apply. The runner harvests every
# root output into jobs.execution_metadata, so none of them may carry a secret value.
#
# Every cluster output below is guarded on the MODULE INSTANCE, never on a copy of its count
# predicate. The count is `var.provision_eks` today, and restating it here would be correct today
# and silently wrong the day the predicate grows a second term — the exact drift that made
# `provision_artifact_registry` diverge from its module on GCP (see gcp/outputs.tf). Until #1772
# these eight indexed [0] with NO guard at all, so `provision_eks = false` could not even PLAN:
#   Invalid index … module.eks is empty tuple.
#
# The guard is `try(module.eks[0].<out>, null) != null ? …`, not the `length(module.eks) > 0` these
# carried between #1772 and #3509. `length()` fixed the same crash but reads the module as a WHOLE,
# and that coarser edge closes dependency cycles elsewhere in this template — aws/rds.tf measured
# it, and its comment is where the whole rule is argued. Neither shape can drift from the count the
# way a duplicated predicate can; only one of them is safe in every position, so only one is used.
#
# `-refresh-only` is the second reason and the one that closed #3351: the count predicate can be
# TRUE while the module has no instance IN STATE, and no copy of the predicate can tell.

# Network: the VPC, its availability zones and the private subnets the cluster runs in.

output "vpc_id" {
  description = "VPC id: the managed VPC when provision_vpc is on, else the existing vpc_id."
  value       = try(module.common_vpc[0].vpc_id, null) != null ? module.common_vpc[0].vpc_id : var.vpc_id
}

# AZ outputs are the greenfield subnet AZs (local.azs = region+a/b/c). On brownfield (provision_vpc
# = false) the cluster attaches to the user's existing subnets, which may live in OTHER AZs — so
# emitting the hardcoded region+a/b/c would LIE (#1352). We gate on provision_vpc and emit null
# there rather than a wrong AZ; the real per-subnet AZ is surfaced from cloud inventory in the UI,
# not computed here (data.aws_availability_zones is unknown at plan under assume-role — #551).
output "az1" {
  description = "First availability zone of the managed VPC. Null on an existing VPC."
  value       = var.provision_vpc ? local.azs[0] : null
}

output "az2" {
  description = "Second availability zone of the managed VPC. Null on an existing VPC."
  value       = var.provision_vpc ? local.azs[1] : null
}

output "az3" {
  description = "Third availability zone of the managed VPC. Null on an existing VPC."
  value       = var.provision_vpc ? local.azs[2] : null
}

output "subnet1" {
  description = "First private subnet id: the managed VPC's, else the first of vpc_private_subnet_ids."
  value       = try(module.common_vpc[0].private_subnets, null) != null ? module.common_vpc[0].private_subnets[0] : try(var.vpc_private_subnet_ids[0], null)
}

output "subnet2" {
  description = "Second private subnet id: the managed VPC's, else the second of vpc_private_subnet_ids."
  value       = try(module.common_vpc[0].private_subnets, null) != null ? module.common_vpc[0].private_subnets[1] : try(var.vpc_private_subnet_ids[1], null)
}

output "subnet3" {
  description = "Third private subnet id: the managed VPC's, else the third of vpc_private_subnet_ids."
  value       = try(module.common_vpc[0].private_subnets, null) != null ? module.common_vpc[0].private_subnets[2] : try(var.vpc_private_subnet_ids[2], null)
}

# Cluster: the EKS cluster, its node role and security group, and the IRSA roles modules/eks owns.

output "eks_cluster_arn" {
  description = "EKS cluster ARN. Null without a cluster."
  value       = try(module.eks[0].eks_cluster_arn, null) != null ? module.eks[0].eks_cluster_arn : null
}

output "eks_cluster_name" {
  description = "EKS cluster name. Null without a cluster."
  value       = try(module.eks[0].eks_cluster_id, null) != null ? module.eks[0].eks_cluster_id : null
}

output "eks_cluster_endpoint" {
  description = "EKS API server endpoint. Null without a cluster."
  value       = try(module.eks[0].eks_cluster_endpoint, null) != null ? module.eks[0].eks_cluster_endpoint : null
}

output "node_iam_role_name" {
  description = "Name of the IAM role the cluster's nodes run as. Null without a cluster."
  value       = try(module.eks[0].node_iam_role_name, null) != null ? module.eks[0].node_iam_role_name : null
}

output "node_security_group" {
  description = "Id of the security group shared by the cluster's nodes. Null without a cluster."
  value       = try(module.eks[0].node_security_group_id, null) != null ? module.eks[0].node_security_group_id : null
}

output "eks_irsa_external_dns_arn" {
  description = "IRSA role ARN for external-dns. Null without a cluster."
  value       = try(module.eks[0].eks_irsa_external_dns_arn, null) != null ? module.eks[0].eks_irsa_external_dns_arn : null
}

output "eks_irsa_alb_controller_arn" {
  description = "IRSA role ARN for the AWS load balancer controller. Null without a cluster."
  value       = try(module.eks[0].eks_irsa_alb_controller_arn, null) != null ? module.eks[0].eks_irsa_alb_controller_arn : null
}

output "eks_irsa_external_secrets_arn" {
  description = "IRSA role ARN for the external-secrets operator (gates the AWS ClusterSecretStore render)"
  value       = try(module.eks[0].eks_irsa_external_secrets_arn, null) != null ? module.eks[0].eks_irsa_external_secrets_arn : null
}

# DNS: the hosted zone records are written into.

output "route53_zone_id" {
  description = "The Route 53 hosted zone id (created in-template when cloud_dns_enabled, else the existing dns_hosted_zone)."
  value       = try(module.route53[0].zone_id, null) != null ? module.route53[0].zone_id : var.dns_hosted_zone
}

output "route53_name_servers" {
  description = "Authoritative name servers for the created zone (delegate these at the registrar); empty when using an existing zone."
  value       = try(module.route53[0].name_servers, null) != null ? module.route53[0].name_servers : []
}

# Database: the Aurora cluster, its credential secrets and the keyless app identity.

output "rds_cluster_endpoint" {
  description = "Writer endpoint of the Aurora cluster. Null without a database."
  value       = try(module.rds_maindb[0].rds_cluster_endpoint, null) != null ? module.rds_maindb[0].rds_cluster_endpoint : null
}

output "rds_master_credentials_secret_arn" {
  description = "ARN of the Secrets Manager secret holding the master credentials. Null without a database."
  value       = try(module.rds_maindb[0].rds_master_credentials_secret_arn, null) != null ? module.rds_maindb[0].rds_master_credentials_secret_arn : null
}

output "rds_master_credentials_secret_name" {
  description = "Name of the Secrets Manager secret holding the master credentials. Null without a database."
  value       = try(module.rds_maindb[0].rds_master_credentials_secret_name, null) != null ? module.rds_maindb[0].rds_master_credentials_secret_name : null
}

output "rds_extra_credentials_secret_arn" {
  description = "ARN of the Secrets Manager secret holding the extra database user's credentials. Null without a database."
  value       = try(module.rds_maindb[0].rds_extra_credentials_secret_arn, null) != null ? module.rds_maindb[0].rds_extra_credentials_secret_arn : null
}

output "rds_extra_credentials_secret_name" {
  description = "Name of the Secrets Manager secret holding the extra database user's credentials. Null without a database."
  value       = try(module.rds_maindb[0].rds_extra_credentials_secret_name, null) != null ? module.rds_maindb[0].rds_extra_credentials_secret_name : null
}

output "rds_cluster_identifier" {
  description = "Identifier (name) of the Aurora cluster. Null without a database."
  value       = try(module.rds_maindb[0].rds_cluster_identifier, null) != null ? module.rds_maindb[0].rds_cluster_identifier : null
}

output "rds_cluster_arn" {
  description = "ARN of the Aurora cluster. Null without a database."
  value       = try(module.rds_maindb[0].rds_cluster_arn, null) != null ? module.rds_maindb[0].rds_cluster_arn : null
}

# Keyless RDS IAM auth (#1504): the cluster resource id (cluster-XXXX) that scopes the app's
# rds-db:connect ARN to THIS cluster instead of the current dbuser:*/alethia_app wildcard (#1509).
output "rds_cluster_resource_id" {
  description = "The RDS Cluster resource id (cluster-XXXX) — scopes the keyless rds-db:connect ARN"
  value       = try(module.rds_maindb[0].rds_cluster_resource_id, null) != null ? module.rds_maindb[0].rds_cluster_resource_id : null
}

output "rds_credentials_kms_key_arn" {
  description = "ARN of the KMS key that encrypts the database credential secrets. Null without a database."
  value       = try(module.rds_maindb[0].rds_credentials_kms_key_arn, null) != null ? module.rds_maindb[0].rds_credentials_kms_key_arn : null
}

# Keyless bootstrap (#722 R5): the initial database name — the bootstrap Job's admin connection target
# (PGDATABASE) and the object in its `GRANT CONNECT ON DATABASE` for the app's least-priv role.
output "rds_database_name" {
  description = "Initial RDS database name (the keyless bootstrap Job's admin connection target, #722)"
  value       = var.create_rds ? var.rds_config.db_name : null
}

output "rds_iam_auth_irsa_arn" {
  description = "IRSA role ARN of the keyless app ServiceAccount that connects to the database with RDS IAM auth. Null unless rds_iam_irsa is on."
  value       = try(module.rds_iam_auth[0].iam_role_arn, null) != null ? module.rds_iam_auth[0].iam_role_arn : null
}

output "irsa_rds_role_arn" {
  description = "Same value as rds_iam_auth_irsa_arn."
  value       = try(module.rds_iam_auth[0].iam_role_arn, null) != null ? module.rds_iam_auth[0].iam_role_arn : null
}

# Keyless DB auth (#722): the region the RDS auth-token refresher signs tokens for.
output "aws_region" {
  description = "AWS region (used by the keyless RDS auth-token refresher sidecar)"
  value       = var.region
}

# Certificate: the wildcard ACM certificate.

output "acm_certificate_arn" {
  description = "Wildcard ACM certificate ARN for the configured domain"
  value       = try(module.acm[0].acm_certificate_arn, null) != null ? module.acm[0].acm_certificate_arn : null
}

# WAF: the regional web ACL only.

# Read by the runner (argocd.InfraFacts.WAFWebACLArn) and attached to the ArgoCD ALB ingress via the
# alb.ingress.kubernetes.io/wafv2-acl-arn annotation. REGIONAL scope, which is the only scope an ALB
# can associate with — the CloudFront-scoped ACL next door is deliberately not exported here.
output "waf_webacl_arn" {
  description = "Regional WAFv2 web ACL ARN for the application WAF — the ALB ingress associates with it"
  value       = var.application_waf_enabled ? module.wafv2_application.webacl_arn : null
}

# Registry: the project's ECR repositories and the in-cluster build identity.

output "ecr_repository_names" {
  description = "Names of the ECR repositories the template created."
  value       = module.ecr.repository_names
}

output "ecr_repository_urls_map" {
  description = "Repository URLs keyed by the component's logical name (registry / service name) — the W2 BUILD job and the manifest renderer resolve each service's push destination here"
  value       = module.ecr.repository_urls_map
}

output "ecr_build_role_arn" {
  description = "IRSA role ARN the in-cluster build ServiceAccount assumes to push images (W2 kaniko builds)"
  value       = try(module.irsa_ecr_build[0].iam_role_arn, null) != null ? module.irsa_ecr_build[0].iam_role_arn : null
}

output "ecr_build_service_account" {
  description = "The namespace:serviceaccount the build IRSA role trusts — the kaniko Job renderer must schedule builds under exactly this identity"
  # Guarded on the ROLE, not on provision_ecr: the pair must resolve together. Naming an identity the
  # renderer would schedule builds under while ecr_build_role_arn is null hands it a ServiceAccount
  # that can push nothing (#1772 — the role now also requires provision_eks).
  #
  # `length()` and not the instance probe every other module reference in this file now uses (#3509):
  # this value is a LOCAL, so there is no module output to probe. A pure existence test is the only
  # shape that expresses "does the role exist", and the whole-module edge it costs cannot cycle from
  # a root output, which is a graph leaf.
  value = length(module.irsa_ecr_build) > 0 ? "${local.ecr_build_namespace}:${local.ecr_build_service_account}" : null
}

# Cache: ElastiCache — Redis (replication group) or Valkey (serverless)
#
# ONE pair of output names for both engines, because the consumer is engine-blind: `endpointOutputKey`
# (packages/core/manifests/generate.go) maps cloud+kind to a single output name, so a service bound to
# "the cache" reads `redis_primary_endpoint_address` whichever engine backs it. Naming the Valkey
# endpoint separately would force every consumer to learn the engine, and one that forgot would
# silently resolve to null — the exact failure this lane exists to remove.
#
# The two toggles are mutually exclusive (the provider derives both from the one chosen engine), so
# at most one side is non-null.

output "redis_reader_endpoint_address" {
  description = "Read-only cache endpoint, when the provisioned engine exposes one"
  value = try(coalesce(
    try(module.elasticache[0].redis_reader_endpoint_address, null) != null ? module.elasticache[0].redis_reader_endpoint_address : null,
    try(module.valey[0].valkey_reader_endpoint_address, null) != null ? module.valey[0].valkey_reader_endpoint_address : null,
  ), null)
}

output "redis_primary_endpoint_address" {
  description = "Primary cache endpoint — Redis replication group or serverless Valkey, whichever was provisioned"
  value = try(coalesce(
    try(module.elasticache[0].redis_primary_endpoint_address, null) != null ? module.elasticache[0].redis_primary_endpoint_address : null,
    try(module.valey[0].valkey_primary_endpoint_address, null) != null ? module.valey[0].valkey_primary_endpoint_address : null,
  ), null)
}

# Karpenter: the interruption queue, the controller role, node tags and NodePool settings.

output "karpenter_queue_name" {
  description = "Name of the SQS queue Karpenter reads interruption events from. Null when Karpenter is disabled."
  value       = try(module.karpenter[0].queue_name, null) != null ? module.karpenter[0].queue_name : null
}

# The ONE output on this file whose module guard is not sufficient on its own. module.irsa_karpenter
# counts on `provision_eks` alone — deliberately, see the note at irsa.tf, so an already-applied
# cluster does not churn its IAM — while `enable_karpenter` DEFAULTS TO FALSE. Guarding on the module
# alone would therefore flip this output from null to a live role ARN on the ordinary greenfield
# shape (provision_eks = true, enable_karpenter = false) and tell any consumer that Karpenter is
# installed when it is not. Both terms are required: the feature must be ON and the role must EXIST.
output "karpenter_sa_role" {
  description = "IRSA role ARN of the Karpenter controller ServiceAccount. Null when Karpenter is disabled."
  value       = var.enable_karpenter && try(module.irsa_karpenter[0].iam_role_arn, null) != null ? module.irsa_karpenter[0].iam_role_arn : null
}

# Label-at-source for Karpenter-launched EC2 (BYOC A1.2). Karpenter provisions instances/volumes
# via its OWN ec2:CreateFleet/RunInstances calls — NOT via OpenTofu — so the provider `default_tags`
# (main.tf) and the EKS module `tags` NEVER reach them. The ONLY lever that stamps the classification
# + sweep-handle tags (alethia:project-id / alethia:environment-id) onto Karpenter nodes is
# `spec.tags` on the EC2NodeClass CR, which is applied post-apply by the runner. This output surfaces
# the exact tag map (local.aws_default_tags — classification/sweep handles merged UNDER the winning
# platform base tags, identical to eks_tags / the EBS-CSI extraVolumeTags) so the EC2NodeClass
# renderer stamps it verbatim. Without it a guarded, environment-scoped sweeper cannot reclaim
# Karpenter-launched EC2 (the CSI-PVC / orphan-instance leak class, gap G2). The tags are
# non-sensitive, so harvesting this output into execution_metadata is safe.
output "karpenter_node_tags" {
  description = "Tag map the Karpenter EC2NodeClass spec.tags MUST carry so Karpenter-launched EC2/EBS inherit the classification + sweep-handle tags (provider default_tags do not reach Karpenter resources). Null when Karpenter is disabled."
  # Guarded on module.karpenter, matching its sibling karpenter_queue_name (and therefore also
  # carrying `provision_eks`, which module.karpenter's count gained in #1772). On `enable_karpenter =
  # true, provision_eks = false` the raw-flag form emitted a live tag map for an EC2NodeClass that
  # will never be rendered — this output IS consumed (packages/core/provisioner/karpenter.go), so a
  # non-null there is a positive claim about a Karpenter that does not exist. Unchanged on greenfield.
  #
  # `length()` rather than the instance probe, for the same reason as ecr_build_service_account: the
  # value is a LOCAL, so there is no output to probe, and a root output cannot cycle (#3509).
  value = length(module.karpenter) > 0 ? local.aws_default_tags : null
}

# The Karpenter NodePool settings (#5527): capacity types, architectures, instance categories and
# families, the CPU limit, and node labels and taints. Read by packages/core/provisioner/karpenter.go,
# which renders the NodePool from it; when this output is absent (state from an older template) the
# runner falls back to the literals these variables default to. Null when Karpenter is not
# provisioned, on the same guard as karpenter_node_tags. Non-sensitive.
output "karpenter_nodepool" {
  description = "Settings the runner renders the Karpenter NodePool from. Null when Karpenter is disabled."
  value       = length(module.karpenter) > 0 ? local.karpenter_nodepool : null

  precondition {
    condition     = length(module.karpenter) == 0 || length(local.karpenter_families_outside_categories) == 0
    error_message = "karpenter_instance_families ${jsonencode(local.karpenter_families_outside_categories)} belong to none of karpenter_instance_categories ${jsonencode(var.karpenter_instance_categories)}. Karpenter requires both, so it could launch no instance. Add the category, or set karpenter_instance_categories to []."
  }
}

output "karpenter_arm64_nodepool" {
  description = "Settings the runner renders the arm64 (Graviton) Karpenter NodePool from (#5534). Null when Karpenter is disabled or karpenter_arm64_nodepool is not set; the runner then deletes any arm64 NodePool an earlier apply created."
  value       = length(module.karpenter) > 0 ? local.karpenter_arm64_nodepool : null

  precondition {
    condition     = length(module.karpenter) == 0 || length(local.karpenter_arm64_families_outside_categories) == 0
    error_message = "karpenter_arm64_nodepool.instance_families ${jsonencode(local.karpenter_arm64_families_outside_categories)} belong to none of karpenter_instance_categories ${jsonencode(var.karpenter_instance_categories)}. Karpenter requires both, so the arm64 NodePool could launch no instance. Add the category, or set karpenter_instance_categories to []."
  }
}

# Logging: the fluent-bit CloudWatch role, for a customer-installed chart.

output "fluentbit_sa_role_arn" {
  description = "IRSA role ARN for a fluent-bit ServiceAccount (fluent-bit/fluent-bit) shipping logs to CloudWatch. Null without a cluster."
  value       = try(module.irsa_fluentbit_cloudwatch[0].iam_role_arn, null) != null ? module.irsa_fluentbit_cloudwatch[0].iam_role_arn : null
}

# Custom secrets: where each generated secret lives, never its value.
#
# NOTE: The plaintext secret VALUES are intentionally NOT exported as a root output. The runner
# harvests root outputs into jobs.execution_metadata (persisted in the console Postgres), so a
# value output here would put cleartext credentials into the DB. The values already live in AWS
# Secrets Manager; consumers use `custom_secret_arns` / `custom_secret_names` /
# `custom_secret_versions` to fetch them. modules/awssm-passgen returns no value output either,
# which module_secrets.tftest.hcl pins.

output "custom_secret_arns" {
  description = "Secrets Manager ARN of each custom secret, keyed by the secret's key."
  value       = module.custom_secrets_password_module.secret_arns
}

# `value` comes first in this block on purpose: byo_db_users_test.go matches the header and the
# value as one string.
output "custom_secret_names" {
  value       = module.custom_secrets_password_module.secret_names
  description = "Secrets Manager name of each custom secret, keyed by the secret's key."
}

output "custom_secret_versions" {
  description = "Current version id of each custom secret, keyed by the secret's key."
  value       = module.custom_secrets_password_module.secret_versions
}

# Region: the three-character region code used in deployed names.

output "region_short" {
  description = "Short region code used in deployed resource names (for example ue1 for us-east-1)."
  value       = local.aws_regions_short[var.region]
}
