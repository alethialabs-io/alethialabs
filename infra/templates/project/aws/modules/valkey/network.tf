# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The cache's only security group: the cache port from the allowed security groups, from no
# address range. The rules are written inline, so this resource owns every rule of the group and
# removes any rule added to it elsewhere.
resource "aws_security_group" "valkey_sg" {
  name        = var.security_group_name
  description = "Valkey serverless cache access"
  vpc_id      = var.vpc_id

  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = var.redis_allowed_security_group_ids
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = var.security_group_name
  }

  lifecycle {
    # A group's description is fixed when the group is created; a different text would replace the
    # group and briefly leave the cache without one. Groups created earlier keep their own text.
    ignore_changes = [description]

    precondition {
      condition     = local.region_code != ""
      error_message = "No short region code for ${var.aws_region}. Pass aws_region_code, or add the region to the table in modules/valkey/locals.tf."
    }

    # The cache name is shortened to fit (locals.tf); this guards that derivation.
    precondition {
      condition     = length(local.cache_name) <= local.name_max
      error_message = "The cache name ${local.cache_name} is ${length(local.cache_name)} characters; ElastiCache allows ${local.name_max}. The shortening in modules/valkey/locals.tf is wrong."
    }
  }
}
