# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Serverless Valkey cache. The label `valey` is misspelt, but it is part of every existing stack's
# state addresses, so it stays.
module "valey" {
  count  = var.create_elasticache_valkey ? 1 : 0
  source = "./modules/valkey"

  aws_region      = var.region
  aws_region_code = local.aws_regions_short[var.region]
  environment     = var.environment
  product_name    = var.project_name

  vpc_id                           = try(module.common_vpc[0].vpc_id, null) != null ? module.common_vpc[0].vpc_id : var.vpc_id
  subnet_ids                       = local.cache_subnet_ids
  redis_allowed_security_group_ids = var.redis_allowed_security_group_ids

  snapshot_time                 = var.valkey_snapshot_time
  engine_version                = var.valkey_engine_version
  data_storage_max              = var.valkey_data_storage_max
  ecpu_per_second_max           = var.valkey_ecpu_per_second_max
  create_valkey_user_and_secret = var.valkey_create_valkey_user_and_secret
}
