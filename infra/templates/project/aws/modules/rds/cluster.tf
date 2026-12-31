# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The final snapshot's name: the cluster identifier, "-final-", and a suffix drawn once for each
# cluster this module creates. Deterministic for the life of a cluster (it is in state, and the plan
# shows it), and different for a cluster re-created under the same identifier, whose teardown would
# otherwise be refused by RDS because the first teardown's snapshot already holds the name.
resource "random_id" "final_snapshot" {
  byte_length = 4

  keepers = {
    cluster = local.deployed_cluster_identifier
  }
}

locals {
  final_snapshot_identifier = "${local.deployed_cluster_identifier}-final-${random_id.final_snapshot.hex}"

  # On for production-stage environments unless the caller decided (variables.tf). A protected
  # cluster cannot be deleted: a teardown turns protection off first with a reviewed apply, and the
  # runner refuses to plan or run a destroy while it is still on, rather than fail half-way.
  deletion_protection = var.rds_deletion_protection != null ? var.rds_deletion_protection : var.environment == "production"
}

# Every setting the cluster module receives, in one place. A test cannot read a resource inside a
# module call, so module_rds.tftest.hcl pins this object instead: several of these values (the
# name, engine, family, admin user, database name, port, subnets and the cluster key) cannot change
# on an existing cluster without replacing it or one of its parts.
locals {
  cluster = {
    # Only `name` is given, not a namespace, stage or attributes, so the upstream label's id (and
    # with it the cluster identifier, the security group, the DB subnet group, the parameter-group
    # name prefixes and the final-snapshot identifier) is the cluster identifier itself.
    name = local.cluster_identifier

    engine         = var.rds_config.engine
    engine_mode    = var.rds_config.engine_mode
    engine_version = var.rds_config.engine_version
    cluster_family = var.rds_config.cluster_family
    cluster_size   = var.rds_config.cluster_size
    db_port        = var.rds_config.db_port
    db_name        = var.rds_config.db_name

    vpc_id              = var.rds_vpc_id
    subnets             = var.rds_subnets
    security_groups     = var.rds_security_groups
    allowed_cidr_blocks = var.rds_allowed_cidr_blocks

    storage_encrypted = var.rds_storage_encrypted
    kms_key_arn       = aws_kms_key.rds.arn

    admin_user                          = var.rds_default_username
    iam_database_authentication_enabled = var.rds_iam_auth_enabled

    retention_period          = var.rds_backup_retention_period
    deletion_protection       = local.deletion_protection
    skip_final_snapshot       = var.rds_skip_final_snapshot
    final_snapshot_identifier = local.final_snapshot_identifier
    # The cluster's tags (the provider's default_tags included) are copied onto its snapshots, the
    # final one too, so a kept snapshot still says which project and environment it came from: cost
    # allocation, and the tag-scoped e2e sweep (scripts/e2e/aws-cleanup.sh), both find it by them.
    copy_tags_to_snapshot = true

    rds_monitoring_interval               = var.rds_monitoring_interval
    enhanced_monitoring_role_enabled      = var.rds_monitoring_role_enabled
    performance_insights_enabled          = var.rds_performance
    performance_insights_kms_key_id       = aws_kms_key.rds.arn
    performance_insights_retention_period = var.rds_performance_retention
  }
}

# The cluster, its instances, its security group and rules, its DB subnet group, both parameter
# groups, the Enhanced Monitoring role and the generated words in the instance names all live
# inside this module call, at addresses the upstream module chooses. Its source and version are
# therefore part of the state layout, and the version is exact for that reason: a different version
# has to be checked with a plan against a real state before it is used.
module "aurora_serverless_v2" {
  # cloudposse/rds-cluster/aws v2.6.0, copied with one added input (final_snapshot_identifier); see
  # rds-cluster/README.md. The call's label is unchanged, so every address below it is unchanged.
  source = "./rds-cluster"

  name = local.cluster.name
  tags = var.rds_tags

  engine         = local.cluster.engine
  engine_mode    = local.cluster.engine_mode
  engine_version = local.cluster.engine_version
  cluster_family = local.cluster.cluster_family
  cluster_size   = local.cluster.cluster_size
  db_port        = local.cluster.db_port
  db_name        = local.cluster.db_name

  auto_minor_version_upgrade = var.rds_auto_minor_version_upgrade
  cluster_parameters         = var.rds_cluster_parameters

  vpc_id              = local.cluster.vpc_id
  subnets             = local.cluster.subnets
  security_groups     = local.cluster.security_groups
  allowed_cidr_blocks = local.cluster.allowed_cidr_blocks

  storage_encrypted = local.cluster.storage_encrypted
  kms_key_arn       = local.cluster.kms_key_arn

  # Serverless v2 capacity. While this is set the upstream module makes every instance
  # `db.serverless`, whatever instance_type says.
  serverlessv2_scaling_configuration = var.rds_scaling_config
  instance_type                      = var.rds_instance_type

  admin_user                          = local.cluster.admin_user
  admin_password                      = random_password.dbpass.result
  iam_database_authentication_enabled = local.cluster.iam_database_authentication_enabled

  retention_period          = local.cluster.retention_period
  deletion_protection       = local.cluster.deletion_protection
  skip_final_snapshot       = local.cluster.skip_final_snapshot
  final_snapshot_identifier = local.cluster.final_snapshot_identifier
  copy_tags_to_snapshot     = local.cluster.copy_tags_to_snapshot

  enabled_cloudwatch_logs_exports = var.rds_logs_exports

  rds_monitoring_interval          = local.cluster.rds_monitoring_interval
  enhanced_monitoring_role_enabled = local.cluster.enhanced_monitoring_role_enabled

  performance_insights_enabled          = local.cluster.performance_insights_enabled
  performance_insights_kms_key_id       = local.cluster.performance_insights_kms_key_id
  performance_insights_retention_period = local.cluster.performance_insights_retention_period
}
