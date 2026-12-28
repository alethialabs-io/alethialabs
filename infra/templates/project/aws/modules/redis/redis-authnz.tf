# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Role-based access to the replication group: a switched-off user named `default` (every user group
# must hold one), one password user, and optional IAM-authenticated tenant users, all in one user
# group attached to the replication group.
#
# packages/core/cloud/aws_redis_user_group_chain_test.go reads every user group association in this
# module: they form one serial chain behind the replication group and the pause, each with long
# create and delete timeouts, and the tenant fan-out is the last link.

resource "aws_elasticache_user" "default_user" {
  count = var.aws_existing_default_user ? 0 : 1

  user_id              = var.redis_default_user_id
  user_name            = var.aws_elasticache_user_name
  engine               = "redis"
  access_string        = var.aws_elasticache_user_permission
  no_password_required = true

  lifecycle {
    precondition {
      condition     = var.aws_elasticache_user_name == "default"
      error_message = "The created default user must be named default: ElastiCache refuses a user group without a user of that name. Set aws_existing_default_user to use another user name."
    }
  }
}

resource "aws_elasticache_user" "redis_password_user" {
  user_id       = var.redis_user_name
  user_name     = var.redis_user_name
  engine        = "redis"
  access_string = var.redis_user_access_string

  authentication_mode {
    type      = "password"
    passwords = [random_password.redis_special_password.result]
  }
}

resource "aws_elasticache_user" "iam_tenants" {
  for_each = var.redis_tenants

  user_id       = each.key
  user_name     = each.key
  engine        = "redis"
  access_string = each.value.access_string

  authentication_mode {
    type = "iam"
  }
}

# Created holding only the default user. The associations below add the other members, so later
# differences in the member list are ignored here.
resource "aws_elasticache_user_group" "redis_tenants" {
  user_group_id = var.redis_user_group_name
  engine        = "redis"
  user_ids      = [var.aws_existing_default_user ? var.redis_default_user_id : one(aws_elasticache_user.default_user[*].user_id)]

  lifecycle {
    create_before_destroy = true
    ignore_changes        = [user_ids]
  }

  depends_on = [aws_elasticache_user.default_user]
}

# Lets the replication group and the user group settle before the first association.
resource "time_sleep" "wait_30_seconds" {
  create_duration  = "20s"
  destroy_duration = "40s"

  depends_on = [module.redis, aws_elasticache_user_group.redis_tenants]
}

resource "aws_elasticache_user_group_association" "redis_associate_password_user_to_group" {
  user_group_id = aws_elasticache_user_group.redis_tenants.user_group_id
  user_id       = aws_elasticache_user.redis_password_user.user_id

  timeouts {
    create = "30m"
    delete = "30m"
  }

  depends_on = [module.redis, time_sleep.wait_30_seconds]
}

resource "aws_elasticache_user_group_association" "redis_associate_users_to_tenants_group" {
  for_each = var.redis_tenants

  user_group_id = aws_elasticache_user_group.redis_tenants.user_group_id
  user_id       = aws_elasticache_user.iam_tenants[each.key].user_id

  timeouts {
    create = "30m"
    delete = "30m"
  }

  depends_on = [module.redis, time_sleep.wait_30_seconds, aws_elasticache_user_group_association.redis_associate_password_user_to_group]
}

################################################################################
# Tenant IAM
################################################################################

# The policy name is at most 95 characters (a 40-character replication group id and a 40-character
# tenant name, both checked by their variables), inside IAM's 128.
data "aws_iam_policy_document" "redis_authnz_policy_documents" {
  for_each = var.redis_tenants

  statement {
    sid       = "RedisTenantPolicySidHash${substr(sha256("${var.redis_name}-${each.key}"), 0, 5)}"
    effect    = "Allow"
    actions   = ["elasticache:Connect"]
    resources = [module.redis.arn, aws_elasticache_user.iam_tenants[each.key].arn]
  }
}

resource "aws_iam_policy" "redis_authnz_policies" {
  for_each = var.attach_policy_to_tenant_roles ? var.redis_tenants : {}

  name        = "${var.redis_name}-tenant-${each.key}-policy"
  description = "Policy for Redis tenant ${each.key} in cluster ${var.redis_name}"
  policy      = data.aws_iam_policy_document.redis_authnz_policy_documents[each.key].json
}

resource "aws_iam_role_policy_attachment" "redis_attach_to_tenant" {
  for_each = aws_iam_policy.redis_authnz_policies

  role       = var.redis_tenants[each.key].role_name
  policy_arn = each.value.arn
}
