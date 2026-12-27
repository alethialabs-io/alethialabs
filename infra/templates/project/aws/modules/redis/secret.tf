# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The password user's password. Generated once and never rotated; kept in the state and in the
# secret. Its special characters come from a set ElastiCache accepts in a user password.
resource "random_password" "redis_special_password" {
  length           = 20
  special          = true
  override_special = "!&#^<>-"
}

# Encrypts the credential secret. Its policy delegates to IAM in the caller's own account.
resource "aws_kms_key" "redis_secrets_kms_key" {
  description         = "KMS key to be used to encrypt the Additional redis user secrets"
  enable_key_rotation = true

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "Full Access for root account"
        Effect    = "Allow"
        Principal = { AWS = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root" }
        Action    = ["kms:*"]
        Resource  = "*"
      },
    ]
  })
}

# One secret, named after the password user, holding `{"password": …, "username": …}`. Its
# recovery window is 0, so a destroyed environment can be created again under the same name.
# The secret lives inside this module call at an address the upstream module chooses, so its source
# and version are part of the state layout.
module "redis_additional_secrets" {
  source  = "lgallard/secrets-manager/aws"
  version = "0.6.2"

  recovery_window_in_days = 0
  tags                    = var.redis_tags

  secrets = {
    (var.redis_user_name) = {
      kms_key_id = aws_kms_key.redis_secrets_kms_key.arn
      secret_key_value = {
        username = var.redis_user_name
        password = random_password.redis_special_password.result
      }
    }
  }
}
