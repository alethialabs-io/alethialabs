# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The Aurora cluster. It waits for the VPC module because its subnet group needs the database
# subnets to exist.
module "rds_maindb" {
  count      = var.create_rds ? 1 : 0
  source     = "./modules/rds"
  depends_on = [module.common_vpc]

  environment     = var.environment
  aws_region      = var.region
  aws_region_code = local.aws_regions_short[var.region]
  aws_account_id  = var.aws_account_id
  project_name    = var.project_name

  rds_vpc_id  = try(module.common_vpc[0].vpc_id, null) != null ? module.common_vpc[0].vpc_id : var.vpc_id
  rds_subnets = local.database_subnet_ids

  # The cluster nodes may reach the database. The list's LENGTH follows the cluster switch, which is
  # known at plan; reading it from the cluster module would make the module's rule count unknown on
  # a fresh stack ("Invalid count argument"). The ELEMENT goes through the null probe so a
  # refresh-only plan with no cluster in state still evaluates. local.eks_configured is used instead
  # of var.provision_eks so the cluster switch is not listed under the database (locals.tf).
  rds_security_groups = local.eks_configured ? [
    try(module.eks[0].node_security_group_id, null) != null ? module.eks[0].node_security_group_id : null
  ] : []
  rds_allowed_cidr_blocks = var.rds_allowed_cidr_blocks

  # Passed field by field so every field, the engine version and parameter family included, is
  # decided by the root variable and never by a module default.
  rds_config = {
    engine         = var.rds_config.engine
    engine_version = var.rds_config.engine_version
    engine_mode    = var.rds_config.engine_mode
    cluster_family = var.rds_config.cluster_family
    cluster_size   = var.rds_config.cluster_size
    db_port        = var.rds_config.db_port
    db_name        = var.rds_config.db_name
  }
  rds_scaling_config     = var.rds_scaling_config
  rds_instance_type      = var.rds_instance_type
  rds_cluster_parameters = var.rds_cluster_parameters

  rds_iam_auth_enabled        = var.rds_iam_auth_enabled
  rds_default_username        = var.rds_default_username
  rds_extra_credentials       = var.rds_extra_credentials
  rds_logs_exports            = var.rds_logs_exports
  rds_backup_retention_period = var.rds_backup_retention_period
  rds_deletion_protection     = var.rds_deletion_protection
  rds_skip_final_snapshot     = var.rds_skip_final_snapshot

  rds_tags = local.aws_default_tags
}
