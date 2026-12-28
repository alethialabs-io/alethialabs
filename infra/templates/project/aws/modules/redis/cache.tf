# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Encrypts the cache's data at rest.
resource "aws_kms_key" "redis" {
  description         = "Elasticache Redis cluster encryption key"
  enable_key_rotation = true
}

locals {
  # Every argument the replication group's upstream module receives, in one place so the tests can
  # pin them. The replication group id, the subnet group and parameter group names, the port, the
  # key and at-rest encryption are fixed when the resources are created.
  redis_upstream_inputs = {
    namespace   = local.label_namespace
    environment = local.label_environment
    stage       = local.label_stage
    name        = local.label_name
    tags        = var.redis_tags

    replication_group_id          = var.redis_name
    description                   = local.replication_description
    vpc_id                        = var.vpc_id
    subnets                       = var.subnet_ids
    elasticache_subnet_group_name = var.elasticache_subnet_group_name

    create_security_group         = false
    associated_security_group_ids = concat([aws_security_group.redis_cluster_sg.id], var.additional_security_group_ids_to_associate)

    instance_type                        = var.instance_type
    cluster_size                         = var.cluster_size
    cluster_mode_enabled                 = var.cluster_mode_enabled
    cluster_mode_num_node_groups         = var.cluster_mode_num_node_groups
    cluster_mode_replicas_per_node_group = var.cluster_mode_replicas_per_node_group
    multi_az_enabled                     = var.multi_az_enabled
    automatic_failover_enabled           = var.automatic_failover_enabled
    port                                 = var.port

    engine_version              = var.engine_version
    family                      = var.family
    parameter                   = var.parameter
    parameter_group_description = var.parameter_group_description

    at_rest_encryption_enabled = var.at_rest_encryption_enabled
    kms_key_id                 = aws_kms_key.redis.arn
    transit_encryption_enabled = var.transit_encryption_enabled

    snapshot_retention_limit = var.snapshot_retention_limit
    apply_immediately        = true
    user_group_ids           = [aws_elasticache_user_group.redis_tenants.user_group_id]
  }
}

# The replication group, its subnet group and its parameter group live inside this module call at
# addresses the upstream module chooses, so its source and version are part of the state layout.
# The version is exact for that reason.
module "redis" {
  source  = "cloudposse/elasticache-redis/aws"
  version = "2.0.0"

  namespace   = local.redis_upstream_inputs.namespace
  environment = local.redis_upstream_inputs.environment
  stage       = local.redis_upstream_inputs.stage
  name        = local.redis_upstream_inputs.name
  tags        = local.redis_upstream_inputs.tags

  replication_group_id          = local.redis_upstream_inputs.replication_group_id
  description                   = local.redis_upstream_inputs.description
  vpc_id                        = local.redis_upstream_inputs.vpc_id
  subnets                       = local.redis_upstream_inputs.subnets
  elasticache_subnet_group_name = local.redis_upstream_inputs.elasticache_subnet_group_name

  create_security_group         = local.redis_upstream_inputs.create_security_group
  associated_security_group_ids = local.redis_upstream_inputs.associated_security_group_ids

  instance_type                        = local.redis_upstream_inputs.instance_type
  cluster_size                         = local.redis_upstream_inputs.cluster_size
  cluster_mode_enabled                 = local.redis_upstream_inputs.cluster_mode_enabled
  cluster_mode_num_node_groups         = local.redis_upstream_inputs.cluster_mode_num_node_groups
  cluster_mode_replicas_per_node_group = local.redis_upstream_inputs.cluster_mode_replicas_per_node_group
  multi_az_enabled                     = local.redis_upstream_inputs.multi_az_enabled
  automatic_failover_enabled           = local.redis_upstream_inputs.automatic_failover_enabled
  port                                 = local.redis_upstream_inputs.port

  engine_version              = local.redis_upstream_inputs.engine_version
  family                      = local.redis_upstream_inputs.family
  parameter                   = local.redis_upstream_inputs.parameter
  parameter_group_description = local.redis_upstream_inputs.parameter_group_description

  at_rest_encryption_enabled = local.redis_upstream_inputs.at_rest_encryption_enabled
  kms_key_id                 = local.redis_upstream_inputs.kms_key_id
  transit_encryption_enabled = local.redis_upstream_inputs.transit_encryption_enabled

  snapshot_retention_limit = local.redis_upstream_inputs.snapshot_retention_limit
  apply_immediately        = local.redis_upstream_inputs.apply_immediately
  user_group_ids           = local.redis_upstream_inputs.user_group_ids

  log_delivery_configuration = local.log_delivery

  depends_on = [aws_elasticache_user_group.redis_tenants]
}
