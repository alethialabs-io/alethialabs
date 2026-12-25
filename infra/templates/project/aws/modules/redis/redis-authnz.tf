data "aws_iam_policy_document" "redis_authnz_policy_documents" {
  for_each = var.redis_tenants
  statement {
    effect = "Allow"
    # This is to generate an uinque Policy Sid by hashing the composition of redis engine id and tenant name
    sid = format("RedisTenantPolicySidHash%s", substr(sha256(format("%s-%s", module.redis.id, each.key)), 0, 5))

    actions = ["elasticache:Connect"]

    resources = [
      module.redis.arn,
      aws_elasticache_user.iam_tenants[each.key].arn,
    ]
  }
}

# Create cluster scoped tenant policy
resource "aws_iam_policy" "redis_authnz_policies" {
  for_each    = var.attach_policy_to_tenant_roles ? var.redis_tenants : {}
  name        = format("%s-tenant-%s-policy", module.redis.id, each.key)
  description = format("Policy for Redis tenant %s in cluster %s", each.key, module.redis.id)
  policy      = data.aws_iam_policy_document.redis_authnz_policy_documents[each.key].json
}

# Associate tenant IAM policy to relevant role
resource "aws_iam_role_policy_attachment" "redis_attach_to_tenant" {
  for_each   = var.attach_policy_to_tenant_roles ? var.redis_tenants : {}
  role       = each.value.role_name
  policy_arn = aws_iam_policy.redis_authnz_policies[each.key].arn
}


# Create. noop, restricted default user as required to create an user-group:
# Error: creating ElastiCache User Group (dummy): DefaultUserRequired: User group needs to contain a user with the user name default.
# https://aws.amazon.com/blogs/database/simplify-managing-access-to-amazon-elasticache-for-redis-clusters-with-iam/
resource "aws_elasticache_user" "default_user" {
  count                = var.aws_existing_default_user ? 0 : 1
  user_id              = local.redis_default_user_id
  user_name            = var.aws_elasticache_user_name
  access_string        = var.aws_elasticache_user_permission
  engine               = "redis"
  no_password_required = true
}

# Create tenant users with IAM authentication
resource "aws_elasticache_user" "iam_tenants" {
  for_each      = var.redis_tenants
  user_id       = each.key
  user_name     = each.key
  access_string = each.value.access_string
  engine        = "redis"

  authentication_mode {
    type = "iam"
  }
}

# Create default cluster user_group
resource "aws_elasticache_user_group" "redis_tenants" {
  engine        = "redis"
  user_group_id = local.redis_user_group_name
  user_ids      = var.aws_existing_default_user ? [local.redis_default_user_id] : [one(aws_elasticache_user.default_user[*].user_id)]

  lifecycle {
    ignore_changes        = [user_ids]
    create_before_destroy = true
  }
  depends_on = [aws_elasticache_user.default_user]
}

resource "time_sleep" "wait_30_seconds" {
  depends_on       = [module.redis, aws_elasticache_user_group.redis_tenants]
  destroy_duration = "40s"
  create_duration  = "20s"
}

# ── User group associations: ONE AT A TIME, after the replication group is available ──────────────
#
# Every aws_elasticache_user_group_association is a ModifyUserGroup call. ElastiCache puts the user
# group in `modifying` and propagates the change to every shard of every replication group that uses
# it (cluster mode is ON by default, see packages/core/cloud/aws_redis_destructive_defaults_test.go),
# and it queues a modification that arrives while the group, or the replication group, is still
# modifying. The provider then waits for the group to return to `active`, by default for 10 minutes.
#
# AWS max-config e2e run 51718164777 failed exactly there ("timeout while waiting for state to become
# 'active' (last state: 'modifying', timeout: 10m0s)") on the password-user association, while run
# 51684063980 applied the same config cleanly: the wait is timing-dependent, not a config error.
#
# So the associations are a CHAIN, each depending on the one before it (the password user first, the
# IAM tenants after it), every link after module.redis and the settle sleep, and each with a 30m
# create/delete timeout so one slow propagation is absorbed rather than failing the apply. Two links
# never modify the group at once, so none waits out another's propagation inside its own timeout.
# packages/core/cloud/aws_redis_user_group_chain_test.go enforces the chain, the ordering and the
# timeouts for every association in this file, including one added later.
#
# The tenants resource is a for_each, and Tofu runs the instances of one resource concurrently: no
# depends_on can serialise them against each other. That is safe only while the root never passes
# redis_tenants (it does not: infra/templates/project/aws/elasticache.tf), and the same test fails the
# day it does, so whoever wires it has to serialise the tenants first.
#
# Neither the depends_on edges nor the timeouts change any value the provider reads back from AWS, so
# the re-plan after an apply stays empty, a refresh-only check sees nothing new, and the user_ids
# back-reference rule (packages/core/drift/awsmembers.go) still matches each association it did.

resource "aws_elasticache_user_group_association" "redis_associate_password_user_to_group" {
  user_group_id = aws_elasticache_user_group.redis_tenants.user_group_id
  user_id       = aws_elasticache_user.redis_password_user.user_id

  timeouts {
    create = "30m"
    delete = "30m"
  }

  depends_on = [module.redis, aws_elasticache_user_group.redis_tenants, time_sleep.wait_30_seconds]
}

# Associate tenants to default cluster user_group — the next link, after the password user.
resource "aws_elasticache_user_group_association" "redis_associate_users_to_tenants_group" {
  for_each      = var.redis_tenants
  user_group_id = aws_elasticache_user_group.redis_tenants.user_group_id
  user_id       = aws_elasticache_user.iam_tenants[each.key].user_id

  timeouts {
    create = "30m"
    delete = "30m"
  }

  depends_on = [
    module.redis,
    aws_elasticache_user_group.redis_tenants,
    time_sleep.wait_30_seconds,
    aws_elasticache_user_group_association.redis_associate_password_user_to_group,
  ]
}



resource "random_password" "redis_special_password" {
  length           = 20
  special          = true
  override_special = "!&#^<>-"
}

resource "aws_kms_key" "redis_secrets_kms_key" {
  description         = "KMS key to be used to encrypt the Additional redis user secrets"
  enable_key_rotation = true

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "Full Access for root account"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = ["kms:*"]
        Resource = "*"
      },
    ]
  })
}

resource "aws_elasticache_user" "redis_password_user" {
  user_id       = local.redis_user_name
  user_name     = local.redis_user_name
  access_string = "on ~* +@all"
  engine        = "redis"

  authentication_mode {
    type      = "password"
    passwords = [random_password.redis_special_password.result]
  }
}

module "redis_additional_secrets" {
  source  = "lgallard/secrets-manager/aws"
  version = "0.6.2"
  tags    = var.redis_tags
  secrets = {
    (local.redis_user_name) = {
      kms_key_id = aws_kms_key.redis_secrets_kms_key.arn
      secret_key_value = {
        username = local.redis_user_name
        password = random_password.redis_special_password.result
      }
      recovery_window_in_days = 0
    }
  }

}
