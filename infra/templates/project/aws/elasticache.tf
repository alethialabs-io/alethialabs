module "elasticache" {

  source = "./modules/redis"

  count = var.create_elasticache_redis ? 1 : 0

  aws_region      = var.region
  aws_region_code = local.aws_regions_short[var.region]
  environment     = var.environment
  product_name    = var.project_name

  # Derived at the root (checks_naming.tf, NAMING-004) rather than composed inside the module, so
  # the length budget against ElastiCache's 40-character cap is reachable from `tofu test`.
  redis_name                = local.aws_redis_name
  redis_user_name           = local.aws_redis_user_name
  redis_user_group_name     = local.aws_redis_user_group_name
  redis_default_user_id     = local.aws_redis_default_user_id
  aws_elasticache_user_name = var.aws_elasticache_user_name

  # subnet_ids has a plan-known length (#9626): cloudposse counts its subnet group on
  # length(var.subnets). networking.tf says why the probe shape could not give it one.
  vpc_id        = try(module.common_vpc[0].vpc_id, null) != null ? module.common_vpc[0].vpc_id : var.vpc_id
  subnet_ids    = local.cache_subnet_ids
  cluster_size  = var.redis_cluster_size
  instance_type = var.redis_instance_type

  # Both threaded by #4320, and BOTH change what a deployed cache does — read the knob comments in
  # variables.tf before assuming either is cosmetic. They were declared at the root, required (no
  # default), emitted by the console on every AWS apply, and then dropped here, so modules/redis'
  # own defaults decided both: cluster mode ON and CloudWatch log delivery ON, whatever the caller
  # asked for.
  cluster_mode_enabled    = var.redis_cluster_mode_enabled
  cloudwatch_logs_enabled = var.redis_cloudwatch_logs_enabled

  automatic_failover_enabled = var.redis_automatic_failover_enabled
  multi_az_enabled           = var.redis_multi_az_enabled
  engine_version             = var.redis_engine_version
  family                     = var.redis_family
  allowed_cidr_blocks        = local.redis_allowed_cidr_blocks
  allowed_security_group_ids = var.redis_allowed_security_group_ids
  redis_tags                 = local.aws_default_tags

}
