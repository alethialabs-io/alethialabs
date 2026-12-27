# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The cache lives inside this module call at an address the upstream module chooses, so its source
# and version are part of the state layout. The version is exact for that reason.
module "elasticache_serverless_valkey" {
  source  = "terraform-aws-modules/elasticache/aws//modules/serverless-cache"
  version = "1.11.2"

  engine               = "valkey"
  major_engine_version = var.engine_version
  cache_name           = local.cache_name
  description          = "Valkey cache for ${var.product_name} in ${var.environment}"

  cache_usage_limits = {
    data_storage = {
      maximum = var.data_storage_max
      unit    = "GB"
    }
    ecpu_per_second = {
      maximum = var.ecpu_per_second_max
    }
  }

  daily_snapshot_time      = var.snapshot_time
  snapshot_retention_limit = var.snapshot_retention_limit

  security_group_ids = [aws_security_group.valkey_sg.id]
  subnet_ids         = var.subnet_ids
  user_group_id      = one(aws_elasticache_user_group.valkey_users[*].user_group_id)

  tags = {
    Name        = "${var.product_name}-${var.environment}-valkey"
    Environment = var.environment
    Product     = var.product_name
    NamePrefix  = local.name_stem
  }
}
