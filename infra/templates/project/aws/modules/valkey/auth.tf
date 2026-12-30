# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The user, its group and the credential secret exist only with create_valkey_user_and_secret.
#
# The password is generated once and never rotated. It is kept in the state and in the secret.
# Its special characters come from a set ElastiCache accepts in a user password.
resource "random_password" "valkey_special_password" {
  count = local.create_user ? 1 : 0

  length           = 20
  special          = true
  override_special = "!&#^<>-"
}

resource "aws_elasticache_user" "valkey_user" {
  count = local.create_user ? 1 : 0

  user_id       = local.user_name
  user_name     = local.user_name
  engine        = "valkey"
  access_string = var.user_access_string
  passwords     = [one(random_password.valkey_special_password[*].result)]

  lifecycle {
    precondition {
      condition     = length(local.user_name) <= 40 && can(regex("^[a-z][a-z0-9-]*$", local.user_name)) && !strcontains(local.user_name, "--")
      error_message = "The cache user id ${local.user_name} must be at most 40 characters of lower-case letters, digits and single hyphens, starting with a letter; it is ${length(local.user_name)}. A longer id is shortened (modules/valkey/locals.tf), so check the environment and product name for other characters."
    }
  }
}

resource "aws_elasticache_user_group" "valkey_users" {
  count = local.create_user ? 1 : 0

  user_group_id = local.user_group_name
  engine        = "valkey"
  user_ids      = [one(aws_elasticache_user.valkey_user[*].user_id)]
}

# One secret, named after the user, holding `{"password": …, "username": …}`.
module "valkey_additional_secrets" {
  source  = "lgallard/secrets-manager/aws"
  version = "0.6.2"

  count = local.create_user ? 1 : 0

  recovery_window_in_days = var.secret_recovery_window_in_days

  secrets = {
    (local.user_name) = {
      secret_key_value = {
        username = local.user_name
        password = one(random_password.valkey_special_password[*].result)
      }
    }
  }
}
