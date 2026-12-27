# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The replication group's own security group: the cache port from the allowed ranges and from the
# allowed security groups, each rule present only when its list is non-empty. The rules are written
# inline, so this resource owns every rule of the group and removes any rule added elsewhere. No
# egress rule is declared.
resource "aws_security_group" "redis_cluster_sg" {
  name        = local.security_group_name
  description = "Rules for Elasticache Redis cluster"
  vpc_id      = var.vpc_id

  dynamic "ingress" {
    for_each = length(var.allowed_cidr_blocks) > 0 ? [var.allowed_cidr_blocks] : []

    content {
      description = "Allows communication with Redis hosts via CIDRs blocks"
      from_port   = var.port
      to_port     = var.port
      protocol    = "tcp"
      cidr_blocks = ingress.value
    }
  }

  dynamic "ingress" {
    for_each = length(var.allowed_security_group_ids) > 0 ? [var.allowed_security_group_ids] : []

    content {
      description     = "Allows communication with Redis hosts via source security groups"
      from_port       = var.port
      to_port         = var.port
      protocol        = "tcp"
      security_groups = ingress.value
    }
  }

  tags = var.redis_tags

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = local.region_code != ""
      error_message = "No short region code for ${var.aws_region}. Pass aws_region_code, or add the region to the table in modules/redis/locals.tf."
    }

    precondition {
      condition     = length(var.subnet_ids) > 0 || var.elasticache_subnet_group_name != ""
      error_message = "Give subnet_ids or elasticache_subnet_group_name; with neither the replication group would land in the account's default subnet group."
    }
  }
}
