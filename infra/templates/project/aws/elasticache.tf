# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The Redis replication group (node-based ElastiCache). Valkey, the serverless alternative, is in
# valkey.tf; the console turns on one or the other.
module "elasticache" {
  count  = var.create_elasticache_redis ? 1 : 0
  source = "./modules/redis"

  aws_region      = var.region
  aws_region_code = local.aws_regions_short[var.region]
  environment     = var.environment
  product_name    = var.project_name

  # The names are built at the root (checks_naming.tf) so their 40-character limit is checked at
  # plan (NAMING-004).
  redis_name                = local.aws_redis_name
  redis_user_name           = local.aws_redis_user_name
  redis_user_group_name     = local.aws_redis_user_group_name
  redis_default_user_id     = local.aws_redis_default_user_id
  aws_elasticache_user_name = var.aws_elasticache_user_name

  # The subnet list has a length known at plan, because the module counts it (#9626).
  vpc_id     = try(module.common_vpc[0].vpc_id, null) != null ? module.common_vpc[0].vpc_id : var.vpc_id
  subnet_ids = local.cache_subnet_ids

  cluster_size  = var.redis_cluster_size
  instance_type = var.redis_instance_type

  # Passed explicitly rather than left to module defaults; the console sends true for both (#4320).
  cluster_mode_enabled    = var.redis_cluster_mode_enabled
  cloudwatch_logs_enabled = var.redis_cloudwatch_logs_enabled

  automatic_failover_enabled = var.redis_automatic_failover_enabled
  multi_az_enabled           = var.redis_multi_az_enabled
  engine_version             = var.redis_engine_version
  family                     = var.redis_family

  allowed_cidr_blocks        = local.redis_allowed_cidr_blocks
  allowed_security_group_ids = var.redis_allowed_security_group_ids

  redis_tags = local.aws_default_tags
}
