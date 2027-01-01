# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Names, tags and the lists several files share. Deployed names are built from the region's short
# code, the environment and the project name, so none of these formulas can change on a live stack.

locals {
  # Three-character region codes used in deployed names. A region missing here fails the plan.
  # The same table is in modules/{s3,dynamodb,ecr,valkey,rds}; `ap-south-1` is `as0`, not a typo.
  aws_regions_short = {
    "af-south-1"     = "fs1"
    "ap-east-1"      = "ae1"
    "ap-northeast-1" = "an1"
    "ap-northeast-2" = "an2"
    "ap-northeast-3" = "an3"
    "ap-south-1"     = "as0"
    "ap-southeast-1" = "as1"
    "ap-southeast-2" = "as2"
    "ca-central-1"   = "cc1"
    "eu-central-1"   = "ec1"
    "eu-north-1"     = "en1"
    "eu-south-1"     = "es1"
    "eu-west-1"      = "ew1"
    "eu-west-2"      = "ew2"
    "eu-west-3"      = "ew3"
    "me-south-1"     = "ms1"
    "sa-east-1"      = "se1"
    "us-east-1"      = "ue1"
    "us-east-2"      = "ue2"
    "us-west-1"      = "uw1"
    "us-west-2"      = "uw2"
  }

  # Platform tags on every resource that is handed aws_default_tags. The classification tags sit
  # underneath, so a classification key cannot override a platform key.
  aws_base_tags = {
    "platform:environment" = var.environment
    "platform:customer"    = var.project_name
    Project                = var.project_name
    Environment            = var.environment
    CostCenter             = "n/a"
    Application            = "alethia"
    ManagedBy              = "opentofu"
  }
  aws_default_tags = merge(var.classification_tags, local.aws_base_tags)

  # Mirrors var.provision_eks for rds.tf. gen-template-knobs.mjs files a variable under the
  # component of every root file that reads it, so reading the cluster switch in rds.tf would list it
  # on the database card too.
  eks_configured = var.provision_eks

  # Exactly three AZs, named statically from the region. A data source would be unknown at plan
  # under the runner's assumed role (#551), and the subnet plan in networking.tf is three wide.
  azs = [for suffix in ["a", "b", "c"] : "${var.region}${suffix}"]

  vpc_name             = "vpc-${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}-common"
  vpc_s3_endpoint_name = "s3-gateway-vpc-${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}-common"

  # The EKS cluster name, "eks-<region short>-<environment>-<project>", and the stem of every role,
  # policy and node group the cluster owns. modules/eks refuses a name over 33 characters: its node
  # group name prefix "<name>-ng-" may carry 37 and the role "aws-load-balancer-controller-<name>"
  # IAM's 64. So a name that fits is used as it is, and a longer one is cut to 25 characters and
  # given "-" and the first 7 hex characters of the full name's sha256: 33 characters, still
  # starting "eks-", and different for every full name.
  #
  # No live cluster is renamed by this. A name over 33 characters never planned with the cluster
  # on, so every existing cluster has a name that fits and keeps it byte for byte.
  #
  # Only the cluster takes the short form. Without a cluster the name is read only by the subnet
  # tags in networking.tf, and those keep the full name, so a cluster-less stack whose name is long
  # plans no change. Switching the cluster on later moves those tags to the cluster's real name,
  # which the load balancer controller's subnet discovery needs.
  eks_name_full  = "eks-${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}"
  eks_name_max   = 33
  eks_name_short = length(local.eks_name_full) <= local.eks_name_max ? local.eks_name_full : format("%s-%s", replace(substr(local.eks_name_full, 0, local.eks_name_max - 8), "/[-_]+$/", ""), substr(sha256(local.eks_name_full), 0, 7))
  eks_name       = var.provision_eks ? local.eks_name_short : local.eks_name_full

  # KMS keys the cluster's external-secrets role may decrypt with: the database credentials key and
  # the Redis secret key, when those exist. The list is empty when neither exists.
  secrets_kms_key_arns = compact([
    try(module.rds_maindb[0].rds_credentials_kms_key_arn, null) != null ? module.rds_maindb[0].rds_credentials_kms_key_arn : null,
    try(module.elasticache[0].redis_secret_kms_key_arn, null) != null ? module.elasticache[0].redis_secret_kms_key_arn : null,
  ])

  # Secrets the external-secrets role may read: this project's custom secrets (the awssm-passgen
  # prefix in custom_secrets.tf followed by a wildcard), the database's two credential secrets, and
  # the Redis password user's secret (a service bound to the cache reads it, #10683 — its KMS key was
  # already in secrets_kms_key_arns, but the secret itself was not readable). Each is an exact ARN
  # or the project prefix. Scoped to the project, never the whole account.
  eso_secret_arns = compact([
    "arn:aws:secretsmanager:${var.region}:${var.aws_account_id}:secret:${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}-*",
    try(module.rds_maindb[0].rds_master_credentials_secret_arn, null) != null ? module.rds_maindb[0].rds_master_credentials_secret_arn : null,
    try(module.rds_maindb[0].rds_extra_credentials_secret_arn, null) != null ? module.rds_maindb[0].rds_extra_credentials_secret_arn : null,
    try(module.elasticache[0].redis_secret_arn, null) != null ? module.elasticache[0].redis_secret_arn : null,
  ])

  # Karpenter's interruption queue. It uses the full region name, not the short code, and irsa.tf
  # grants the controller access to a queue of exactly this name.
  karpenter_queue_name = "queue-${var.region}-${var.environment}-karpenter"
  karpenter_namespace  = "karpenter"

  # The caller's CIDRs for the Redis port, plus the VPC's own range. An existing VPC may come with no
  # vpc_cidr, and an empty string is not a CIDR a security group rule accepts, so empty entries go.
  redis_allowed_cidr_blocks = compact(concat(var.redis_allowed_cidr_blocks, [var.vpc_cidr]))
}
